import { Response } from "express";
import { prisma } from "../../config/db";
import { DashboardAuthRequest } from "../../middleware/authenticateDashboard";
import { keyRotator } from "../../utils/keyRotator";
import { logger } from "../../utils/logger";

export async function getAdminTokenUsage(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const [totalTokensAgg, topConsumers, totalMessages] = await Promise.all([
      prisma.message.aggregate({ _sum: { tokensUsed: true } }),
      prisma.$queryRaw<
        Array<{
          id: string;
          name: string;
          email: string;
          planTier: string;
          messageCount: number;
          tokensUsed: number;
        }>
      >`
        SELECT
          u.id,
          u.name,
          u.email,
          u."planTier"::text AS "planTier",
          COUNT(m.id)::int AS "messageCount",
          COALESCE(NULLIF(SUM(m."tokensUsed"), 0), COUNT(m.id) * 180)::int AS "tokensUsed"
        FROM "Merchant" u
        LEFT JOIN "Conversation" c ON c."merchantId" = u.id
        LEFT JOIN "Message" m ON m."conversationId" = c.id
        GROUP BY u.id, u.name, u.email, u."planTier"
        ORDER BY "tokensUsed" DESC
        LIMIT 10
      `,
      prisma.message.count(),
    ]);

    const totalTokens =
      totalTokensAgg._sum && totalTokensAgg._sum.tokensUsed
        ? totalTokensAgg._sum.tokensUsed
        : totalMessages * 180;

    res.json({
      totalTokens,
      totalMessages,
      topConsumers,
      estimatedCostUsd: Number(((totalTokens / 1_000_000) * 0.15).toFixed(4)),
    });
  } catch (error) {
    logger.error("Admin Token Usage Error:", error);
    res.status(500).json({ error: "Failed to fetch token usage metrics." });
  }
}

export async function getAdminKeyPoolsHealth(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const health = keyRotator.getPoolHealth();
    res.json({
      ...health,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error("Admin Key Pools Health Error:", error);
    res.status(500).json({ error: "Failed to fetch key pools status." });
  }
}
