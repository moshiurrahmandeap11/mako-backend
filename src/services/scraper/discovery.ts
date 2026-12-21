import * as cheerio from "cheerio";
import { logger } from "../../utils/logger";
import { isSafeUrl, safeFetch } from "./security";

const TRACKING_AND_NOISE_PARAMS = new Set([
  "fbclid",
  "gclid",
  "gclsrc",
  "dclid",
  "msclkid",
  "ttclid",
  "twclid",
  "li_fat_id",
  "mc_cid",
  "mc_eid",
  "yclid",
  "igshid",
  "_ga",
  "_gl",
  "si",
  "ref",
  "ref_src",
  "ref_url",
  "source",
  "sort",
  "sort_by",
  "orderby",
  "order_by",
  "order",
  "dir",
  "filter",
  "view",
  "limit",
  "per_page",
]);

/**
 * Normalize hostname by lowercasing and stripping leading `www.` so
 * example.com and www.example.com are treated as the same site host.
 */
export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

/**
 * Check whether two hostnames belong to the same site (ignoring leading `www.`).
 */
export function isSameSiteHost(hostA: string, hostB: string): boolean {
  return normalizeHostname(hostA) === normalizeHostname(hostB);
}

/**
 * Normalize a discovered URL by resolving relative paths, stripping fragments,
 * removing tracking/noise query parameters, and sorting remaining query params.
 */
export function normalizeUrl(
  rawUrl: string | URL,
  base?: string,
): string | null {
  try {
    const parsed =
      rawUrl instanceof URL
        ? new URL(rawUrl.href)
        : base
          ? new URL(rawUrl, base)
          : new URL(rawUrl);

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }

    parsed.hash = "";

    const keysToDelete: string[] = [];
    parsed.searchParams.forEach((_, key) => {
      const lower = key.toLowerCase();
      if (lower.startsWith("utm_") || TRACKING_AND_NOISE_PARAMS.has(lower)) {
        keysToDelete.push(key);
      }
    });
    for (const key of keysToDelete) {
      parsed.searchParams.delete(key);
    }
    parsed.searchParams.sort();

    if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    }

    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Fetch and extract sitemap declarations from robots.txt
 */
export async function fetchRobotsSitemaps(origin: string): Promise<string[]> {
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
export async function fetchSitemapUrls(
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
        const normalized = normalizeUrl(loc);
        if (normalized) {
          discoveredUrls.push(normalized);
        }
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
export async function discoverAllSitemapUrls(origin: string): Promise<string[]> {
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
