import * as cheerio from "cheerio";
import crypto from "crypto";
import dns from "dns";
import net from "net";
import puppeteer from "puppeteer";
import { prisma } from "../config/db";
import { getRedisClient } from "../config/redis";
import { generateEmbedding } from "../utils/embeddings";
import { logger } from "../utils/logger";
import { invalidateMerchantCache } from "../modules/chat/utils/chatCache";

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

export interface ScrapeResult {
  url: string;
  pageTitle: string;
  productsFound: ScrapedProduct[];
  markdownContent: string;
  indexedCount: number;
  pagesCrawledCount: number;
  knowledgeChunksCount: number;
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

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const withoutZone = ip.split("%")[0].toLowerCase();
  const halves = withoutZone.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = tok.split(".").map((n) => Number(n));
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseGroups(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

export function isSafeIp(ip: string): boolean {
  const cleanIp = ip.replace(/^\[|\]$/g, "").split("%")[0].trim();
  if (net.isIPv4(cleanIp)) {
    return !isPrivateOrReservedIpv4(cleanIp);
  }
  if (net.isIPv6(cleanIp)) {
    const groups = expandIpv6(cleanIp);
    if (!groups) return false;

    const allZeroExceptLast = groups.slice(0, 7).every((g) => g === 0);
    // Unspecified (::) and loopback (::1)
    if (allZeroExceptLast && (groups[7] === 0 || groups[7] === 1)) return false;

    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96)
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isV4Mapped || groups.slice(0, 6).every((g) => g === 0)) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return !isPrivateOrReservedIpv4(v4);
    }

    // fc00::/7 (Unique local address)
    if ((groups[0] & 0xfe00) === 0xfc00) return false;
    // fe80::/10 (Link-local)
    if ((groups[0] & 0xffc0) === 0xfe80) return false;
    // ff00::/8 (Multicast)
    if ((groups[0] & 0xff00) === 0xff00) return false;
    // 100::/64 (Discard-Only)
    if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) {
      return false;
    }

    return true;
  }
  return false;
}

export async function isSafeUrl(url: URL): Promise<boolean> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname) return false;

  // Reject local and private hostnames
  if (
    hostname === "localhost" ||
    hostname === "0.0.0.0" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".lan") ||
    hostname.endsWith(".localhost")
  ) {
    return false;
  }

  if (net.isIP(hostname)) {
    return isSafeIp(hostname);
  }

  try {
    const records = await dns.promises.lookup(hostname, { all: true });
    if (!records || records.length === 0) return false;
    return records.every((record) => isSafeIp(record.address));
  } catch {
    return false;
  }
}

async function safeFetch(
  urlStr: string,
  options: RequestInit & { timeoutMs?: number; maxRedirects?: number } = {},
): Promise<Response> {
  const { timeoutMs = 10000, maxRedirects = 5, ...fetchOpts } = options;
  let currentUrl = urlStr;

  for (let i = 0; i <= maxRedirects; i++) {
    const parsed = new URL(currentUrl);
    if (!(await isSafeUrl(parsed))) {
      throw new Error(`Blocked unsafe or restricted URL: ${parsed.href}`);
    }

    const res = await fetch(parsed.href, {
      ...fetchOpts,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;
      currentUrl = new URL(location, parsed.href).href;
      continue;
    }

    return res;
  }

  throw new Error(`Too many redirects while fetching ${urlStr}`);
}

/**
 * Fetch and extract sitemap declarations from robots.txt
 */
async function fetchRobotsSitemaps(origin: string): Promise<string[]> {
  const sitemapUrls: string[] = [];
  try {
    const robotsUrl = `${origin}/robots.txt`;
    const res = await safeFetch(robotsUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; LabtoBot/2.0; +https://labtoai.com)",
      },
      timeoutMs: 5000,
    });
    if (res.ok) {
      const text = await res.text();
      const matches = text.matchAll(/Sitemap:\s*(https?:\/\/[^\s\r\n]+)/gi);
      for (const m of matches) {
        if (m[1]) sitemapUrls.push(m[1].trim());
      }
    }
  } catch {
    // robots.txt optional
  }
  return sitemapUrls;
}

/**
 * Recursively parse sitemap XML or sitemap index files for page and product URLs
 */
async function fetchSitemapUrls(
  sitemapUrl: string,
  maxDepth = 2,
  visitedSitemaps = new Set<string>(),
): Promise<string[]> {
  if (maxDepth <= 0 || visitedSitemaps.has(sitemapUrl)) return [];
  visitedSitemaps.add(sitemapUrl);

  const discoveredUrls: string[] = [];
  try {
    const parsedSitemapUrl = new URL(sitemapUrl);
    if (!(await isSafeUrl(parsedSitemapUrl))) {
      return [];
    }

    const res = await safeFetch(parsedSitemapUrl.href, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; LabtoBot/2.0; +https://labtoai.com)",
        Accept: "application/xml,text/xml,*/*",
      },
      timeoutMs: 6000,
    });
    if (!res.ok) return [];

    const xml = await res.text();
    const $ = cheerio.load(xml, { xmlMode: true });

    // Check for nested sitemaps in <sitemapindex>
    const subSitemaps: string[] = [];
    $("sitemap > loc").each((_, el) => {
      const loc = $(el).text().trim();
      if (loc) subSitemaps.push(loc);
    });

    for (const sub of subSitemaps.slice(0, 10)) {
      try {
        const subParsed = new URL(sub);
        if (!(await isSafeUrl(subParsed))) continue;
        const subUrls = await fetchSitemapUrls(
          subParsed.href,
          maxDepth - 1,
          visitedSitemaps,
        );
        discoveredUrls.push(...subUrls);
      } catch {
        // skip invalid nested sitemap URL
      }
    }

    // Check for URLs in <urlset>
    $("url > loc").each((_, el) => {
      const loc = $(el).text().trim();
      if (loc && (loc.startsWith("http://") || loc.startsWith("https://"))) {
        discoveredUrls.push(loc);
      }
    });
  } catch (e) {
    logger.debug(`Optional sitemap check failed for ${sitemapUrl}`);
  }
  return discoveredUrls;
}

/**
 * Discover all potential sitemaps from robots.txt and standard locations
 */
async function discoverAllSitemapUrls(origin: string): Promise<string[]> {
  const candidateSitemaps = new Set<string>();

  // 1. Check robots.txt declared sitemaps
  const robotsSitemaps = await fetchRobotsSitemaps(origin);
  robotsSitemaps.forEach((s) => candidateSitemaps.add(s));

  // 2. Common framework and CMS sitemap locations
  const standardLocations = [
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/wp-sitemap.xml`,
    `${origin}/sitemap_products_1.xml`,
    `${origin}/sitemap_pages_1.xml`,
  ];
  standardLocations.forEach((loc) => candidateSitemaps.add(loc));

  const allFoundUrls: string[] = [];
  const visitedSitemaps = new Set<string>();

  for (const sitemap of candidateSitemaps) {
    try {
      const urls = await fetchSitemapUrls(sitemap, 2, visitedSitemaps);
      allFoundUrls.push(...urls);
    } catch {}
  }

  return Array.from(new Set(allFoundUrls));
}

export function decodeCloudflareEmail(encodedHex: string): string {
  try {
    let email = "";
    const r = parseInt(encodedHex.substring(0, 2), 16);
    for (let n = 2; n < encodedHex.length; n += 2) {
      const charCode = parseInt(encodedHex.substring(n, n + 2), 16) ^ r;
      email += String.fromCharCode(charCode);
    }
    return email;
  } catch {
    return "";
  }
}

/**
 * Indexes a single page's markdown and structured items into KnowledgeChunk and Product
 */
async function indexPageContent(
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

  const metaDescription =
    $('meta[name="description"]').attr("content") ||
    $('meta[property="og:description"]').attr("content") ||
    "";

  const ogImage =
    $('meta[property="og:image"]').attr("content") ||
    $('meta[name="twitter:image"]').attr("content") ||
    "";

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
        const pPrice = pData.price
          ? typeof pData.price === "number"
            ? pData.price > 1000
              ? pData.price / 100
              : pData.price
            : parseFloat(pData.price)
          : 0;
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
              price: v.price
                ? typeof v.price === "number"
                  ? v.price > 1000
                    ? v.price / 100
                    : v.price
                  : parseFloat(v.price)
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
          currency: "USD",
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

          productsFound.push({
            externalId: wooButtonId ? String(wooButtonId).trim() : pId,
            title: wooTitle || "Product",
            description:
              metaDescription || `${wooTitle || "Product"} - Available at ${pUrl}`,
            price: pPrice,
            currency: "USD",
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

            // If there are multiple distinct named offers/plans (e.g. Free Plan, Starter Plan, Pro Plan)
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

  // 4. DOM Product / Portfolio Card extraction
  if (productsFound.length === 0) {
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
      const numericPrice = parseFloat(priceText.replace(/[^0-9.]/g, "")) || 0;

      if (title && title.length > 2 && (link || img)) {
        const fullUrl = link ? new URL(link, origin).href : currentUrlStr;
        const fullImg = img ? new URL(img, origin).href : ogImage;
        const extId = generateDeterministicExternalId(fullUrl, title);

        productsFound.push({
          externalId: extId,
          title,
          description: `${title} - Details available at ${fullUrl}`,
          price: numericPrice,
          currency: "USD",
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

    if (isSingleProductPage && !isArchiveOrUtilityPage) {
      const singleTitle =
        $("h1").first().text().trim() || pageTitle.split(/[-–|]/)[0].trim();

      let singlePrice = 0;

      // 1. Try WooCommerce and standard ecommerce price DOM selectors
      const wcPriceEl = $(
        '.woocommerce-Price-amount bdi, .woocommerce-Price-amount, ins .amount, .price ins, .price .amount, [class*="product-price" i], .summary .price, [itemprop="price"], [data-price]',
      ).first();
      if (wcPriceEl.length > 0) {
        const wcText = (wcPriceEl.attr("data-price") || wcPriceEl.text())
          .replace(/,/g, "")
          .trim();
        const m = wcText.match(/(\d+(?:\.\d{1,2})?)/);
        if (m) {
          singlePrice = parseFloat(m[1]);
        }
      }

      // 2. Fallback to full body currency regex
      if (singlePrice === 0) {
        const priceMatch = $("body")
          .text()
          .match(/(?:\$|USD|৳|Tk|€|£|₹)\s*(\d+(?:\.\d{1,2})?)/i);
        if (priceMatch) {
          singlePrice = parseFloat(priceMatch[1]);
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

      // Helper to add unique option names and values cleanly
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

      // 1. Universal Semantic Heading & Sibling Container Traversal
      // Matches headings like "Select Size", "Select Color", "Select Storage", "Choose Flavor", "Material:", etc.
      $(
        'p, label, h2, h3, h4, h5, h6, legend, [class*="label" i], [class*="heading" i], [class*="title" i]',
      ).each((_, headingEl) => {
        // Skip elements in footer, navigation, or header bars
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

      // 2. Generic <select> option extraction (Dropdowns: Storage, Weight, Flavor, Material, Color, Size, etc.)
      $("select").each((_, sel) => {
        const selectEl = $(sel);

        // Skip review ratings, comment forms, cart ordering, and search/nav dropdowns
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

        // Hard skip non-product select fields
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

      // 3. Fallback Pattern Matchers (Sizes, Storage, Weights, Colors)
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

      // Extract WooCommerce numeric Post ID if present on page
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
          currency: "USD",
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
      const priceText = link.text().match(/\$\s*(\d+(?:\.\d{1,2})?)/);
      const price = priceText ? parseFloat(priceText[1]) : 0;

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
          currency: "USD",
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

  // 3. Extract Knowledge in Document Order (Headings, Paragraphs, Lists, Code, Pricing/Plan Cards)
  const headings: string[] = [];
  const contentBlocks: string[] = [];
  const seenBlockTexts = new Set<string>();
  const orderedBlocks: string[] = [];

  // Clone body without script/style/noscript/svg for clean main-content extraction
  const $contentRoot = $("main").length > 0 ? $("main").first().clone() : $("body").clone();
  $contentRoot.find("script, style, noscript, svg, nav").remove();

  $contentRoot
    .find(
      "h1, h2, h3, h4, h5, h6, p, li, pre, code, blockquote, dd, dt, tr",
    )
    .each((_, el) => {
      const tag = ((el as any).tagName || "").toLowerCase();
      // Skip nested elements whose parent in this selector already captured them cleanly, except headings/code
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

  // Also capture leaf pricing/badge spans/divs (e.g. "$2", "/month", "10,000 AI Smart Credits") missed by <p>/<li>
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

  // 4. Save Rich Document-Order Chunks (~900 chars) to KnowledgeChunk with vector embeddings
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

  // Clean previous chunks for this specific page and insert new ones atomically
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

  // 5. Upsert discovered products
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

/**
 * Detects whether the fetched HTML is an un-hydrated Single Page Application (SPA),
 * such as React (Vite/CRA), Next.js client bailout, or Vue/Nuxt,
 * even when Cloudflare, Google Tag Manager, or widget scripts have been injected.
 */
export function isClientSideSpa(html: string): boolean {
  if (!html) return false;

  if (
    html.includes("BAILOUT_TO_CLIENT_SIDE_RENDERING") ||
    html.includes('data-dgst="BAILOUT')
  ) {
    return true;
  }

  // Check for Next.js App Router / SPA shells where <main> has minimal rendered text
  const mainMatch = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch) {
    const mainText = mainMatch[1]
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (mainText.length < 200) {
      return true;
    }
  }

  // Check for common SPA root container tags (React, Vite, Next.js, Vue)
  const hasRootDiv = /<div\s+[^>]*id=["'](root|__next|app)["'][^>]*>/i.test(html);
  if (!hasRootDiv) return false;

  // 1. Explicit empty root container (e.g. <div id="root"></div> or with comments)
  if (/<div\s+[^>]*id=["'](root|__next|app)["'][^>]*>\s*(<!--[\s\S]*?-->\s*)*<\/div>/i.test(html)) {
    return true;
  }

  // 2. Unhydrated shell even with injected Cloudflare/analytics scripts (< 12000 bytes)
  if (html.length < 12000) {
    return true;
  }

  // 3. Fallback: Contains root container but has almost no semantic links/paragraphs
  const linkCount = (html.match(/<a\s+[^>]*href=/gi) || []).length;
  const paragraphCount = (html.match(/<p\b/gi) || []).length;
  if (linkCount <= 2 && paragraphCount <= 1) {
    return true;
  }

  return false;
}

/**
 * Headless Browser SPA Hydration (Smart Puppeteer Scraper)
 * Used when a modern client-rendered SPA (Next.js, React, Vue) has missing or client-rendered DOM.
 */
async function launchScraperBrowser() {
  return puppeteer.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
    ],
  });
}

export async function fetchRenderedHtmlWithPuppeteer(
  url: string,
  sharedBrowser?: any,
): Promise<string> {
  let ownBrowser: any = null;
  let page: any = null;
  try {
    const parsed = new URL(url);
    if (!(await isSafeUrl(parsed))) {
      logger.warn(`[Puppeteer] Blocked unsafe URL: ${url}`);
      return "";
    }

    let browser = sharedBrowser;
    if (!browser) {
      logger.info(
        `[Puppeteer] Launching lightweight headless browser for SPA rendering on ${url}`,
      );
      ownBrowser = await launchScraperBrowser();
      browser = ownBrowser;
    }

    page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 LabtoBot/2.0",
    );

    // Save memory & speed up crawl by blocking images, media, fonts, and unsafe/non-http(s) requests
    await page.setRequestInterception(true);
    page.on("request", async (req: any) => {
      try {
        const reqUrlStr = req.url();
        let reqUrl: URL;
        try {
          reqUrl = new URL(reqUrlStr);
        } catch {
          await req.abort();
          return;
        }

        if (reqUrl.protocol !== "http:" && reqUrl.protocol !== "https:") {
          await req.abort();
          return;
        }

        if (!(await isSafeUrl(reqUrl))) {
          await req.abort();
          return;
        }

        const type = req.resourceType();
        if (["image", "media", "font"].includes(type)) {
          await req.abort();
        } else {
          await req.continue();
        }
      } catch {
        try {
          await req.abort();
        } catch {}
      }
    });

    await page
      .goto(url, { waitUntil: "networkidle2", timeout: 20000 })
      .catch(() => {
        return page.goto(url, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
      });
    // Sleep for React/Next.js client state hydration
    await new Promise((resolve) => setTimeout(resolve, 2500));

    const content = await page.content();
    if (
      content.includes("This page couldn’t load") ||
      content.includes("This page couldn't load")
    ) {
      logger.warn(
        `[Puppeteer] Page rendered WebGL fallback error, preserving static HTML`,
      );
      return "";
    }

    logger.info(
      `[Puppeteer] Rendered SPA HTML successfully (${content.length} bytes) for ${url}`,
    );
    return content;
  } catch (err: any) {
    logger.warn(
      `[Puppeteer] Headless render skipped or failed on ${url}: ${err?.message || err}`,
    );
    return "";
  } finally {
    if (page) {
      try {
        await page.close();
      } catch {}
    }
    if (ownBrowser) {
      try {
        await ownBrowser.close();
      } catch {}
    }
  }
}

/**
 * Main Full Hybrid Web Crawler
 */
export async function scrapeWebsite(
  targetUrl: string,
  merchantId: string,
): Promise<ScrapeResult> {
  logger.info(
    `Scraper: Starting 4-tier hybrid web crawl for merchant ${merchantId} on ${targetUrl}`,
  );

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(
      targetUrl.startsWith("http") ? targetUrl : `https://${targetUrl}`,
    );
  } catch (err) {
    throw new Error(`Invalid target URL: ${targetUrl}`);
  }

  if (!(await isSafeUrl(parsedUrl))) {
    throw new Error(
      `Target URL '${targetUrl}' is invalid or resolves to a restricted/private network address.`,
    );
  }

  const visitedUrls = new Set<string>();
  const queue: string[] = [parsedUrl.href];
  const maxPages = 100;

  // ── Tier 1 & Tier 2: Opportunistic Sitemaps & robots.txt Discovery ──
  try {
    const sitemapUrls = await discoverAllSitemapUrls(parsedUrl.origin);
    for (const url of sitemapUrls) {
      try {
        const u = new URL(url);
        if (
          u.hostname === parsedUrl.hostname &&
          !visitedUrls.has(u.href) &&
          !queue.includes(u.href)
        ) {
          queue.push(u.href);
        }
      } catch {}
    }
    logger.info(
      `Scraper: Sitemap/robots discovery found ${sitemapUrls.length} potential URLs`,
    );
  } catch (err) {
    logger.debug("Sitemap discovery skipped or unavailable");
  }

  const allProductsFound: ScrapedProduct[] = [];
  let totalKnowledgeChunks = 0;
  let mainPageTitle = parsedUrl.hostname;
  let mainMarkdown = "";

  let sharedBrowser: any = null;

  // ── Tier 3 & Tier 4: Recursive Deep DOM & SPA Route Crawler ──
  try {
    while (queue.length > 0 && visitedUrls.size < maxPages) {
      const currentUrlStr = queue.shift()!;
      if (visitedUrls.has(currentUrlStr)) continue;
      visitedUrls.add(currentUrlStr);

      try {
        const currentUrlObj = new URL(currentUrlStr);
        if (!(await isSafeUrl(currentUrlObj))) continue;

        logger.info(`Scraping page: ${currentUrlStr}`);
        const response = await safeFetch(currentUrlStr, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 LabtoBot/2.0",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          },
          timeoutMs: 10000, // 10s timeout per page
        });

        if (!response.ok) continue;

        let html = await response.text();

        // Detect Client-Side React/Next.js SPA or SSR Bailout
        const isSpaBailout = isClientSideSpa(html);

        if (isSpaBailout) {
          logger.info(
            `[Scraper] SPA / Client-Side Rendering detected on ${currentUrlStr}. Running Headless Hydration...`,
          );
          if (!sharedBrowser) {
            logger.info(
              `[Puppeteer] Launching shared headless browser for ${parsedUrl.origin}`,
            );
            sharedBrowser = await launchScraperBrowser();
          }
          const hydratedHtml = await fetchRenderedHtmlWithPuppeteer(
            currentUrlStr,
            sharedBrowser,
          );
          if (hydratedHtml && hydratedHtml.length > html.length) {
            html = hydratedHtml;
          }
        }

        // Index current page content
        const { products, chunksCount, pageTitle, pageMarkdown } =
          await indexPageContent(
            currentUrlStr,
            html,
            merchantId,
            parsedUrl.origin,
          );

        if (currentUrlStr === parsedUrl.href) {
          mainPageTitle = pageTitle;
          mainMarkdown = pageMarkdown;
        }

        allProductsFound.push(...products);
        totalKnowledgeChunks += chunksCount;

        const currentJob = activeScrapeJobs.get(merchantId);
        if (currentJob && currentJob.isScraping) {
          currentJob.pagesCrawled = visitedUrls.size;
          currentJob.lastUpdated = Date.now();
        }

        // Discover internal links from current page
        const $ = cheerio.load(html);
        $("a[href]").each((_, el) => {
          const href = $(el).attr("href");
          if (
            href &&
            !href.startsWith("#") &&
            !href.startsWith("mailto:") &&
            !href.startsWith("tel:") &&
            !href.startsWith("javascript:")
          ) {
            try {
              const nextUrl = new URL(href, parsedUrl.origin);
              if (
                nextUrl.hostname === parsedUrl.hostname &&
                !visitedUrls.has(nextUrl.href) &&
                !queue.includes(nextUrl.href)
              ) {
                if (
                  !nextUrl.pathname.match(
                    /\.(png|jpg|jpeg|gif|svg|pdf|zip|css|js|woff|woff2)$/i,
                  )
                ) {
                  queue.push(nextUrl.href);
                }
              }
            } catch {}
          }
        });
      } catch (err) {
        logger.error(`Error scraping page ${currentUrlStr}:`, err);
      }
    }
  } finally {
    if (sharedBrowser) {
      try {
        await sharedBrowser.close();
      } catch {}
    }
  }

  // Create Master Site Index Chunk for comprehensive site-wide awareness
  try {
    const masterIndexUrl = `${parsedUrl.origin}/#site-master-index`;
    const siteMapOverview =
      `[Site Master Index: ${parsedUrl.hostname}]\nWebsite Title: ${mainPageTitle}\nTotal Indexed Pages (${visitedUrls.size}):\n` +
      Array.from(visitedUrls)
        .map((u) => `- ${u}`)
        .join("\n") +
      (allProductsFound.length > 0
        ? `\nDiscovered Projects & Showcase Items:\n` +
          allProductsFound
            .map(
              (p) =>
                `- [${p.title}](${p.productUrl}) - ${p.description || p.category || ""}`,
            )
            .join("\n")
        : "");

    let emb: number[] | null = null;
    try {
      const generated = await generateEmbedding(siteMapOverview);
      if (generated && generated.some((v) => v !== 0)) {
        emb = generated;
      }
    } catch {}

    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        `DELETE FROM "KnowledgeChunk" WHERE "merchantId" = $1 AND "url" = $2`,
        merchantId,
        masterIndexUrl,
      );

      const indexChunk = await (tx as any).knowledgeChunk.create({
        data: {
          merchantId,
          url: masterIndexUrl,
          content: siteMapOverview,
        },
      });
      totalKnowledgeChunks++;

      if (emb) {
        await tx.$executeRawUnsafe(
          `UPDATE "KnowledgeChunk" SET embedding = $1::vector WHERE id = $2`,
          `[${emb.join(",")}]`,
          indexChunk.id,
        );
      }
    });
  } catch (err) {
    logger.error("Failed to generate site master index chunk:", err);
  }

  logger.info(
    `Scraper: Complete! Crawled ${visitedUrls.size} pages. Indexed ${allProductsFound.length} items and ${totalKnowledgeChunks} knowledge chunks.`,
  );

  invalidateMerchantCache(merchantId);

  return {
    url: parsedUrl.href,
    pageTitle: mainPageTitle,
    productsFound: allProductsFound,
    markdownContent: mainMarkdown,
    indexedCount: allProductsFound.length,
    pagesCrawledCount: visitedUrls.size,
    knowledgeChunksCount: totalKnowledgeChunks,
  };
}

/**
 * Scrapes and indexes a specific single URL on demand
 */
export async function scrapeSingleUrl(targetUrl: string, merchantId: string) {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(
      targetUrl.startsWith("http") ? targetUrl : `https://${targetUrl}`,
    );
  } catch {
    throw new Error(`Invalid URL: ${targetUrl}`);
  }

  if (!(await isSafeUrl(parsedUrl))) {
    throw new Error("Target URL resolves to a restricted/private address.");
  }

  const response = await safeFetch(parsedUrl.href, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) LabtoBot/2.0",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    timeoutMs: 12000,
  });

  if (!response.ok) {
    throw new Error(
      `Failed to fetch URL: HTTP ${response.status} ${response.statusText}`,
    );
  }

  let html = await response.text();

  const isSpaBailout = isClientSideSpa(html);

  if (isSpaBailout) {
    const hydratedHtml = await fetchRenderedHtmlWithPuppeteer(parsedUrl.href);
    if (hydratedHtml && hydratedHtml.length > html.length) {
      html = hydratedHtml;
    }
  }

  return await indexPageContent(
    parsedUrl.href,
    html,
    merchantId,
    parsedUrl.origin,
  );
}

/**
 * Add a manual custom text/FAQ knowledge chunk
 */
export async function addManualKnowledgeChunk(
  merchantId: string,
  title: string,
  content: string,
  sourceUrl?: string,
) {
  const formattedContent = `# ${title}\nSource: ${sourceUrl || "Merchant Dashboard Note"}\n\n${content}`;

  const chunk = await (prisma as any).knowledgeChunk.create({
    data: {
      merchantId,
      url: sourceUrl || `custom-note-${Date.now()}`,
      content: formattedContent,
    },
  });

  try {
    const emb = await generateEmbedding(formattedContent);
    if (emb && emb.some((v) => v !== 0)) {
      await prisma.$executeRawUnsafe(
        `UPDATE "KnowledgeChunk" SET embedding = $1::vector WHERE id = $2`,
        `[${emb.join(",")}]`,
        chunk.id,
      );
    }
  } catch {}

  return chunk;
}

export interface ScrapeJobStatus {
  isScraping: boolean;
  domain: string;
  pagesCrawled: number;
  maxPages: number;
  status: "in_progress" | "completed" | "failed";
  startTime: number;
  lastUpdated: number;
}

const activeScrapeJobs = new Map<string, ScrapeJobStatus>();
const SCRAPE_JOB_EVICTION_TTL_MS = 10 * 60 * 1000;

function syncScrapeJobToRedis(merchantId: string, status: ScrapeJobStatus) {
  const redis = getRedisClient();
  if (!redis) return;
  const ttlSec = status.isScraping ? 1800 : 600;
  redis
    .set(`scrape:job:${merchantId}`, JSON.stringify(status), "EX", ttlSec)
    .catch(() => {});
}

function scheduleScrapeJobEviction(merchantId: string, finishedAt: number) {
  setTimeout(() => {
    const job = activeScrapeJobs.get(merchantId);
    if (job && !job.isScraping && job.lastUpdated <= finishedAt) {
      activeScrapeJobs.delete(merchantId);
    }
  }, SCRAPE_JOB_EVICTION_TTL_MS).unref();
}

export async function getScrapeStatusAsync(
  merchantId: string,
): Promise<ScrapeJobStatus> {
  const local = activeScrapeJobs.get(merchantId);
  if (local && local.isScraping) {
    return local;
  }
  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(`scrape:job:${merchantId}`);
      if (raw) {
        return JSON.parse(raw) as ScrapeJobStatus;
      }
    } catch {}
  }
  return getScrapeStatus(merchantId);
}

export function getScrapeStatus(merchantId: string): ScrapeJobStatus {
  const job = activeScrapeJobs.get(merchantId);
  if (
    job &&
    !job.isScraping &&
    Date.now() - job.lastUpdated > SCRAPE_JOB_EVICTION_TTL_MS
  ) {
    activeScrapeJobs.delete(merchantId);
  }
  return (
    activeScrapeJobs.get(merchantId) || {
      isScraping: false,
      domain: "",
      pagesCrawled: 0,
      maxPages: 100,
      status: "completed",
      startTime: 0,
      lastUpdated: Date.now(),
    }
  );
}

export function triggerBackgroundCrawl(
  domains: string | string[],
  merchantId: string,
): { success: boolean; message: string; isAlreadyRunning?: boolean } {
  const domainList = Array.isArray(domains) ? domains : [domains];
  const existingJob = activeScrapeJobs.get(merchantId);
  if (existingJob && existingJob.isScraping) {
    logger.info(
      `[BackgroundScraper] Scrape already in progress for merchant ${merchantId}`,
    );
    return {
      success: true,
      message: "Crawl already in progress in background",
      isAlreadyRunning: true,
    };
  }

  const primaryDomain = domainList[0] || "all";
  const jobStatus: ScrapeJobStatus = {
    isScraping: true,
    domain: primaryDomain,
    pagesCrawled: 0,
    maxPages: 100 * domainList.length,
    status: "in_progress",
    startTime: Date.now(),
    lastUpdated: Date.now(),
  };
  activeScrapeJobs.set(merchantId, jobStatus);
  syncScrapeJobToRedis(merchantId, jobStatus);

  logger.info(
    `[BackgroundScraper] Launching persistent background crawl for merchant ${merchantId} on domains: ${domainList.join(", ")}`,
  );

  (async () => {
    let totalPages = 0;
    for (const dom of domainList) {
      try {
        jobStatus.domain = dom;
        const result = await scrapeWebsite(dom, merchantId);
        totalPages += result.pagesCrawledCount || 0;
        jobStatus.pagesCrawled = totalPages;
        jobStatus.lastUpdated = Date.now();
        syncScrapeJobToRedis(merchantId, jobStatus);
      } catch (err) {
        logger.error(
          `[BackgroundScraper] Persistent background crawl failed for ${dom}:`,
          err,
        );
      }
    }
    const finishedAt = Date.now();
    const completedStatus: ScrapeJobStatus = {
      isScraping: false,
      domain: primaryDomain,
      pagesCrawled: totalPages,
      maxPages: jobStatus.maxPages,
      status: "completed",
      startTime: jobStatus.startTime,
      lastUpdated: finishedAt,
    };
    activeScrapeJobs.set(merchantId, completedStatus);
    syncScrapeJobToRedis(merchantId, completedStatus);
    scheduleScrapeJobEviction(merchantId, finishedAt);
    logger.info(
      `[BackgroundScraper] Persistent background crawl completed for merchant ${merchantId}`,
    );
  })().catch((err) => {
    const failedAt = Date.now();
    const failedStatus: ScrapeJobStatus = {
      isScraping: false,
      domain: primaryDomain,
      pagesCrawled: 0,
      maxPages: jobStatus.maxPages,
      status: "failed",
      startTime: jobStatus.startTime,
      lastUpdated: failedAt,
    };
    activeScrapeJobs.set(merchantId, failedStatus);
    syncScrapeJobToRedis(merchantId, failedStatus);
    scheduleScrapeJobEviction(merchantId, failedAt);
    logger.error(`[BackgroundScraper] Crawl job failed:`, err);
  });

  return { success: true, message: "Background crawl initiated successfully" };
}
