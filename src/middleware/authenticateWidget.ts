import { NextFunction, Request, Response } from "express";
import { prisma } from "../config/db";
import { hashApiKey } from "../utils/apiKeyGenerator";
import { normalizeDomain } from "../utils/domain";
import { logger } from "../utils/logger";

export interface WidgetAuthRequest extends Request {
  merchant?: {
    id: string;
    name: string;
    allowedDomains: string[];
    planTier: string;
  };
  apiKeyId?: string;
  apiKeyRecord?: any;
  detectedDomain?: string;
}

export async function authenticateWidget(
  req: WidgetAuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const rawApiKey = req.headers["x-api-key"] as string;

    if (!rawApiKey) {
      res
        .status(401)
        .json({ error: "Missing x-api-key header." });
      return;
    }

    const hashedKey = hashApiKey(rawApiKey);

    const apiKeyRecord = await prisma.apiKey.findUnique({
      where: { hashedKey },
      include: {
        merchant: {
          select: {
            id: true,
            name: true,
            allowedDomains: true,
            planTier: true,
          },
        },
      },
    });

    if (!apiKeyRecord || !apiKeyRecord.isActive) {
      res.status(401).json({ error: "Invalid or inactive API Key." });
      return;
    }

    // Origin Domain Whitelist Validation
    const originHeader = req.headers.origin || req.headers.referer || "";
    let reqDomain = "";
    if (originHeader) {
      try {
        reqDomain = new URL(originHeader).hostname;
      } catch {
        reqDomain = "";
      }
    }

    // Combine domains from both the specific API Key and the Merchant's global widget settings
    const combinedDomains = [
      ...(apiKeyRecord.allowedDomains || []),
      ...(apiKeyRecord.merchant?.allowedDomains || []),
    ];
    const allowedDomains = [...new Set(combinedDomains)];
    const hasWildcard = allowedDomains.some(
      (rawDomain) => normalizeDomain(rawDomain) === "*",
    );
    const isDomainAllowed =
      allowedDomains.length === 0 || // empty allowedDomains means all domains allowed (for initial setup/dev)
      hasWildcard ||
      (Boolean(reqDomain) &&
        allowedDomains.some((rawDomain) => {
          const cleanDomain = normalizeDomain(rawDomain);
          if (!cleanDomain) return false;
          if (cleanDomain === reqDomain) return true;

          // Localhost / 127.0.0.1 alias support
          if (
            (cleanDomain === "localhost" || cleanDomain === "127.0.0.1") &&
            (reqDomain === "localhost" || reqDomain === "127.0.0.1")
          ) {
            return true;
          }

          // Subdomain / wildcard support (*.example.com or example.com matching sub.example.com)
          const rootDomain = cleanDomain.replace(/^\*\./, "");
          return reqDomain === rootDomain || reqDomain.endsWith(`.${rootDomain}`);
        }));

    if (process.env.NODE_ENV === "production" && !isDomainAllowed) {
      logger.warn(
        `Widget API domain rejected. Request Domain: ${reqDomain || "(none)"}, Allowed: ${allowedDomains.join(",")}`,
      );
      res.status(403).json({
        error: reqDomain
          ? `Domain '${reqDomain}' is not whitelisted for this API key.`
          : "Origin or Referer header is required for this API key.",
      });
      return;
    }

    // Update lastUsedAt asynchronously
    prisma.apiKey
      .update({
        where: { id: apiKeyRecord.id },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => {});

    req.merchant = apiKeyRecord.merchant;
    req.apiKeyId = apiKeyRecord.id;
    req.apiKeyRecord = apiKeyRecord;
    req.detectedDomain =
      reqDomain ||
      apiKeyRecord.allowedDomains?.[0] ||
      apiKeyRecord.merchant?.allowedDomains?.[0] ||
      "";

    next();
  } catch (error) {
    logger.error("Widget authentication middleware error:", error);
    res.status(500).json({ error: "Internal server authentication error." });
  }
}
