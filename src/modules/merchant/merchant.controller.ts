import { Request, Response } from "express";
import { prisma } from "../../config/db";
import { getPlanConfig } from "../../config/pricing";
import { DashboardAuthRequest } from "../../middleware/authenticateDashboard";
import { isSafeUrl } from "../../services/scraper.service";
import { normalizeDomain } from "../../utils/domain";
import { logger } from "../../utils/logger";

function isDomainWhitelisted(hostname: string, allowedDomains: string[]): boolean {
  const reqDomain = normalizeDomain(hostname);
  if (!reqDomain) return false;
  return allowedDomains.some((rawDomain) => {
    const cleanDomain = normalizeDomain(rawDomain);
    if (!cleanDomain) return false;
    if (cleanDomain === "*") return true;
    if (cleanDomain === reqDomain) return true;
    const rootDomain = cleanDomain.replace(/^\*\./, "");
    return reqDomain === rootDomain || reqDomain.endsWith(`.${rootDomain}`);
  });
}

export async function register(req: Request, res: Response): Promise<void> {
  res.status(410).json({
    error: "Legacy registration is deprecated. Please sign up via Better Auth at /api/auth.",
  });
}

export async function login(req: Request, res: Response): Promise<void> {
  res.status(410).json({
    error: "Legacy login is deprecated. Please sign in via Better Auth at /api/auth.",
  });
}

export async function me(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id;

    const merchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        allowedDomains: true,
        planTier: true,
        createdAt: true,
        widgetConfig: true,
      },
    });

    if (!merchant) {
      res.status(404).json({ error: "Merchant not found." });
      return;
    }

    const isAdmin = merchant.role === "ADMIN";

    const domainStatuses = await Promise.all(
      (merchant.allowedDomains || []).map(async (domain) => {
        const cleanDomain = normalizeDomain(domain);
        const chunkCount = cleanDomain
          ? await prisma.knowledgeChunk.count({
              where: {
                merchantId: merchant.id,
                OR: [
                  { url: { equals: `https://${cleanDomain}` } },
                  { url: { startsWith: `https://${cleanDomain}/` } },
                  { url: { startsWith: `https://${cleanDomain}:` } },
                  { url: { equals: `http://${cleanDomain}` } },
                  { url: { startsWith: `http://${cleanDomain}/` } },
                  { url: { startsWith: `http://${cleanDomain}:` } },
                ],
              },
            })
          : 0;
        return {
          domain,
          status: chunkCount > 0 ? "scraped" : "pending",
          chunkCount,
        };
      }),
    );

    res.json({
      merchant: {
        ...merchant,
        domainStatuses,
        isAdmin,
      },
    });
  } catch (error) {
    logger.error("Get Merchant Profile Error:", error);
    res.status(500).json({ error: "Failed to fetch merchant profile." });
  }
}

export async function updateDomains(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id;

    // Fetch real-time planTier directly from DB to avoid any stale cache
    const dbMerchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { planTier: true },
    });
    const planTier = dbMerchant?.planTier || req.merchant?.planTier || "FREE";
    const { allowedDomains } = req.body;

    if (!Array.isArray(allowedDomains)) {
      res
        .status(400)
        .json({ error: "allowedDomains must be an array of domain strings." });
      return;
    }

    const rawSanitized = allowedDomains
      .map((d) => normalizeDomain(d))
      .filter(Boolean);
    const sanitizedDomains = [...new Set(rawSanitized)];
    const plan = getPlanConfig(planTier);
    const limit = plan.maxDomains;

    if (sanitizedDomains.length > limit) {
      res.status(400).json({
        error: `Your ${planTier} plan allows whitelisting up to ${limit} domains. Please upgrade to add more domains.`,
      });
      return;
    }

    const updatedMerchant = await prisma.user.update({
      where: { id: merchantId },
      data: { allowedDomains: sanitizedDomains },
      select: { id: true, allowedDomains: true },
    });

    // Automatically trigger persistent detailed background crawl for updated domains
    const { triggerBackgroundCrawl } =
      await import("../../services/scraper.service");
    if (merchantId && sanitizedDomains.length > 0) {
      triggerBackgroundCrawl(sanitizedDomains, merchantId);
    }

    res.json({
      message:
        "Allowed domains updated successfully and background scraping initiated",
      allowedDomains: updatedMerchant.allowedDomains,
    });
  } catch (error) {
    logger.error("Update Domains Error:", error);
    res.status(500).json({ error: "Failed to update allowed domains." });
  }
}

export async function logout(req: Request, res: Response): Promise<void> {
  res.clearCookie("token");
  res.json({ message: "Logged out successfully" });
}

export async function scrapeUrl(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { url } = req.body;

    if (!url || typeof url !== "string") {
      res.status(400).json({ error: "Target URL is required." });
      return;
    }

    let parsedUrl: URL;
    try {
      const normalizedInput = /^https?:\/\//i.test(url.trim())
        ? url.trim()
        : `https://${url.trim()}`;
      parsedUrl = new URL(normalizedInput);
    } catch {
      res.status(400).json({ error: "Invalid target URL." });
      return;
    }

    if (!(await isSafeUrl(parsedUrl))) {
      res.status(400).json({ error: "Target URL is not permitted." });
      return;
    }

    const dbMerchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { allowedDomains: true },
    });
    const allowedDomains = dbMerchant?.allowedDomains || [];
    if (!isDomainWhitelisted(parsedUrl.hostname, allowedDomains)) {
      res.status(403).json({
        error: "Target URL domain is not in your whitelisted allowedDomains.",
      });
      return;
    }

    const { triggerBackgroundCrawl } =
      await import("../../services/scraper.service");
    const result = triggerBackgroundCrawl(parsedUrl.toString(), merchantId);

    res.status(202).json({
      message: result.message || "Background scrape initiated successfully!",
      url: parsedUrl.toString(),
      status: "in_progress",
    });
  } catch (error: any) {
    logger.error("Scrape URL Error:", error);
    res
      .status(500)
      .json({ error: error.message || "Failed to initiate website scrape." });
  }
}

export async function rescrapeDomain(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { domain } = req.body;

    if (!domain || typeof domain !== "string") {
      res.status(400).json({ error: "Domain name is required." });
      return;
    }

    const cleanDomain = normalizeDomain(domain);
    if (!cleanDomain) {
      res.status(400).json({ error: "Invalid domain name." });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(`https://${cleanDomain}`);
    } catch {
      res.status(400).json({ error: "Invalid domain name." });
      return;
    }

    if (!(await isSafeUrl(parsedUrl))) {
      res.status(400).json({ error: "Target domain is not permitted." });
      return;
    }

    const dbMerchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { allowedDomains: true },
    });
    const allowedDomains = dbMerchant?.allowedDomains || [];
    if (!isDomainWhitelisted(cleanDomain, allowedDomains)) {
      res.status(403).json({
        error: "Domain is not in your whitelisted allowedDomains.",
      });
      return;
    }

    const { triggerBackgroundCrawl } =
      await import("../../services/scraper.service");
    triggerBackgroundCrawl(cleanDomain, merchantId);

    res.json({
      message: `Background re-scrape initiated for ${cleanDomain}`,
      domain: cleanDomain,
    });
  } catch (error: any) {
    logger.error("Rescrape Domain Error:", error);
    res
      .status(500)
      .json({ error: error.message || "Failed to initiate re-scrape." });
  }
}
