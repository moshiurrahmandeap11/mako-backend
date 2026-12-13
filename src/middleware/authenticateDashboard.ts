import { fromNodeHeaders } from "better-auth/node";
import { NextFunction, Request, Response } from "express";
import { auth } from "../config/auth";
import { prisma } from "../config/db";
import { getRedisClient } from "../config/redis";
import { logger } from "../utils/logger";

export interface DashboardAuthRequest extends Request {
  merchant?: {
    id: string;
    email: string;
    name: string;
    planTier: string;
    role: string;
  };
}

const userMetaCache = new Map<
  string,
  { tier: string; role: string; expires: number }
>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export function clearPlanTierCache(userId?: string) {
  const redis = getRedisClient();
  if (userId) {
    userMetaCache.delete(userId);
    if (redis) {
      redis.del(`auth:meta:${userId}`).catch(() => {});
    }
  } else {
    userMetaCache.clear();
  }
}

export async function authenticateDashboard(
  req: DashboardAuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });

    if (!session) {
      res.status(401).json({ error: "Unauthorized. No active session found." });
      return;
    }

    const userId = session.user.id;
    let planTier = "FREE";
    let role = "MERCHANT";
    const now = Date.now();
    const cached = userMetaCache.get(userId);

    if (cached && cached.expires > now) {
      planTier = cached.tier;
      role = cached.role;
    } else {
      const redis = getRedisClient();
      let redisHit = false;
      if (redis) {
        try {
          const raw = await redis.get(`auth:meta:${userId}`);
          if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed?.tier && parsed?.role) {
              planTier = parsed.tier;
              role = parsed.role;
              redisHit = true;
              userMetaCache.set(userId, {
                tier: planTier,
                role,
                expires: now + CACHE_TTL_MS,
              });
            }
          }
        } catch {}
      }

      if (!redisHit) {
        const dbUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { planTier: true, role: true, email: true },
        });
        if (!dbUser) {
          res.status(401).json({ error: "Unauthorized. User account not found." });
          return;
        }
        planTier = dbUser.planTier || "FREE";
        role = dbUser.role || "MERCHANT";

        // Cleanup to prevent memory leaks over time
        if (userMetaCache.size > 1000) userMetaCache.clear();

        userMetaCache.set(userId, {
          tier: planTier,
          role,
          expires: now + CACHE_TTL_MS,
        });

        if (redis) {
          redis
            .set(
              `auth:meta:${userId}`,
              JSON.stringify({ tier: planTier, role }),
              "EX",
              300,
            )
            .catch(() => {});
        }
      }
    }

    req.merchant = {
      id: session.user.id,
      email: session.user.email,
      name: session.user.name,
      planTier,
      role,
    };

    next();
  } catch (error) {
    logger.warn("Dashboard Auth Failed:", error);
    res
      .status(401)
      .json({ error: "Unauthorized. Invalid or expired session." });
  }
}

export function requireAdmin(
  req: DashboardAuthRequest,
  res: Response,
  next: NextFunction,
): void {
  const isMerchantAdmin = Boolean(
    req.merchant && req.merchant.role === "ADMIN",
  );

  if (!isMerchantAdmin) {
    res.status(403).json({ error: "Forbidden. Admin access required." });
    return;
  }
  next();
}
