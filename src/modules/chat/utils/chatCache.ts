/**
 * High-Speed In-Memory Cache for frequent queries & FAQs (1-hour TTL)
 */

interface CachedResponse {
  merchantId: string;
  reply: string;
  thoughts: string[];
  products: any[];
  timestamp: number;
}

const queryResponseCache = new Map<string, CachedResponse>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_CACHE_ENTRIES = 500;

export function getCachedResponse(
  merchantId: string,
  userMessage: string,
): CachedResponse | null {
  const normalizedQuery = (userMessage || "")
    .trim()
    .toLowerCase()
    .replace(/[?!.,]/g, "");
  if (!normalizedQuery) return null;

  const cacheKey = `${merchantId}:${normalizedQuery}`;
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
): void {
  const normalizedQuery = (userMessage || "")
    .trim()
    .toLowerCase()
    .replace(/[?!.,]/g, "");
  if (!normalizedQuery || !reply || reply.length >= 500) return;

  const cacheKey = `${merchantId}:${normalizedQuery}`;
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

  queryResponseCache.set(cacheKey, {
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
  });
}

export function invalidateMerchantCache(merchantId: string): void {
  if (!merchantId) return;
  const prefix = `${merchantId}:`;
  for (const [key, entry] of queryResponseCache.entries()) {
    if (entry.merchantId === merchantId || key.startsWith(prefix)) {
      queryResponseCache.delete(key);
    }
  }
}
