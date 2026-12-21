import { getRedisClient } from "../../../config/redis";
import { normalizeDomain } from "../../../utils/domain";

/**
 * High-Speed Redis + In-Memory Cache for frequent queries & FAQs (1-hour TTL)
 */

function normalizeCacheDomain(targetDomain?: string): string {
  if (!targetDomain) return "default";
  const clean = normalizeDomain(targetDomain).replace(/^www\./, "");
  return clean || "default";
}

interface CachedResponse {
  merchantId: string;
  reply: string;
  thoughts: string[];
  products: any[];
  timestamp: number;
}

const queryResponseCache = new Map<string, CachedResponse>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const CACHE_TTL_SECONDS = 3600;
const MAX_CACHE_ENTRIES = 500;

export async function getCachedResponse(
  merchantId: string,
  userMessage: string,
  targetDomain?: string,
): Promise<CachedResponse | null> {
  const normalizedQuery = (userMessage || "")
    .trim()
    .toLowerCase()
    .replace(/[?!.,]/g, "");
  if (!normalizedQuery) return null;

  const domainKey = normalizeCacheDomain(targetDomain);
  const cacheKey = `${merchantId}:${domainKey}:${normalizedQuery}`;

  const redis = getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(`chat:v3:cache:${cacheKey}`);
      if (raw) {
        return JSON.parse(raw) as CachedResponse;
      }
    } catch {}
  }

  const cached = queryResponseCache.get(cacheKey);

  if (!cached) return null;

  if (Date.now() - cached.timestamp >= CACHE_TTL_MS) {
    queryResponseCache.delete(cacheKey);
    return null;
  }

  return cached;
}

export function setCachedResponse(
  merchantId: string,
  userMessage: string,
  reply: string,
  thoughts: string[],
  products: any[],
  targetDomain?: string,
): void {
  const normalizedQuery = (userMessage || "")
    .trim()
    .toLowerCase()
    .replace(/[?!.,]/g, "");
  if (!normalizedQuery || !reply || reply.length >= 500) return;

  const domainKey = normalizeCacheDomain(targetDomain);
  const cacheKey = `${merchantId}:${domainKey}:${normalizedQuery}`;
  const now = Date.now();

  if (queryResponseCache.has(cacheKey)) {
    queryResponseCache.delete(cacheKey);
  } else if (queryResponseCache.size >= MAX_CACHE_ENTRIES) {
    for (const [key, entry] of queryResponseCache.entries()) {
      if (now - entry.timestamp >= CACHE_TTL_MS) {
        queryResponseCache.delete(key);
      }
    }
    if (queryResponseCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = queryResponseCache.keys().next().value;
      if (oldestKey !== undefined) {
        queryResponseCache.delete(oldestKey);
      }
    }
  }

  const entry: CachedResponse = {
    merchantId,
    reply,
    thoughts: thoughts.slice(0, 2),
    products: products.map((p) => ({
      id: p.id,
      externalId: p.externalId,
      title: p.title,
      price: p.price,
      currency: p.currency || "USD",
      imageUrl: p.imageUrl,
      productUrl: p.productUrl,
      inStock: p.inStock,
      options: p.options,
      variants: p.variants,
    })),
    timestamp: now,
  };

  queryResponseCache.set(cacheKey, entry);

  const redis = getRedisClient();
  if (redis) {
    const fullKey = `chat:v3:cache:${cacheKey}`;
    const merchantSetKey = `chat:v3:cache:keys:${merchantId}`;
    redis
      .multi()
      .set(fullKey, JSON.stringify(entry), "EX", CACHE_TTL_SECONDS)
      .sadd(merchantSetKey, fullKey)
      .expire(merchantSetKey, CACHE_TTL_SECONDS)
      .exec()
      .catch(() => {});
  }
}

export function invalidateMerchantCache(merchantId: string): void {
  if (!merchantId) return;
  const prefix = `${merchantId}:`;
  for (const [key, entry] of queryResponseCache.entries()) {
    if (entry.merchantId === merchantId || key.startsWith(prefix)) {
      queryResponseCache.delete(key);
    }
  }

  const redis = getRedisClient();
  if (redis) {
    const merchantSetKey = `chat:v3:cache:keys:${merchantId}`;
    redis
      .smembers(merchantSetKey)
      .then((keys) => {
        if (keys.length > 0) {
          return redis.del(...keys, merchantSetKey);
        }
        return redis.del(merchantSetKey);
      })
      .catch(() => {});
  }
}
