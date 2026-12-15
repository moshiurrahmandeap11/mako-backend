import { executeRawNeonQuery, prisma } from "../../../config/db";
import { generateEmbedding } from "../../../utils/embeddings";
import { logger } from "../../../utils/logger";

export async function searchProductsTool(
  merchantId: string,
  query: string,
  maxResults: number = 5,
  targetDomain?: string,
) {
  try {
    const cleanDomain = targetDomain
      ? targetDomain
          .replace(/^https?:\/\//, "")
          .split("/")[0]
          .split(":")[0]
      : "";
    const domainFilter = cleanDomain ? `%${cleanDomain}%` : "";

    // 1. Generate query embedding & run vector + keyword search in parallel (Hybrid RAG)
    const queryVector = await generateEmbedding(query);
    const isRealVector = queryVector && queryVector.some((v) => v !== 0);

    const words = query
      .toLowerCase()
      .replace(/[^a-zA-Z0-9\u0980-\u09FF\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3);

    const orConditions: any[] = [
      { title: { contains: query, mode: "insensitive" } },
      { description: { contains: query, mode: "insensitive" } },
      { category: { contains: query, mode: "insensitive" } },
    ];

    for (const w of words) {
      orConditions.push({ title: { contains: w, mode: "insensitive" } });
      orConditions.push({
        description: { contains: w, mode: "insensitive" },
      });
    }

    const whereConditions: any = {
      merchantId,
      inStock: true,
      OR: orConditions,
    };

    if (cleanDomain) {
      whereConditions.productUrl = {
        contains: cleanDomain,
        mode: "insensitive",
      };
    }

    const vectorSearchPromise = isRealVector
      ? executeRawNeonQuery(
          `SELECT id, "externalId", title, description, price, currency, "imageUrl", "productUrl", category, "inStock", "options", "variants",
                  (embedding <=> $1::vector) as distance
           FROM "Product"
           WHERE "merchantId" = $2 AND "inStock" = true
             AND embedding IS NOT NULL
             AND (embedding <=> $1::vector) <= 0.45
             AND ($4 = '' OR "productUrl" ILIKE $4)
           ORDER BY distance ASC
           LIMIT $3`,
          [`[${queryVector.join(",")}]`, merchantId, maxResults, domainFilter],
        ).catch((e) => {
          logger.warn("pgvector search fallback to ILIKE text query:", e);
          return [] as any[];
        })
      : Promise.resolve([] as any[]);

    const keywordSearchPromise = prisma.product
      .findMany({
        where: whereConditions,
        take: maxResults,
      })
      .catch((e) => {
        logger.warn("Keyword product search error:", e);
        return [] as any[];
      });

    const [vectorResults, keywordResults] = await Promise.all([
      vectorSearchPromise,
      keywordSearchPromise,
    ]);

    const seenIds = new Set<string>();
    const products: any[] = [];
    for (const item of [...(vectorResults || []), ...(keywordResults || [])]) {
      if (item?.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        products.push(item);
        if (products.length >= maxResults) break;
      }
    }

    return products.map((p) => ({
      id: p.id,
      externalId: p.externalId,
      title: p.title,
      description: p.description,
      price: Number(p.price),
      currency: p.currency || "USD",
      imageUrl: p.imageUrl,
      productUrl: p.productUrl,
      category: p.category,
      inStock: p.inStock,
      options: p.options || undefined,
      variants: p.variants || undefined,
    }));
  } catch (error) {
    logger.error("Error in searchProductsTool:", error);
    return [];
  }
}
