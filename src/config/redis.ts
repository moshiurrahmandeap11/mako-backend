import Redis from "ioredis";
import { env } from "./env";
import { logger } from "../utils/logger";

let redisClient: Redis | null = null;
let warnedOnce = false;

function initRedis(): Redis | null {
  const url = (env.REDIS_URL || "").trim();
  if (!url) return null;

  try {
    const client = new Redis(url, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 2000,
      retryStrategy(times) {
        if (times > 5) return null; // Stop retrying if Redis isn't running locally
        return Math.min(times * 500, 3000);
      },
    });

    client.on("ready", () => {
      warnedOnce = false;
      logger.info("[Redis] Connected and ready");
    });

    client.on("error", (err) => {
      if (!warnedOnce) {
        warnedOnce = true;
        logger.warn(
          `[Redis] Unavailable (${err.message || err}); falling back to in-memory store.`,
        );
      }
    });

    return client;
  } catch (err: any) {
    logger.warn(`[Redis] Init failed (${err?.message || err}); using in-memory store.`);
    return null;
  }
}

redisClient = initRedis();

export function getRedisClient(): Redis | null {
  if (redisClient && redisClient.status === "ready") {
    return redisClient;
  }
  return null;
}
