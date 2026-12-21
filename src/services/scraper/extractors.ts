import * as cheerio from "cheerio";
import crypto from "crypto";
import { prisma } from "../../config/db";
import { generateEmbedding } from "../../utils/embeddings";
import { logger } from "../../utils/logger";
import { decodeCloudflareEmail } from "./security";

export interface ScrapedProduct {
  externalId: string;
  title: string;
  description: string;
  price: number;
  currency: string;
  imageUrl: string;
  productUrl: string;
  category: string;
  inStock: boolean;
  options?: Array<{ name: string; values: string[] }>;
  variants?: Array<{
    id: string;
    title?: string;
    price?: number;
    available?: boolean;
    sku?: string;
    options?: Record<string, string>;
  }>;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  "JPY",
  "KRW",
  "VND",
  "CLP",
  "ISK",
  "TWD",
  "HUF",
]);

function detectCurrencyFromText(text?: string | null): string | null {
  if (!text) return null;
  const s = text.trim();
  if (!s) return null;
  if (
    s.includes("৳") ||
    /\b(?:BDT|Tk\.?)\b/i.test(s) ||
    /(?:^|\s)Tk\.?\s*\d/i.test(s)
  ) {
    return "BDT";
  }
  if (s.includes("€") || /\bEUR\b/i.test(s)) {
    return "EUR";
  }
  if (s.includes("£") || /\bGBP\b/i.test(s)) {
    return "GBP";
  }
  if (s.includes("₹") || /\bINR\b/i.test(s)) {
    return "INR";
  }
  if (/\bCHF\b/i.test(s)) {
    return "CHF";
  }
  if (s.includes("$") || /\bUSD\b/i.test(s)) {
    return "USD";
  }
  return null;
}

function detectPageCurrency($: cheerio.CheerioAPI): string {
  const metaCurrency =
    $('meta[property="og:price:currency"]').attr("content") ||
    $('meta[property="product:price:currency"]').attr("content") ||
    $('meta[itemprop="priceCurrency"]').attr("content") ||
    $('[itemprop="priceCurrency"]').first().attr("content") ||
    $('[itemprop="priceCurrency"]').first().text();

  if (metaCurrency && /^[A-Za-z]{3}$/.test(metaCurrency.trim())) {
    return metaCurrency.trim().toUpperCase();
  }

  let scriptCurrency: string | null = null;
  $("script").each((_, el) => {
    if (scriptCurrency) return;
    const content = $(el).html() || "";
    if (!content) return;
    const shopifyActiveMatch = content.match(
      /Shopify\.currency\s*=\s*\{[^}]*["']active["']\s*:\s*["']([A-Za-z]{3})["']/,
    );
    if (shopifyActiveMatch) {
      scriptCurrency = shopifyActiveMatch[1].toUpperCase();
      return;
    }
    const shopifyAnalyticsMatch = content.match(
      /ShopifyAnalytics\.meta\.currency\s*=\s*["']([A-Za-z]{3})["']/,
    );
    if (shopifyAnalyticsMatch) {
      scriptCurrency = shopifyAnalyticsMatch[1].toUpperCase();
      return;
    }
    if (/shopify|currency/i.test(content)) {
      const jsonCurrencyMatch = content.match(
        /["']currency["']\s*:\s*["']([A-Za-z]{3})["']/,
      );
      if (jsonCurrencyMatch) {
        scriptCurrency = jsonCurrencyMatch[1].toUpperCase();
      }
    }
  });
  if (scriptCurrency) return scriptCurrency;

  const dataCurrency = $("[data-currency]").first().attr("data-currency");
  if (dataCurrency && /^[A-Za-z]{3}$/.test(dataCurrency.trim())) {
    return dataCurrency.trim().toUpperCase();
  }

  const priceElementsText = $(
    '.woocommerce-Price-currencySymbol, .woocommerce-Price-amount, .price, [itemprop="price"], [class*="price" i]',
  )
    .slice(0, 10)
    .map((_, el) => $(el).text())
    .get()
    .join(" ");
  const fromPriceEls = detectCurrencyFromText(priceElementsText);
  if (fromPriceEls) return fromPriceEls;

  const fromBody = detectCurrencyFromText($("body").text());
  if (fromBody) return fromBody;

  return "USD";
}

function extractPageReferencePrice($: cheerio.CheerioAPI): number {
  const candidates = [
    $('meta[property="og:price:amount"]').attr("content"),
    $('meta[property="product:price:amount"]').attr("content"),
    $('[itemprop="price"]').first().attr("content"),
    $('[itemprop="price"]').first().text(),
    $(".woocommerce-Price-amount bdi").first().text(),
    $(".woocommerce-Price-amount").first().text(),
    $('[class*="product-price" i]').first().text(),
    $(".summary .price").first().text(),
    $(".price").first().text(),
    $("[data-price]").first().attr("data-price"),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const cleaned = raw.replace(/,/g, "").trim();
    const m = cleaned.match(/(\d+(?:\.\d{1,2})?)/);
    if (m) {
      const val = parseFloat(m[1]);
      if (val > 0) return val;
    }
  }
  return 0;
}

function resolveShopifyPrice(
  rawPrice: unknown,
  pData: any,
  pageRefPrice: number,
  currency: string,
): number {
  if (rawPrice === null || rawPrice === undefined || rawPrice === "") return 0;

  if (typeof rawPrice === "string") {
    const cleaned = rawPrice.replace(/,/g, "").trim();
    const parsed = parseFloat(cleaned);
    if (isNaN(parsed)) return 0;
    if (cleaned.includes(".")) {
      return parsed;
    }
    rawPrice = parsed;
  }

  if (typeof rawPrice !== "number" || isNaN(rawPrice)) return 0;

  if (pageRefPrice > 0) {
    if (Math.abs(rawPrice / 100 - pageRefPrice) < 0.01) {
      return rawPrice / 100;
    }
    if (Math.abs(rawPrice - pageRefPrice) < 0.01) {
      return rawPrice;
    }
  }

  const isShopifyCentsFormat =
    typeof pData?.price_varies === "boolean" ||
    pData?.price_min !== undefined ||
    pData?.price_max !== undefined ||
    typeof pData?.compare_at_price_varies === "boolean";

  if (
    isShopifyCentsFormat &&
    Number.isInteger(rawPrice) &&
    !ZERO_DECIMAL_CURRENCIES.has(currency.toUpperCase())
  ) {
    return rawPrice / 100;
  }

  return rawPrice;
}

export function generateDeterministicExternalId(
  productUrl: string,
  title: string,
  sku?: string,
): string {
  if (sku && String(sku).trim().length > 0 && !/^scrape-/i.test(String(sku))) {
    return String(sku).trim();
  }
  const urlMatch =
    productUrl.match(/\/product[s]?\/([^\/\?#]+)/i) ||
    productUrl.match(/\/item\/([^\/\?#]+)/i) ||
    productUrl.match(/\/p\/([^\/\?#]+)/i);
  if (urlMatch && urlMatch[1] && urlMatch[1].length > 1) {
    return urlMatch[1].trim();
  }
  const cleanUrl = productUrl.split("?")[0].split("#")[0].toLowerCase().trim();
  const cleanTitle = (title || "").toLowerCase().trim();
  const hash = crypto
    .createHash("md5")
    .update(`${cleanUrl}#${cleanTitle}`)
    .digest("hex")
    .slice(0, 12);
  return `PROD-${hash}`;
}

/**
 * Indexes a single page's markdown and structured items into KnowledgeChunk and Product
 */
export async function indexPageContent(
  currentUrlStr: string,
  html: string,
  merchantId: string,
  origin: string,
): Promise<{
  products: ScrapedProduct[];
  chunksCount: number;
  pageTitle: string;
  pageMarkdown: string;
}> {
  currentUrlStr = currentUrlStr.split("#")[0];

  // Pre-process Cloudflare Email Protection tokens into plaintext emails
  let cleanHtml = html.replace(
    /\/cdn-cgi\/l\/email-protection#([a-fA-F0-9]+)/g,
    (match, hex) => {
      const decoded = decodeCloudflareEmail(hex);
      return decoded ? `mailto:${decoded}` : match;
    },
  );

  cleanHtml = cleanHtml.replace(
    /data-cfemail="([a-fA-F0-9]+)"/g,
    (match, hex) => {
      const decoded = decodeCloudflareEmail(hex);
      return decoded ? `data-email="${decoded}"` : match;
    },
  );

  const $ = cheerio.load(cleanHtml);

  // Replace any remaining [email protected] spans with decoded text
  $('a[href^="mailto:"], [data-email]').each((_, el) => {
    const mailto = $(el)
      .attr("href")
      ?.replace(/^mailto:/i, "")
      .trim();
    const dataEmail = $(el).attr("data-email")?.trim();
    const email = mailto || dataEmail;
    if (email && email.includes("@")) {
      if ($(el).text().includes("[email") || $(el).text().trim() === "") {
        $(el).text(email);
      }
    }
  });

  const pageTitle =
    $("title").text().trim() ||
    $("h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content") ||
    new URL(currentUrlStr).pathname;

  // Skip WAF / bot-challenge / rate-limit error pages so they never pollute Products or KnowledgeChunks
  const bodyTextCompact = $("body").text().replace(/\s+/g, " ").trim();
  const isErrorOrChallengePage =
    /^(just a moment\.{0,3}|attention required!\s*\|\s*cloudflare|too many requests|429 too many requests|access denied|403 forbidden|503 service (temporarily )?unavailable)$/i.test(
      pageTitle,
    ) ||
    html.includes("/cdn-cgi/challenge-platform") ||
    html.includes("cf-browser-verification") ||
    (bodyTextCompact.length < 1000 &&
      /(you have sent too many requests|enable javascript and cookies to continue|checking if the site connection is secure|sorry, you have been blocked)/i.test(
        bodyTextCompact,
      ));

  if (isErrorOrChallengePage) {
    logger.warn(
      `[Scraper] Skipping blocked/rate-limited page (${pageTitle}) at ${currentUrlStr}`,
    );
    return {
      products: [],
      chunksCount: 0,
      pageTitle,
      pageMarkdown: "",
    };
  }

  const metaDescription =
    $('meta[name="description"]').attr("content") ||
    $('meta[property="og:description"]').attr("content") ||
    "";

  const ogImage =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    "";

  const pageCurrency = detectPageCurrency($);
  const pageRefPrice = extractPageReferencePrice($);
  const productsFound: ScrapedProduct[] = [];

  // 1. Shopify Embedded Product JSON extraction (Highest fidelity variant mapping)
  $(
    'script[type="application/json"][id*="ProductJson"], script[type="application/json"][data-product-json], script[id*="product-json"]',
  ).each((_, el) => {
    try {
      const jsonText = $(el).html();
      if (!jsonText) return;
      const pData = JSON.parse(jsonText);
      if (
        pData &&
        (pData.title || pData.name) &&
        (pData.variants || pData.options)
      ) {
        const pTitle = pData.title || pData.name;
        const pDesc = pData.description || metaDescription || pTitle;
        const pCurrency =
          (typeof pData.currency === "string" &&
            /^[A-Za-z]{3}$/.test(pData.currency.trim()) &&
            pData.currency.trim().toUpperCase()) ||
          (typeof pData.presentment_currency === "string" &&
            /^[A-Za-z]{3}$/.test(pData.presentment_currency.trim()) &&
            pData.presentment_currency.trim().toUpperCase()) ||
          pageCurrency;
        const pPrice = resolveShopifyPrice(
          pData.price,
          pData,
          pageRefPrice,
          pCurrency,
        );
        const pImg =
          pData.featured_image ||
          (Array.isArray(pData.images) ? pData.images[0] : "") ||
          ogImage;
        const pUrl = pData.url
          ? new URL(pData.url, origin).href
          : currentUrlStr;
        const pId = String(pData.id || `SHOPIFY-${Date.now()}`);

        const extractedOptions = Array.isArray(pData.options)
          ? pData.options.map((opt: any) =>
              typeof opt === "string"
                ? { name: opt, values: [] }
                : { name: opt.name || "Option", values: opt.values || [] },
            )
          : [];

        const extractedVariants = Array.isArray(pData.variants)
          ? pData.variants.map((v: any) => ({
              id: String(v.id),
              title: v.title || v.name,
              price:
                v.price !== undefined && v.price !== null && v.price !== ""
                  ? resolveShopifyPrice(v.price, pData, pageRefPrice, pCurrency)
                  : pPrice,
              available:
                v.available !== undefined ? Boolean(v.available) : true,
              sku: v.sku,
              options: v.options
                ? Array.isArray(v.options)
                  ? Object.fromEntries(
                      v.options.map((val: string, idx: number) => [
                        extractedOptions[idx]?.name || `Option ${idx + 1}`,
                        val,
                      ]),
                    )
                  : v.options
                : {},
            }))
          : [];

        productsFound.push({
          externalId: pId,
          title: String(pTitle).trim(),
          description: String(pDesc).trim(),
          price: pPrice,
          currency: pCurrency,
          imageUrl: String(pImg),
          productUrl: pUrl,
          category: pData.type || "Product",
          inStock: true,
          options: extractedOptions.length > 0 ? extractedOptions : undefined,
          variants:
            extractedVariants.length > 0 ? extractedVariants : undefined,
        });
      }
    } catch {}
  });

  // 2. WooCommerce Variations Form extraction
  $("form.variations_form[data-product_variations]").each((_, el) => {
    try {
      const rawVariations = $(el).attr("data-product_variations");
      if (!rawVariations) return;
      const vData = JSON.parse(rawVariations);
      if (Array.isArray(vData) && vData.length > 0) {
        const firstVar = vData[0];
        const pPrice =
          parseFloat(firstVar.display_price || firstVar.price || "0") || 0;
        const pUrl = currentUrlStr;
        const pId = String(firstVar.variation_id || `WOO-${Date.now()}`);

        const extractedVariants = vData.map((v: any) => ({
          id: String(v.variation_id || v.id),
          price: parseFloat(v.display_price || v.price || "0") || pPrice,
          available:
            v.is_in_stock !== undefined ? Boolean(v.is_in_stock) : true,
          sku: v.sku,
          options: v.attributes || {},
        }));

        const optionsMap: Record<string, Set<string>> = {};
        vData.forEach((v: any) => {
          if (v.attributes) {
            Object.entries(v.attributes).forEach(([k, val]) => {
              const cleanKey = k.replace(/^attribute_pa_|^attribute_/i, "");
              if (!optionsMap[cleanKey]) optionsMap[cleanKey] = new Set();
              if (val) optionsMap[cleanKey].add(String(val));
            });
          }
        });

        const extractedOptions = Object.entries(optionsMap).map(
          ([name, set]) => ({
            name,
            values: Array.from(set),
          }),
        );

        if (productsFound.length > 0) {
          productsFound[0].options = extractedOptions;
          productsFound[0].variants = extractedVariants;
        } else {
          const wooTitle =
            $("h1").first().text().trim() || pageTitle.split(/[-–|]/)[0].trim();
          const wooImg =
            $('meta[property="og:image"]').attr("content") ||
            $(".woocommerce-product-gallery img, .product-image img, img")
              .first()
              .attr("src") ||
            ogImage ||
            "";
          const fullWooImg = wooImg
            ? wooImg.startsWith("http")
              ? wooImg
              : new URL(wooImg, origin).href
            : "";
          const wooButtonId =
            $('form.cart button[name="add-to-cart"]').val() ||
            $('form.cart input[name="add-to-cart"]').val() ||
            $('form.cart input[name="product_id"]').val() ||
            $("[data-product_id]").first().attr("data-product_id");

          const wooCurrency =
            (typeof firstVar.currency === "string" &&
              /^[A-Za-z]{3}$/.test(firstVar.currency.trim()) &&
              firstVar.currency.trim().toUpperCase()) ||
            detectCurrencyFromText(
              $(
                ".woocommerce-Price-currencySymbol, .woocommerce-Price-amount, .summary .price",
              )
                .first()
                .text(),
            ) ||
            pageCurrency;

          productsFound.push({
            externalId: wooButtonId ? String(wooButtonId).trim() : pId,
            title: wooTitle || "Product",
            description:
              metaDescription || `${wooTitle || "Product"} - Available at ${pUrl}`,
            price: pPrice,
            currency: wooCurrency,
            imageUrl: fullWooImg,
            productUrl: pUrl,
            category: "Products",
            inStock: true,
            options: extractedOptions.length > 0 ? extractedOptions : undefined,
            variants:
              extractedVariants.length > 0 ? extractedVariants : undefined,
          });
        }
      }
    } catch {}
  });

  // 3. JSON-LD structured product metadata
  if (productsFound.length === 0) {
    $('script[type="application/ld+json"]').each((_, element) => {
      try {
        const jsonText = $(element).html();
        if (!jsonText) return;
        const data = JSON.parse(jsonText);
        const items = Array.isArray(data) ? data : [data];

        for (const item of items) {
          if (
            item["@type"] === "Product" ||
            item["@type"] === "http://schema.org/Product" ||
            item["@type"] === "Service" ||
            item["@type"] === "http://schema.org/Service"
          ) {
            const baseTitle = String(item.name || pageTitle).trim();
            const description = String(
              item.description || metaDescription || baseTitle,
            ).trim();
            const rawOffers = item.offers || {};
            const offers = Array.isArray(rawOffers)
              ? rawOffers
              : Array.isArray(rawOffers.offers)
                ? rawOffers.offers
                : [rawOffers];

            const imageUrl = Array.isArray(item.image)
              ? item.image[0]
              : item.image || ogImage || "";
            const productUrl = item.url
              ? new URL(item.url, origin).href
              : currentUrlStr;
            const category = item.category || "General";

            const hasMultipleNamedOffers =
              offers.length > 1 &&
              offers.some((o: any) =>
                Boolean(o.name && o.name.trim().length > 0),
              );

            if (hasMultipleNamedOffers) {
              for (let i = 0; i < offers.length; i++) {
                const off = offers[i];
                const offName = String(off.name || `Option ${i + 1}`).trim();
                const fullItemTitle = baseTitle
                  .toLowerCase()
                  .includes(offName.toLowerCase())
                  ? baseTitle
                  : `${baseTitle} - ${offName}`;
                const offPrice =
                  parseFloat(off.price || off.lowPrice || "0") || 0;
                const offCurrency = off.priceCurrency || "USD";
                const offSku = generateDeterministicExternalId(
                  productUrl,
                  fullItemTitle,
                  off.sku || off.identifier,
                );

                productsFound.push({
                  externalId: offSku,
                  title: fullItemTitle,
                  description: `${fullItemTitle} - ${description}`,
                  price: offPrice,
                  currency: offCurrency,
                  imageUrl: String(imageUrl),
                  productUrl: String(productUrl),
                  category: String(category),
                  inStock: off.availability
                    ? !off.availability.includes("OutOfStock")
                    : true,
                });
              }
            } else {
              const primaryOffer = offers[0] || {};
              const price =
                parseFloat(
                  primaryOffer.price || primaryOffer.lowPrice || "0",
                ) || 0;
              const currency = primaryOffer.priceCurrency || "USD";
              const sku = generateDeterministicExternalId(
                productUrl,
                baseTitle,
                item.sku || item.mpn,
              );

              productsFound.push({
                externalId: String(sku),
                title: baseTitle,
                description,
                price,
                currency,
                imageUrl: String(imageUrl),
                productUrl: String(productUrl),
                category: String(category),
                inStock: true,
              });
            }
          }
        }
      } catch {}
    });
  }

  const isSingleProductPage =
    /\/product[s]?\/|\/item\/|\/p\//i.test(currentUrlStr) ||
    $('button, input[type="submit"]').filter((_, el) =>
      /add\s*to\s*cart|buy\s*now|order\s*now/i.test(
        $(el).text() || String($(el).val() || ""),
      ),
    ).length > 0;

  const isArchiveOrUtilityPage =
    /\/shop\/?$|\/cart\/?$|\/checkout\/?$|\/my-account\/?$|\/product-category\/|\/category\//i.test(
      currentUrlStr,
    );

  // 4. DOM Product / Portfolio Card extraction
  if (
    productsFound.length === 0 &&
    !(isSingleProductPage && !isArchiveOrUtilityPage)
  ) {
    $(
      '.product-card, .product-item, .grid-item, [itemtype*="Product"], .project-card, article',
    ).each((idx, el) => {
      const card = $(el);
      const title = card
        .find('.product-title, .title, h2, h3, h4, [itemprop="name"]')
        .first()
        .text()
        .trim();
      const link = card.find("a").first().attr("href");
      const img =
        card.find("img").first().attr("src") ||
        card.find("img").first().attr("data-src");
      const priceText = card
        .find('.price, [itemprop="price"]')
        .first()
        .text()
        .trim();
      const priceMatch = priceText
        .replace(/,/g, "")
        .match(/(\d+(?:\.\d{1,2})?)/);
      const numericPrice = priceMatch ? parseFloat(priceMatch[1]) : 0;

      if (title && title.length > 2 && (link || img)) {
        const fullUrl = link ? new URL(link, origin).href : currentUrlStr;

        if (card.is("article")) {
          const hasProductUrl = /\/product[s]?\/|\/item\/|\/p\//i.test(fullUrl);
          const hasAddToCart =
            card
              .find('button, input[type="submit"], a')
              .filter((_, b) =>
                /add\s*to\s*cart|buy\s*now|order\s*now/i.test(
                  $(b).text() || String($(b).val() || ""),
                ),
              ).length > 0;
          const hasProductSchema =
            card.is('[itemtype*="Product"]') ||
            card.find('[itemtype*="Product"]').length > 0;

          if (
            numericPrice <= 0 &&
            !hasProductUrl &&
            !hasAddToCart &&
            !hasProductSchema
          ) {
            return;
          }
        }

        const fullImg = img ? new URL(img, origin).href : ogImage;
        const extId = generateDeterministicExternalId(fullUrl, title);
        const cardCurrency =
          detectCurrencyFromText(priceText) || pageCurrency;

        productsFound.push({
          externalId: extId,
          title,
          description: `${title} - Details available at ${fullUrl}`,
          price: numericPrice,
          currency: cardCurrency,
          imageUrl: fullImg,
          productUrl: fullUrl,
          category: "Showcase & Products",
          inStock: true,
        });
      }
    });
  }

  // 5. Single Product Page Extraction (e.g., /product/:id or /products/:slug)
  if (productsFound.length === 0) {
    if (isSingleProductPage && !isArchiveOrUtilityPage) {
      const singleTitle =
        $("h1").first().text().trim() || pageTitle.split(/[-–|]/)[0].trim();

      let singlePrice = 0;
      let singleCurrency = pageCurrency;

      const wcPriceEl = $(
        '.woocommerce-Price-amount bdi, .woocommerce-Price-amount, ins .amount, .price ins, .price .amount, [class*="product-price" i], .summary .price, [itemprop="price"], [data-price]',
      ).first();
      if (wcPriceEl.length > 0) {
        const rawWcText = wcPriceEl.attr("data-price") || wcPriceEl.text();
        singleCurrency = detectCurrencyFromText(rawWcText) || singleCurrency;
        const wcText = rawWcText.replace(/,/g, "").trim();
        const m = wcText.match(/(\d+(?:\.\d{1,2})?)/);
        if (m) {
          singlePrice = parseFloat(m[1]);
        }
      }

      if (singlePrice === 0) {
        const priceMatch = $("body")
          .text()
          .match(/(\$|USD|৳|BDT|Tk\.?|€|EUR|£|GBP|₹|INR)\s*([\d,]+(?:\.\d{1,2})?)/i);
        if (priceMatch) {
          singleCurrency =
            detectCurrencyFromText(priceMatch[1]) || singleCurrency;
          singlePrice = parseFloat(priceMatch[2].replace(/,/g, ""));
        }
      }

      const singleImg =
        $('meta[property="og:image"]').attr("content") ||
        $("main img, .product-image img, img").first().attr("src") ||
        ogImage;
      const fullImg = singleImg
        ? singleImg.startsWith("http")
          ? singleImg
          : new URL(singleImg, origin).href
        : "";

      const extractedOptions: Array<{ name: string; values: string[] }> = [];

      const addExtractedOption = (name: string, values: string[]) => {
        if (!name || !values || values.length === 0) return;
        const cleanName =
          name.trim().charAt(0).toUpperCase() + name.trim().slice(1);
        const uniqueVals = Array.from(
          new Set(
            values
              .map((v) => v.trim())
              .filter(
                (v) =>
                  v.length > 0 &&
                  v.length < 50 &&
                  !/^(add\s*to\s*cart|buy\s*now|checkout|login|signup)$/i.test(
                    v,
                  ),
              ),
          ),
        );
        if (uniqueVals.length === 0) return;

        const existing = extractedOptions.find(
          (o) => o.name.toLowerCase() === cleanName.toLowerCase(),
        );
        if (existing) {
          existing.values = Array.from(
            new Set([...existing.values, ...uniqueVals]),
          );
        } else {
          extractedOptions.push({ name: cleanName, values: uniqueVals });
        }
      };

      $(
        'p, label, h2, h3, h4, h5, h6, legend, [class*="label" i], [class*="heading" i], [class*="title" i]',
      ).each((_, headingEl) => {
        if (
          $(headingEl).closest(
            'footer, header, nav, [class*="footer" i], [class*="header" i], [class*="nav" i]',
          ).length > 0
        ) {
          return;
        }

        if (
          $(headingEl).find('button, input[type="radio"], [role="radio"]')
            .length > 0
        )
          return;

        const text = $(headingEl).text().trim().replace(/\s+/g, " ");
        if (!text || text.length > 35) return;

        if (
          /^(company|get\s*in\s*touch|about\s*us|customer\s*service|subscribe|newsletter|follow\s*us|social|links|navigation|copyright)$/i.test(
            text,
          )
        ) {
          return;
        }

        const match = text.match(
          /^(?:Select|Choose|Pick|Available)?\s*([A-Za-z0-9\s_-]+?)(?:\s*:|\s*Options)?$/i,
        );
        if (match && match[1]) {
          let candidateName = match[1].trim();
          if (!candidateName || candidateName.split(/\s+/).length > 3) return;
          if (
            /^(company|get\s*in\s*touch|product|item|quantity|qty|cart|checkout|price|shipping|review|rating|delivery|details?|description|login|order|related|recommended|category)$/i.test(
              candidateName,
            )
          ) {
            return;
          }

          const nextEl = $(headingEl).next();
          let buttonsInContainer = nextEl
            .find(
              'button, input[type="radio"], [role="radio"], [role="button"], .swatch, .option-btn, li',
            )
            .filter((_, b) => {
              const bText = $(b).text().trim();
              return (
                bText.length > 0 &&
                !/add\s*to\s*cart|buy\s*now|checkout|login|signup/i.test(bText)
              );
            });

          if (
            buttonsInContainer.length === 0 &&
            nextEl.is(
              'button, input[type="radio"], [role="radio"], [role="button"]',
            )
          ) {
            buttonsInContainer = nextEl;
          }

          if (buttonsInContainer.length === 0) {
            const parentContainer = $(headingEl).parent();
            buttonsInContainer = parentContainer
              .find(
                'button, input[type="radio"], [role="radio"], [role="button"], .swatch, .option-btn, li',
              )
              .filter((_, b) => {
                const bText = $(b).text().trim();
                return (
                  bText.length > 0 &&
                  !/add\s*to\s*cart|buy\s*now|checkout|login|signup/i.test(
                    bText,
                  )
                );
              });
          }

          if (buttonsInContainer.length > 0) {
            const vals = buttonsInContainer
              .map((_, b) => $(b).text().trim())
              .get();
            addExtractedOption(candidateName, vals);
          }
        }
      });

      $("select").each((_, sel) => {
        const selectEl = $(sel);

        if (
          selectEl.closest(
            '#reviews, #review_form, #commentform, .comment-form, .woocommerce-ordering, form[class*="comment" i], nav, footer, header',
          ).length > 0
        ) {
          return;
        }

        let optName =
          selectEl.attr("name") ||
          selectEl.attr("id") ||
          selectEl.prev("label").text().trim() ||
          selectEl.parent().find("label").text().trim() ||
          selectEl.parent().find("p, span, h4, h5").first().text().trim() ||
          "Option";
        optName = optName
          .replace(/[-_]/g, " ")
          .replace(/attribute/i, "")
          .replace(/select/i, "")
          .replace(/choose/i, "")
          .trim();

        if (
          /^(rating|review|orderby|sort|country|state|billing|shipping|lang|language|currency)$/i.test(
            optName,
          )
        ) {
          return;
        }

        const vals: string[] = [];
        selectEl.find("option").each((_, opt) => {
          const t = $(opt).text().trim();
          if (
            t &&
            !/choose|select|pick|rate…|perfect|good|average|very poor/i.test(
              t,
            ) &&
            t.length > 0 &&
            t.length < 40
          ) {
            vals.push(t);
          }
        });

        if (vals.length > 0) {
          addExtractedOption(optName, vals);
        }
      });

      const sizeButtons = $("button, .size-btn, [data-size]").filter((_, el) =>
        /^(xs|s|m|l|xl|xxl|2xl|3xl|\d{2})$/i.test($(el).text().trim()),
      );
      if (sizeButtons.length > 0) {
        addExtractedOption(
          "Size",
          sizeButtons.map((_, el) => $(el).text().trim()).get(),
        );
      }

      const storageButtons = $("button, .option-btn, [data-storage]").filter(
        (_, el) => /^\d+\s*(gb|tb|mb)$/i.test($(el).text().trim()),
      );
      if (storageButtons.length > 0) {
        addExtractedOption(
          "Storage",
          storageButtons.map((_, el) => $(el).text().trim()).get(),
        );
      }

      const weightButtons = $("button, .option-btn, [data-weight]").filter(
        (_, el) => /^\d+\s*(g|kg|lb|oz|ml|l)$/i.test($(el).text().trim()),
      );
      if (weightButtons.length > 0) {
        addExtractedOption(
          "Weight",
          weightButtons.map((_, el) => $(el).text().trim()).get(),
        );
      }

      const colorButtons = $(
        "[data-color], .color-swatch, .swatch[data-value], button [style*='background-color'], button [style*='background:']",
      );
      if (colorButtons.length > 0) {
        const colorVals = colorButtons
          .map((_, el) => {
            const btnParent = $(el).is("button")
              ? $(el)
              : $(el).closest("button");
            return (
              $(el).attr("data-color") ||
              $(el).attr("data-value") ||
              $(el).attr("title") ||
              btnParent.text().trim() ||
              $(el).text().trim()
            );
          })
          .get()
          .filter(
            (v) => Boolean(v) && v.length < 30 && !/add\s*to\s*cart/i.test(v),
          );
        if (colorVals.length > 0) {
          addExtractedOption("Color", colorVals);
        }
      }

      const wcButtonId =
        $('form.cart button[name="add-to-cart"]').val() ||
        $('form.cart input[name="add-to-cart"]').val() ||
        $("button.single_add_to_cart_button[value]").val() ||
        $('form.cart input[name="product_id"]').val() ||
        $("[data-product_id]").first().attr("data-product_id");

      const extractedId = wcButtonId
        ? String(wcButtonId).trim()
        : generateDeterministicExternalId(currentUrlStr, singleTitle);

      if (singleTitle && singleTitle.length > 2) {
        productsFound.push({
          externalId: extractedId,
          title: singleTitle,
          description:
            metaDescription || `${singleTitle} - Available at ${currentUrlStr}`,
          price: singlePrice,
          currency: singleCurrency,
          imageUrl: fullImg,
          productUrl: currentUrlStr,
          category: "Products",
          inStock: true,
          options: extractedOptions.length > 0 ? extractedOptions : undefined,
        });
      }
    }
  }

  // 6. Collection / Catalog Page Link Extraction
  if (productsFound.length === 0) {
    $('a[href*="/product/"], a[href*="/products/"]').each((idx, el) => {
      const link = $(el);
      const href = link.attr("href");
      if (!href) return;
      const fullUrl = href.startsWith("http")
        ? href
        : new URL(href, origin).href;

      const title =
        link.find("h2, h3, h4, p, span").first().text().trim() ||
        link.text().trim();
      const img =
        link.find("img").attr("src") || link.find("img").attr("data-src");
      const priceText = link
        .text()
        .match(/(\$|USD|CHF|৳|BDT|Tk\.?|€|EUR|£|GBP|₹|INR)\s*([\d,]+(?:\.\d{1,2})?)/i);
      const price = priceText
        ? parseFloat(priceText[2].replace(/,/g, ""))
        : 0;
      const collectionCurrency =
        (priceText && detectCurrencyFromText(priceText[1])) || pageCurrency;

      const extId = generateDeterministicExternalId(fullUrl, title);

      if (
        title &&
        title.length > 2 &&
        !/^(sale|on\s*sale|view|buy\s*now|add\s*to\s*cart|details|read\s*more|quick\s*view)$/i.test(
          title,
        ) &&
        !productsFound.some((p) => p.productUrl === fullUrl)
      ) {
        productsFound.push({
          externalId: extId,
          title,
          description: `${title} - Details available at ${fullUrl}`,
          price,
          currency: collectionCurrency,
          imageUrl: img
            ? img.startsWith("http")
              ? img
              : new URL(img, origin).href
            : "",
          productUrl: fullUrl,
          category: "Collection",
          inStock: true,
        });
      }
    });
  }

  // 3. Extract Knowledge in Document Order
  const headings: string[] = [];
  const contentBlocks: string[] = [];
  const seenBlockTexts = new Set<string>();
  const orderedBlocks: string[] = [];

  const $contentRoot =
    $("main").length > 0 ? $("main").first().clone() : $("body").clone();
  $contentRoot.find("script, style, noscript, svg, nav").remove();

  $contentRoot
    .find(
      "h1, h2, h3, h4, h5, h6, p, li, pre, code, blockquote, dd, dt, tr",
    )
    .each((_, el) => {
      const tag = ((el as any).tagName || "").toLowerCase();
      if (tag === "code" && $(el).parent().is("pre")) return;
      const rawText = $(el).text().trim().replace(/\s+/g, " ");
      if (!rawText) return;

      if (/^h[1-6]$/.test(tag)) {
        if (rawText.length > 1) {
          const line = `### ${rawText}`;
          headings.push(line);
          if (!seenBlockTexts.has(rawText.toLowerCase())) {
            seenBlockTexts.add(rawText.toLowerCase());
            orderedBlocks.push(line);
          }
        }
        return;
      }

      if (tag === "pre" || tag === "code") {
        if (rawText.length >= 4 && !seenBlockTexts.has(rawText.toLowerCase())) {
          seenBlockTexts.add(rawText.toLowerCase());
          const codeBlock = `\`${rawText}\``;
          contentBlocks.push(codeBlock);
          orderedBlocks.push(codeBlock);
        }
        return;
      }

      if (rawText.length >= 2 && !seenBlockTexts.has(rawText.toLowerCase())) {
        seenBlockTexts.add(rawText.toLowerCase());
        contentBlocks.push(rawText);
        orderedBlocks.push(rawText);
      }
    });

  $contentRoot.find("span, div, strong, b").each((_, el) => {
    if ($(el).children().length > 0) return;
    const text = $(el).text().trim().replace(/\s+/g, " ");
    if (
      text.length >= 2 &&
      text.length <= 200 &&
      !seenBlockTexts.has(text.toLowerCase()) &&
      (/(\$|€|£|BDT|credits?|month|year|free|starter|pro|enterprise|lifetime|onetime)/i.test(
        text,
      ) ||
        /\d/.test(text))
    ) {
      seenBlockTexts.add(text.toLowerCase());
      contentBlocks.push(text);
      orderedBlocks.push(text);
    }
  });

  const pageLinksSet = new Set<string>();
  $("a").each((_, el) => {
    const linkText = $(el).text().trim().replace(/\s+/g, " ");
    const href = $(el).attr("href");
    if (
      linkText &&
      href &&
      linkText.length > 1 &&
      !href.startsWith("#") &&
      !href.startsWith("javascript:")
    ) {
      try {
        const fullUrl = new URL(href, currentUrlStr).href;
        pageLinksSet.add(`- [${linkText}](${fullUrl})`);
      } catch {}
    }
  });
  const pageLinks = Array.from(pageLinksSet).slice(0, 40);

  const headerPrefix = `# ${pageTitle} (${currentUrlStr})\n`;
  const linksSection =
    pageLinks.length > 0
      ? `\n\n### Page Links & Navigation:\n${pageLinks.join("\n")}`
      : "";
  const pageMarkdown = `${headerPrefix}${metaDescription ? `Description: ${metaDescription}\n` : ""}\n${orderedBlocks.slice(0, 60).join("\n\n")}${linksSection}`;

  const chunkPayloads: Array<{ content: string; embedding: number[] | null }> =
    [];
  let currentChunk = `${headerPrefix}${metaDescription ? `Description: ${metaDescription}\n` : ""}\n`;
  const elementsToChunk = [...orderedBlocks, ...pageLinks];

  for (const el of elementsToChunk) {
    currentChunk += el + "\n";
    if (currentChunk.length >= 900) {
      const content = currentChunk.trim();
      let embedding: number[] | null = null;
      try {
        const emb = await generateEmbedding(currentChunk);
        if (emb && emb.some((v) => v !== 0)) {
          embedding = emb;
        }
      } catch {}
      chunkPayloads.push({ content, embedding });
      currentChunk = `${headerPrefix}\n`;
    }
  }

  if (currentChunk.trim().length > headerPrefix.length + 10) {
    const content = currentChunk.trim();
    let embedding: number[] | null = null;
    try {
      const emb = await generateEmbedding(currentChunk);
      if (emb && emb.some((v) => v !== 0)) {
        embedding = emb;
      }
    } catch {}
    chunkPayloads.push({ content, embedding });
  }

  let chunksCreated = 0;
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `DELETE FROM "KnowledgeChunk" WHERE "merchantId" = $1 AND "url" = $2`,
        merchantId,
        currentUrlStr,
      );

      for (const payload of chunkPayloads) {
        const kChunk = await (tx as any).knowledgeChunk.create({
          data: {
            merchantId,
            url: currentUrlStr,
            content: payload.content,
          },
        });
        chunksCreated++;

        if (payload.embedding) {
          await tx.$executeRawUnsafe(
            `UPDATE "KnowledgeChunk" SET embedding = $1::vector WHERE id = $2`,
            `[${payload.embedding.join(",")}]`,
            kChunk.id,
          );
        }
      }
    });
  } catch (err) {
    logger.error(`KnowledgeChunk transaction error on ${currentUrlStr}:`, err);
  }

  for (const prod of productsFound) {
    try {
      const cleanProductUrl = String(prod.productUrl || "")
        .split("#")[0]
        .replace(/\/respond\/?$/i, "/");

      const contentToEmbed = `Product/Project: ${prod.title}. Category: ${prod.category}. Price: $${prod.price} ${prod.currency}. Link: ${cleanProductUrl}. Description: ${prod.description}`;
      const embedding = await generateEmbedding(contentToEmbed);

      const savedProduct = await prisma.product.upsert({
        where: {
          merchantId_externalId: { merchantId, externalId: prod.externalId },
        },
        create: {
          merchantId,
          externalId: prod.externalId,
          title: prod.title,
          description: prod.description,
          price: prod.price,
          currency: prod.currency,
          imageUrl: prod.imageUrl,
          productUrl: cleanProductUrl,
          category: prod.category,
          inStock: prod.inStock,
          options: prod.options ? (prod.options as any) : undefined,
          variants: prod.variants ? (prod.variants as any) : undefined,
        },
        update: {
          title: prod.title,
          description: prod.description,
          price: prod.price,
          currency: prod.currency,
          imageUrl: prod.imageUrl,
          productUrl: cleanProductUrl,
          category: prod.category,
          inStock: prod.inStock,
          ...(prod.options ? { options: prod.options as any } : {}),
          ...(prod.variants ? { variants: prod.variants as any } : {}),
        },
      });

      const vectorStr = `[${embedding.join(",")}]`;
      await prisma
        .$executeRawUnsafe(
          `UPDATE "Product" SET embedding = $1::vector WHERE id = $2`,
          vectorStr,
          savedProduct.id,
        )
        .catch(() => {});
    } catch (err) {
      logger.error(`Scraper: Failed to index product ${prod.title}:`, err);
    }
  }

  return {
    products: productsFound,
    chunksCount: chunksCreated,
    pageTitle,
    pageMarkdown,
  };
}
