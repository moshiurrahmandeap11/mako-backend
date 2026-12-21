import { prisma } from "../../../config/db";
import { normalizeDomain } from "../../../utils/domain";

function buildDomainUrlFilter(targetDomain?: string) {
  if (!targetDomain) return null;
  const clean = normalizeDomain(targetDomain).replace(/^www\./, "");
  if (!clean) return null;
  return { contains: clean, mode: "insensitive" as const };
}

export interface FilterProductsInput {
  query?: string;
  minPrice?: number;
  maxPrice?: number;
  category?: string;
  inStockOnly?: boolean;
  sortBy?: "price_asc" | "price_desc" | "newest" | "title_asc";
  limit?: number;
}

export async function countProductsTool(
  merchantId: string,
  inStockOnly?: boolean,
  category?: string,
  targetDomain?: string,
) {
  const where: any = { merchantId };
  const domainFilter = buildDomainUrlFilter(targetDomain);
  if (domainFilter) {
    where.productUrl = domainFilter;
  }
  if (inStockOnly === true) {
    where.inStock = true;
  } else if (inStockOnly === false) {
    where.inStock = false;
  }
  if (category && category.trim()) {
    where.category = { contains: category.trim(), mode: "insensitive" };
  }

  const total = await prisma.product.count({ where });
  return {
    total,
    inStockOnly: inStockOnly ?? null,
    category: category?.trim() || null,
  };
}

export async function filterProductsTool(
  merchantId: string,
  filters: FilterProductsInput = {},
  targetDomain?: string,
) {
  const where: any = { merchantId };
  const domainFilter = buildDomainUrlFilter(targetDomain);
  if (domainFilter) {
    where.productUrl = domainFilter;
  }

  if (filters.inStockOnly === true) {
    where.inStock = true;
  } else if (filters.inStockOnly === false) {
    where.inStock = false;
  }

  if (filters.category && filters.category.trim()) {
    where.category = { contains: filters.category.trim(), mode: "insensitive" };
  }

  if (
    typeof filters.minPrice === "number" &&
    Number.isFinite(filters.minPrice)
  ) {
    where.price = { ...(where.price || {}), gte: filters.minPrice };
  }
  if (
    typeof filters.maxPrice === "number" &&
    Number.isFinite(filters.maxPrice)
  ) {
    where.price = { ...(where.price || {}), lte: filters.maxPrice };
  }

  if (filters.query && filters.query.trim()) {
    const q = filters.query.trim();
    where.OR = [
      { title: { contains: q, mode: "insensitive" } },
      { description: { contains: q, mode: "insensitive" } },
      { category: { contains: q, mode: "insensitive" } },
    ];
  }

  let orderBy: any = { updatedAt: "desc" };
  if (filters.sortBy === "price_asc") orderBy = { price: "asc" };
  else if (filters.sortBy === "price_desc") orderBy = { price: "desc" };
  else if (filters.sortBy === "title_asc") orderBy = { title: "asc" };
  else if (filters.sortBy === "newest") orderBy = { createdAt: "desc" };

  const take =
    typeof filters.limit === "number" && Number.isFinite(filters.limit)
      ? Math.min(Math.max(Math.floor(filters.limit), 1), 20)
      : 8;

  const products = await prisma.product.findMany({
    where,
    orderBy,
    take,
  });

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
}
