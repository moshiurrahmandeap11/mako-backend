import { Response } from "express";
import { executeRawNeonQuery, prisma } from "../../config/db";
import { DashboardAuthRequest } from "../../middleware/authenticateDashboard";
import { normalizeDomain } from "../../utils/domain";
import { generateEmbedding } from "../../utils/embeddings";
import { logger } from "../../utils/logger";
import { invalidateMerchantCache } from "../chat/utils/chatCache";

function isValidHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function buildProductDomainFilter(domain: string) {
  const clean = normalizeDomain(domain).replace(/^www\./, "");
  if (!clean) return [];
  const hosts = [clean, `www.${clean}`];
  const conditions: any[] = [];
  for (const h of hosts) {
    conditions.push(
      { productUrl: { equals: `https://${h}`, mode: "insensitive" } },
      { productUrl: { startsWith: `https://${h}/`, mode: "insensitive" } },
      { productUrl: { startsWith: `https://${h}:`, mode: "insensitive" } },
      { productUrl: { equals: `http://${h}`, mode: "insensitive" } },
      { productUrl: { startsWith: `http://${h}/`, mode: "insensitive" } },
      { productUrl: { startsWith: `http://${h}:`, mode: "insensitive" } },
    );
  }
  return conditions;
}

export async function createProduct(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const {
      externalId,
      title,
      description,
      price,
      currency,
      imageUrl,
      productUrl,
      category,
      inStock,
    } = req.body;

    if (!externalId || !title || price === undefined || !productUrl) {
      res
        .status(400)
        .json({
          error: "externalId, title, price, and productUrl are required.",
        });
      return;
    }

    const numericPrice = Number(price);
    if (!Number.isFinite(numericPrice) || numericPrice < 0) {
      res.status(400).json({ error: "price must be a finite non-negative number." });
      return;
    }

    if (!isValidHttpUrl(productUrl)) {
      res.status(400).json({ error: "productUrl must be a valid http:// or https:// URL." });
      return;
    }

    if (imageUrl !== undefined && imageUrl !== null && imageUrl !== "" && !isValidHttpUrl(imageUrl)) {
      res.status(400).json({ error: "imageUrl must be a valid http:// or https:// URL." });
      return;
    }

    // Generate vector embedding
    const textToEmbed = `${title} ${description || ""} ${category || ""}`;
    const vector = await generateEmbedding(textToEmbed);

    const product = await prisma.product.create({
      data: {
        merchantId,
        externalId: String(externalId),
        title,
        description,
        price: numericPrice,
        currency: currency || "USD",
        imageUrl: imageUrl ? String(imageUrl).trim() : imageUrl,
        productUrl: String(productUrl).trim(),
        category,
        inStock: inStock !== undefined ? Boolean(inStock) : true,
      },
    });

    // Update embedding in pgvector column via raw SQL
    const vectorStr = `[${vector.join(",")}]`;
    await executeRawNeonQuery(
      `UPDATE "Product" SET embedding = $1::vector WHERE id = $2`,
      [vectorStr, product.id],
    );

    invalidateMerchantCache(merchantId);

    res.status(201).json({ message: "Product created successfully", product });
  } catch (error) {
    logger.error("Create Product Error:", error);
    res.status(500).json({ error: "Failed to create product." });
  }
}

export async function listProducts(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const rawPage = parseInt((req.query.page as string) || "1", 10);
    const rawLimit = parseInt((req.query.limit as string) || "20", 10);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 100)
      : 20;
    const search = ((req.query.search as string) || "").trim();
    const domain = ((req.query.domain as string) || "").trim();

    const skip = (page - 1) * limit;

    const where: any = { merchantId };
    if (search) {
      where.OR = [
        { title: { contains: search, mode: "insensitive" } },
        { description: { contains: search, mode: "insensitive" } },
        { category: { contains: search, mode: "insensitive" } },
      ];
    }
    if (domain && domain !== "all") {
      const domainOr = buildProductDomainFilter(domain);
      if (domainOr.length > 0) {
        where.AND = [...(where.AND || []), { OR: domainOr }];
      }
    }

    const [products, total, allProductUrls, merchantUser] = await Promise.all([
      prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy: { updatedAt: "desc" },
      }),
      prisma.product.count({ where }),
      prisma.product.findMany({
        where: { merchantId },
        select: { productUrl: true },
      }),
      prisma.user.findUnique({
        where: { id: merchantId },
        select: { allowedDomains: true },
      }),
    ]);

    const rawProductDomains = allProductUrls
      .map((p) => {
        try {
          return new URL(p.productUrl).hostname;
        } catch {
          return "";
        }
      })
      .filter(Boolean);

    const availableDomains = Array.from(
      new Set([...(merchantUser?.allowedDomains || []), ...rawProductDomains]),
    ).filter(
      (d) => Boolean(d) && d !== "*" && d !== "localhost" && d !== "127.0.0.1",
    );

    res.json({
      products,
      domains: availableDomains,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error("List Products Error:", error);
    res.status(500).json({ error: "Failed to fetch products." });
  }
}

export async function updateProduct(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const productId = req.params.id as string;
    const {
      title,
      description,
      price,
      currency,
      imageUrl,
      productUrl,
      category,
      inStock,
    } = req.body;

    let parsedUpdatePrice: number | undefined;
    if (price !== undefined) {
      parsedUpdatePrice = Number(price);
      if (!Number.isFinite(parsedUpdatePrice) || parsedUpdatePrice < 0) {
        res.status(400).json({ error: "price must be a finite non-negative number." });
        return;
      }
    }

    if (productUrl !== undefined && !isValidHttpUrl(productUrl)) {
      res.status(400).json({ error: "productUrl must be a valid http:// or https:// URL." });
      return;
    }

    if (imageUrl !== undefined && imageUrl !== null && imageUrl !== "" && !isValidHttpUrl(imageUrl)) {
      res.status(400).json({ error: "imageUrl must be a valid http:// or https:// URL." });
      return;
    }

    const existingProduct = await prisma.product.findFirst({
      where: { id: productId, merchantId },
    });

    if (!existingProduct) {
      res.status(404).json({ error: "Product not found." });
      return;
    }

    const updatedProduct = await prisma.product.update({
      where: { id: productId },
      data: {
        ...(title !== undefined && { title }),
        ...(description !== undefined && { description }),
        ...(parsedUpdatePrice !== undefined && { price: parsedUpdatePrice }),
        ...(currency !== undefined && { currency }),
        ...(imageUrl !== undefined && { imageUrl: imageUrl ? String(imageUrl).trim() : imageUrl }),
        ...(productUrl !== undefined && { productUrl: String(productUrl).trim() }),
        ...(category !== undefined && { category }),
        ...(inStock !== undefined && { inStock }),
      },
    });

    // Re-generate vector embedding if content changed
    if (
      title !== undefined ||
      description !== undefined ||
      category !== undefined
    ) {
      const textToEmbed = `${updatedProduct.title} ${updatedProduct.description || ""} ${updatedProduct.category || ""}`;
      const vector = await generateEmbedding(textToEmbed);
      const vectorStr = `[${vector.join(",")}]`;
      await executeRawNeonQuery(
        `UPDATE "Product" SET embedding = $1::vector WHERE id = $2`,
        [vectorStr, updatedProduct.id],
      );
    }

    invalidateMerchantCache(merchantId);

    res.json({
      message: "Product updated successfully",
      product: updatedProduct,
    });
  } catch (error) {
    logger.error("Update Product Error:", error);
    res.status(500).json({ error: "Failed to update product." });
  }
}

export async function deleteProduct(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const productId = req.params.id as string;

    const existingProduct = await prisma.product.findFirst({
      where: { id: productId, merchantId },
    });

    if (!existingProduct) {
      res.status(404).json({ error: "Product not found." });
      return;
    }

    await prisma.product.delete({ where: { id: productId } });

    invalidateMerchantCache(merchantId);

    res.json({ message: "Product deleted successfully." });
  } catch (error) {
    logger.error("Delete Product Error:", error);
    res.status(500).json({ error: "Failed to delete product." });
  }
}

export async function deleteBulkProducts(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { ids } = req.body;

    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: "Product IDs array is required." });
      return;
    }

    const deleteResult = await prisma.product.deleteMany({
      where: {
        id: { in: ids },
        merchantId,
      },
    });

    invalidateMerchantCache(merchantId);

    res.json({
      message: `Successfully deleted ${deleteResult.count} products.`,
      count: deleteResult.count,
    });
  } catch (error) {
    logger.error("Bulk Delete Products Error:", error);
    res.status(500).json({ error: "Failed to delete products." });
  }
}

export async function clearAllProducts(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const domain = req.query.domain as string | undefined;

    const whereClause: any = { merchantId };
    if (domain && domain !== "all") {
      const domainOr = buildProductDomainFilter(domain);
      if (domainOr.length > 0) {
        whereClause.OR = domainOr;
      }
    }

    const deleteResult = await prisma.product.deleteMany({
      where: whereClause,
    });

    invalidateMerchantCache(merchantId);

    res.json({
      message: `Successfully cleared ${deleteResult.count} products.`,
      count: deleteResult.count,
    });
  } catch (error) {
    logger.error("Clear All Products Error:", error);
    res.status(500).json({ error: "Failed to clear products." });
  }
}

export async function importProducts(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { products } = req.body;

    if (!Array.isArray(products) || products.length === 0) {
      res
        .status(400)
        .json({ error: "Body must contain a non-empty products array." });
      return;
    }

    let createdCount = 0;
    let updatedCount = 0;

    for (const [idx, item] of products.entries()) {
      if (!item.title || item.price === undefined) {
        continue;
      }

      const externalId = String(
        item.externalId || item.sku || `item_${Date.now()}_${idx}`,
      );
      const productUrl = String(
        item.productUrl || item.url || `/products#${externalId}`,
      );
      const textToEmbed = `${item.title} ${item.description || ""} ${item.category || ""}`;
      const vector = await generateEmbedding(textToEmbed);
      const vectorStr = `[${vector.join(",")}]`;

      const existing = await prisma.product.findUnique({
        where: { merchantId_externalId: { merchantId, externalId } },
      });

      if (existing) {
        const updated = await prisma.product.update({
          where: { id: existing.id },
          data: {
            title: item.title,
            description: item.description,
            price: item.price,
            currency: item.currency || "USD",
            imageUrl: item.imageUrl,
            productUrl,
            category: item.category,
            inStock: item.inStock !== undefined ? Boolean(item.inStock) : true,
          },
        });

        await executeRawNeonQuery(
          `UPDATE "Product" SET embedding = $1::vector WHERE id = $2`,
          [vectorStr, updated.id],
        );
        updatedCount++;
      } else {
        const created = await prisma.product.create({
          data: {
            merchantId,
            externalId,
            title: item.title,
            description: item.description,
            price: item.price,
            currency: item.currency || "USD",
            imageUrl: item.imageUrl,
            productUrl,
            category: item.category,
            inStock: item.inStock !== undefined ? Boolean(item.inStock) : true,
          },
        });

        await executeRawNeonQuery(
          `UPDATE "Product" SET embedding = $1::vector WHERE id = $2`,
          [vectorStr, created.id],
        );
        createdCount++;
      }
    }

    invalidateMerchantCache(merchantId);

    res.json({
      message: "Import complete",
      createdCount,
      updatedCount,
      totalProcessed: createdCount + updatedCount,
    });
  } catch (error) {
    logger.error("Import Products Error:", error);
    res.status(500).json({ error: "Failed to import catalog." });
  }
}
