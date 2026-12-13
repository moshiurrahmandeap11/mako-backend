import { prisma } from "../../../config/db";

export async function getProductDetailsTool(
  merchantId: string,
  productIdOrTitle: string,
) {
  const query = (productIdOrTitle || "").trim();
  if (!query) return null;

  const product = await prisma.product.findFirst({
    where: {
      merchantId,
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
