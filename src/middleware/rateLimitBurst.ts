import { Response, NextFunction } from 'express';
import { WidgetAuthRequest } from './authenticateWidget';
import { getRedisClient } from '../config/redis';
import { logger } from '../utils/logger';

// In-memory sliding window store for short-term request bursts
// Map key: IP or Widget SessionId -> timestamps array
const requestTimestamps = new Map<string, number[]>();

const WINDOW_MS = 60 * 1000; // 1 minute window
const MAX_REQUESTS_PER_WINDOW = 20; // Max 20 requests per minute per client
const MAX_MAP_ENTRIES = 10000; // Cap in-memory map size to prevent unbounded growth

// Cleanup stale timestamps every 5 minutes to prevent memory leaks
setInterval(() => {
  const now = Date.now();
  for (const [key, timestamps] of requestTimestamps.entries()) {
    const validTimestamps = timestamps.filter((t) => now - t < WINDOW_MS);
    if (validTimestamps.length === 0) {
      requestTimestamps.delete(key);
    } else {
      requestTimestamps.set(key, validTimestamps);
    }
  }
}, 5 * 60 * 1000);

export async function rateLimitBurst(
  req: WidgetAuthRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const clientKey =
      req.ip ||
      req.socket.remoteAddress ||
      (typeof req.body?.sessionId === 'string' ? req.body.sessionId : '') ||
      'unknown_client';

    const redis = getRedisClient();
    if (redis) {
      const redisKey = `rl:burst:${clientKey}`;
      const count = await redis.incr(redisKey);
      if (count === 1) {
        await redis.pexpire(redisKey, WINDOW_MS);
      }
      if (count > MAX_REQUESTS_PER_WINDOW) {
        logger.warn(`[RateLimitBurst] Client ${clientKey} exceeded Redis burst limit (20 req/min).`);
        res.status(429).json({
          error: 'Too many requests in a short period. Please slow down and try again in a minute.',
          retryAfterSeconds: 60,
        });
        return;
      }
      next();
      return;
    }

    const now = Date.now();
    const timestamps = requestTimestamps.get(clientKey) || [];

    // Filter timestamps within the current sliding 1-minute window
    const recentTimestamps = timestamps.filter((t) => now - t < WINDOW_MS);

    if (recentTimestamps.length >= MAX_REQUESTS_PER_WINDOW) {
      logger.warn(`[RateLimitBurst] Client ${clientKey} exceeded short-term burst limit (20 req/min).`);
      res.status(429).json({
        error: 'Too many requests in a short period. Please slow down and try again in a minute.',
        retryAfterSeconds: 60,
      });
      return;
    }

    if (!requestTimestamps.has(clientKey) && requestTimestamps.size >= MAX_MAP_ENTRIES) {
      const oldestKey = requestTimestamps.keys().next().value;
      if (oldestKey !== undefined) {
        requestTimestamps.delete(oldestKey);
      }
    }

    recentTimestamps.push(now);
    requestTimestamps.set(clientKey, recentTimestamps);

    next();
  } catch (error) {
    logger.error('[RateLimitBurst] Middleware error:', error);
    next();
  }
}
