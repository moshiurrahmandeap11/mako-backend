import { prisma } from "../../../config/db";
import { normalizeDomain } from "../../../utils/domain";

export async function getProductDetailsTool(
  merchantId: string,
  productIdOrTitle: string,
  targetDomain?: string,
) {
  const query = (productIdOrTitle || "").trim();
  if (!query) return null;

  const cleanDomain = targetDomain
    ? normalizeDomain(targetDomain).replace(/^www\./, "")
    : "";

  const product = await prisma.product.findFirst({
    where: {
      merchantId,
      ...(cleanDomain
        ? { productUrl: { contains: cleanDomain, mode: "insensitive" } }
        : {}),
      OR: [
        { id: query },
        { externalId: query },
        { title: { contains: query, mode: "insensitive" } },
      ],
    },
  });

  if (!product) return null;

  return {
    id: product.id,
    externalId: product.externalId,
    title: product.title,
    description: product.description,
    price: Number(product.price),
    currency: product.currency || "USD",
    imageUrl: product.imageUrl,
    productUrl: product.productUrl,
    category: product.category,
    inStock: product.inStock,
    options: product.options || undefined,
    variants: product.variants || undefined,
  };
}
