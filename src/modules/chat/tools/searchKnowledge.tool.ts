import { prisma } from "../../../config/db";
import { generateEmbedding } from "../../../utils/embeddings";
import { logger } from "../../../utils/logger";

const EXCLUDED_KNOWLEDGE_URL_PATTERNS = [
  "#site-master-index",
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/verify-email",
  "/dashboard",
  "/admin",
  "/api-keys",
  "/billing",
  "/conversations",
  "/knowledge-base",
  "/products",
  "/profile",
  "/widget-settings",
];

function isPublicKnowledgeUrl(url: string): boolean {
  const lower = (url || "").toLowerCase();
  if (!lower) return false;
  return !EXCLUDED_KNOWLEDGE_URL_PATTERNS.some((pattern) => {
    if (pattern.startsWith("#")) return lower.includes(pattern);
    try {
      const parsed = new URL(lower);
      return (
        parsed.pathname === pattern || parsed.pathname.startsWith(`${pattern}/`)
      );
    } catch {
      return lower.includes(pattern);
    }
  });
}

export async function searchKnowledgeTool(
  merchantId: string,
  query: string,
  maxResults: number = 8,
  targetDomain?: string,
) {
  try {
    let chunks: any[] = [];
    const domainFilter = targetDomain
      ? `%${targetDomain.replace(/^https?:\/\//, "").split("/")[0]}%`
      : "";

    // 1. Hybrid Search: Run Vector Similarity Search + Keyword Search in parallel
    const queryVector = await generateEmbedding(query);
    const isRealVector = queryVector && queryVector.some((v) => v !== 0);

    const vectorPromise: Promise<any[]> = isRealVector
      ? (async () => {
          try {
            const vectorStr = `[${queryVector.join(",")}]`;
            const rawResults: any[] = await prisma.$queryRawUnsafe(
              `WITH RankedChunks AS (
                 SELECT id, url, content, 
                        (embedding <=> $1::vector) as distance,
                        ROW_NUMBER() OVER (PARTITION BY url ORDER BY (embedding <=> $1::vector) ASC) as rank_per_url
                 FROM "KnowledgeChunk"
                 WHERE "merchantId" = $2 
                   AND ($4 = '' OR url ILIKE $4 OR url ILIKE '%global%' OR url LIKE 'global://%' OR url LIKE 'doc:%' OR url LIKE 'custom-note%')
                   AND embedding IS NOT NULL
               )
               SELECT id, url, content, distance
               FROM RankedChunks
               WHERE rank_per_url <= 3
               ORDER BY distance ASC
               LIMIT $3`,
              vectorStr,
              merchantId,
              maxResults,
              domainFilter,
            );
            return rawResults || [];
          } catch (e) {
            logger.error("Vector search error in searchKnowledgeTool:", e);
            return [];
          }
        })()
      : Promise.resolve([]);

    const keywordPromise: Promise<any[]> = (async () => {
      try {
        const words = query
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, "")
          .split(/\s+/)
          .filter((w) => w.length >= 3);

        if (words.length === 0) return [];

        const whereConditions: any = { merchantId };
        if (domainFilter) {
          const cleanDomain = domainFilter.replace(/%/g, "");
          whereConditions.OR = [
            { url: { contains: cleanDomain, mode: "insensitive" } },
            { url: { contains: "global", mode: "insensitive" } },
            { url: { startsWith: "global://" } },
            { url: { startsWith: "doc:" } },
            { url: { startsWith: "custom-note" } },
          ];
        }

        const wordConditions = words.map((w) => ({
          content: { contains: w, mode: "insensitive" as const },
        }));
        if (whereConditions.OR) {
          whereConditions.AND = [{ OR: wordConditions }];
        } else {
          whereConditions.OR = wordConditions;
        }

        const textResults = await prisma.knowledgeChunk.findMany({
          where: whereConditions,
          take: maxResults * 2,
          orderBy: { createdAt: "desc" },
        });

        if (!textResults || textResults.length === 0) return [];

        const seenUrls = new Set<string>();
        const diverseResults: any[] = [];

        for (const item of textResults) {
          if (!seenUrls.has(item.url)) {
            seenUrls.add(item.url);
            diverseResults.push(item);
            if (diverseResults.length >= maxResults) break;
          }
        }
        for (const item of textResults) {
          if (diverseResults.length >= maxResults) break;
          if (!diverseResults.includes(item)) {
            diverseResults.push(item);
          }
        }
        return diverseResults;
      } catch (err) {
        logger.error("Keyword search error in searchKnowledgeTool:", err);
        return [];
      }
    })();

    const [vectorChunks, keywordChunks] = await Promise.all([
      vectorPromise,
      keywordPromise,
    ]);

    const seenKeys = new Set<string>();
    for (const chunk of [...vectorChunks, ...keywordChunks]) {
      if (!isPublicKnowledgeUrl(chunk.url)) continue;
      const dedupKey = chunk.id || `${chunk.url}:${(chunk.content || "").slice(0, 120)}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        chunks.push(chunk);
        if (chunks.length >= maxResults) break;
      }
    }

    // 3. Fallback: Fetch distinct merchant knowledge chunks across pages
    if (chunks.length === 0) {
      try {
        const whereConditions: any = { merchantId };
        if (domainFilter) {
          const cleanDomain = domainFilter.replace(/%/g, "");
          whereConditions.OR = [
            { url: { contains: cleanDomain, mode: "insensitive" } },
            { url: { contains: "global", mode: "insensitive" } },
            { url: { startsWith: "global://" } },
            { url: { startsWith: "doc:" } },
            { url: { startsWith: "custom-note" } },
          ];
        }

        const fallbackChunks = await prisma.knowledgeChunk.findMany({
          where: whereConditions,
          take: maxResults * 2,
          orderBy: { createdAt: "desc" },
        });

        if (fallbackChunks && fallbackChunks.length > 0) {
          const seenUrls = new Set<string>();
          const diverseFallback: any[] = [];
          for (const c of fallbackChunks) {
            if (!isPublicKnowledgeUrl(c.url)) continue;
            if (!seenUrls.has(c.url)) {
              seenUrls.add(c.url);
              diverseFallback.push(c);
              if (diverseFallback.length >= maxResults) break;
            }
          }
          chunks =
            diverseFallback.length > 0
              ? diverseFallback
              : fallbackChunks.filter((c) => isPublicKnowledgeUrl(c.url)).slice(0, maxResults);
        }
      } catch (err) {
        logger.error("Failed fallback knowledgeChunk query:", err);
      }
    }

    return chunks.map((c) => ({
      url: c.url,
      content: c.content,
    }));
  } catch (error) {
    logger.error("Error in searchKnowledgeTool:", error);
    return [];
  }
}
