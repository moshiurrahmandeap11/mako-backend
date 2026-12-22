import * as cheerio from "cheerio";
import { prisma } from "../../config/db";
import { getRedisClient } from "../../config/redis";
import { invalidateMerchantCache } from "../../modules/chat/utils/chatCache";
import { generateEmbedding } from "../../utils/embeddings";
import { logger } from "../../utils/logger";
import {
  fetchRenderedHtmlWithPuppeteer,
  isClientSideSpa,
  launchScraperBrowser,
} from "./browser";
import {
  discoverAllSitemapUrls,
  isSameSiteHost,
  normalizeUrl,
} from "./discovery";
import { indexPageContent, ScrapedProduct } from "./extractors";
import { isSafeUrl, safeFetch } from "./security";

export interface ScrapeResult {
  url: string;
  pageTitle: string;
  productsFound: ScrapedProduct[];
  markdownContent: string;
  indexedCount: number;
  pagesCrawledCount: number;
  knowledgeChunksCount: number;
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

export interface ScrapeOptions {
  maxPages?: number;
}

const DEFAULT_SCRAPER_MAX_PAGES = 250;
const SOFT_BLOCK_STATUS_CODES = new Set([403, 429, 503]);

function getDefaultMaxPages(): number {
  const raw = process.env.SCRAPER_MAX_PAGES;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_SCRAPER_MAX_PAGES;
}

function resolveMaxPages(options?: number | ScrapeOptions): number {
  const override = typeof options === "number" ? options : options?.maxPages;
  if (
    typeof override === "number" &&
    Number.isFinite(override) &&
    override > 0
  ) {
    return Math.floor(override);
  }
  return getDefaultMaxPages();
}

function isSoftBlockStatus(status: number): boolean {
  return SOFT_BLOCK_STATUS_CODES.has(status);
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
      maxPages: getDefaultMaxPages(),
      status: "completed",
      startTime: 0,
      lastUpdated: Date.now(),
    }
  );
}

/**
 * Main Full Hybrid Web Crawler
 */
export async function scrapeWebsite(
  targetUrl: string,
  merchantId: string,
  options?: number | ScrapeOptions,
): Promise<ScrapeResult> {
  logger.info(
    `Scraper: Starting 4-tier hybrid web crawl for merchant ${merchantId} on ${targetUrl}`,
  );

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(
      targetUrl.startsWith("http") ? targetUrl : `https://${targetUrl}`,
    );
  } catch {
    throw new Error(`Invalid target URL: ${targetUrl}`);
  }

  if (!(await isSafeUrl(parsedUrl))) {
    throw new Error(
      `Target URL '${targetUrl}' is invalid or resolves to a restricted/private network address.`,
    );
  }

  const startUrl = normalizeUrl(parsedUrl) ?? parsedUrl.href;
  const visitedUrls = new Set<string>();
  const queue: string[] = [startUrl];
  const queuedUrls = new Set<string>([startUrl]);
  const maxPages = resolveMaxPages(options);

  try {
    const sitemapUrls = await discoverAllSitemapUrls(parsedUrl.origin);
    for (const url of sitemapUrls) {
      const normalized = normalizeUrl(url);
      if (!normalized) continue;
      try {
        const u = new URL(normalized);
        if (
          isSameSiteHost(u.hostname, parsedUrl.hostname) &&
          !visitedUrls.has(normalized) &&
          !queuedUrls.has(normalized)
        ) {
          queue.push(normalized);
          queuedUrls.add(normalized);
        }
      } catch {}
    }
    logger.info(
      `Scraper: Sitemap/robots discovery found ${sitemapUrls.length} potential URLs`,
    );
  } catch {
    logger.debug("Sitemap discovery skipped or unavailable");
  }

  const allProductsFound: ScrapedProduct[] = [];
  let totalKnowledgeChunks = 0;
  let mainPageTitle = parsedUrl.hostname;
  let mainMarkdown = "";

  let sharedBrowser: any = null;

  const ensureSharedBrowser = async () => {
    if (!sharedBrowser) {
      logger.info(
        `[Puppeteer] Launching shared headless browser for ${parsedUrl.origin}`,
      );
      sharedBrowser = await launchScraperBrowser();
    }
    return sharedBrowser;
  };

  try {
    while (queue.length > 0 && visitedUrls.size < maxPages) {
      const currentUrlStr = queue.shift()!;
      queuedUrls.delete(currentUrlStr);
      if (visitedUrls.has(currentUrlStr)) continue;
      visitedUrls.add(currentUrlStr);

      try {
        const currentUrlObj = new URL(currentUrlStr);
        if (!(await isSafeUrl(currentUrlObj))) continue;

        if (visitedUrls.size > 1) {
          await new Promise((resolve) => setTimeout(resolve, 350));
        }

        logger.info(`Scraping page: ${currentUrlStr}`);
        const response = await safeFetch(currentUrlStr, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 LabtoBot/2.0",
            Accept:
              "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          },
          timeoutMs: 10000,
        });

        let html = "";
        if (!response.ok) {
          if (isSoftBlockStatus(response.status)) {
            logger.info(
              `[Scraper] HTTP ${response.status} on ${currentUrlStr}. Falling back to Puppeteer...`,
            );
            const browser = await ensureSharedBrowser();
            html = await fetchRenderedHtmlWithPuppeteer(
              currentUrlStr,
              browser,
            );
            if (!html) {
              logger.warn(
                `[Scraper] Puppeteer fallback returned empty HTML for ${currentUrlStr} (HTTP ${response.status})`,
              );
              continue;
            }
          } else {
            continue;
          }
        } else {
          html = await response.text();
          const isSpaBailout = isClientSideSpa(html);

          if (isSpaBailout) {
            logger.info(
              `[Scraper] SPA / Client-Side Rendering detected on ${currentUrlStr}. Running Headless Hydration...`,
            );
            const browser = await ensureSharedBrowser();
            const hydratedHtml = await fetchRenderedHtmlWithPuppeteer(
              currentUrlStr,
              browser,
            );
            if (hydratedHtml && hydratedHtml.length > html.length) {
              html = hydratedHtml;
            }
          }
        }

        const { products, chunksCount, pageTitle, pageMarkdown } =
          await indexPageContent(
            currentUrlStr,
            html,
            merchantId,
            parsedUrl.origin,
          );

        if (currentUrlStr === startUrl) {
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
            const normalized = normalizeUrl(href, currentUrlStr);
            if (!normalized) return;
            try {
              const nextUrl = new URL(normalized);
              if (
                isSameSiteHost(nextUrl.hostname, parsedUrl.hostname) &&
                !visitedUrls.has(normalized) &&
                !queuedUrls.has(normalized)
              ) {
                if (
                  !nextUrl.pathname.match(
                    /\.(png|jpg|jpeg|gif|svg|pdf|zip|css|js|woff|woff2)$/i,
                  )
                ) {
                  queue.push(normalized);
                  queuedUrls.add(normalized);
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

  let html = "";
  if (!response.ok) {
    if (isSoftBlockStatus(response.status)) {
      logger.info(
        `[Scraper] HTTP ${response.status} on ${parsedUrl.href}. Falling back to Puppeteer...`,
      );
      html = await fetchRenderedHtmlWithPuppeteer(parsedUrl.href);
    }
    if (!html) {
      throw new Error(
        `Failed to fetch URL: HTTP ${response.status} ${response.statusText}`,
      );
    }
  } else {
    html = await response.text();
    const isSpaBailout = isClientSideSpa(html);

    if (isSpaBailout) {
      const hydratedHtml = await fetchRenderedHtmlWithPuppeteer(parsedUrl.href);
      if (hydratedHtml && hydratedHtml.length > html.length) {
        html = hydratedHtml;
      }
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

export function triggerBackgroundCrawl(
  domains: string | string[],
  merchantId: string,
  options?: number | ScrapeOptions,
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

  const perDomainMaxPages = resolveMaxPages(options);
  const primaryDomain = domainList[0] || "all";
  const jobStatus: ScrapeJobStatus = {
    isScraping: true,
    domain: primaryDomain,
    pagesCrawled: 0,
    maxPages: perDomainMaxPages * domainList.length,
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
        const result = await scrapeWebsite(dom, merchantId, perDomainMaxPages);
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
