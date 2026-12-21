import { Response } from "express";
import { prisma } from "../../config/db";
import { DashboardAuthRequest } from "../../middleware/authenticateDashboard";
import {
  addManualKnowledgeChunk,
  getScrapeStatusAsync,
  scrapeSingleUrl,
  triggerBackgroundCrawl,
} from "../../services/scraper.service";
import { logger } from "../../utils/logger";
import { invalidateMerchantCache } from "../chat/utils/chatCache";

function normalizeHostname(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .split("/")[0]
    .split(":")[0]
    .replace(/^www\./, "");
}

function isDomainAllowedForMerchant(
  targetHostname: string,
  allowedDomains: string[],
): boolean {
  const cleanTarget = normalizeHostname(targetHostname);
  if (!cleanTarget) return false;

  return allowedDomains.some((rawAllowed) => {
    const cleanAllowed = normalizeHostname(rawAllowed);
    if (!cleanAllowed) return false;
    if (cleanAllowed === "*") return true;
    const rootAllowed = cleanAllowed.replace(/^\*\./, "");
    return (
      cleanTarget === rootAllowed || cleanTarget.endsWith(`.${rootAllowed}`)
    );
  });
}

/**
 * List all knowledge chunks and indexed sources for merchant
 */
export async function listKnowledge(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const [chunks, totalChunkCount, groupedSources, merchantUser] =
      await Promise.all([
        prisma.knowledgeChunk.findMany({
          where: { merchantId },
          orderBy: { createdAt: "desc" },
          take: 300,
          select: {
            id: true,
            url: true,
            content: true,
            createdAt: true,
          },
        }),
        prisma.knowledgeChunk.count({ where: { merchantId } }),
        prisma.knowledgeChunk.groupBy({
          by: ["url"],
          where: { merchantId },
          _count: { _all: true },
        }),
        prisma.user.findUnique({
          where: { id: merchantId },
          select: { allowedDomains: true },
        }),
      ]);

    const allowedDomains = (merchantUser?.allowedDomains || [])
      .map(
        (d: string) =>
          d
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
            .split("/")[0]
            .split(":")[0],
      )
      .filter(Boolean);

    const sources = groupedSources.map((g) => ({
      url: g.url,
      chunkCount: g._count._all,
    }));

    return res.json({
      totalChunks: totalChunkCount,
      totalPages: sources.length,
      allowedDomains: Array.from(new Set(allowedDomains)),
      sources,
      chunks,
    });
  } catch (error: any) {
    logger.error("Error listing knowledge chunks:", error);
    return res.status(500).json({ error: "Failed to fetch knowledge base" });
  }
}

/**
 * Scrape a specific single URL on demand
 */
export async function scrapeUrl(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { url } = req.body;
    if (!url || typeof url !== "string") {
      return res.status(400).json({ error: "A valid URL is required" });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url.startsWith("http") ? url : `https://${url}`);
    } catch {
      return res.status(400).json({ error: "Invalid URL format" });
    }

    if (req.merchant?.role !== "ADMIN") {
      const user = await prisma.user.findUnique({
        where: { id: merchantId },
        select: { allowedDomains: true },
      });
      if (!isDomainAllowedForMerchant(parsedUrl.hostname, user?.allowedDomains || [])) {
        return res.status(403).json({
          error: "Target URL domain is not in your allowed domains",
        });
      }
    }

    const activeJob = await getScrapeStatusAsync(merchantId);
    if (activeJob.isScraping) {
      return res.status(409).json({
        error:
          "A full website crawl is already in progress. Please wait for it to finish before indexing a single URL.",
      });
    }

    logger.info(
      `Merchant ${merchantId} requested manual scrape of URL: ${parsedUrl.href}`,
    );
    const result = await scrapeSingleUrl(parsedUrl.href, merchantId);
    invalidateMerchantCache(merchantId);

    return res.json({
      message: "Successfully scraped and indexed URL",
      pageTitle: result.pageTitle,
      chunksCreated: result.chunksCount,
      productsIndexed: result.products.length,
    });
  } catch (error: any) {
    logger.error("Error scraping custom URL:", error);
    return res.status(500).json({ error: "Failed to scrape URL" });
  }
}

/**
 * Add a manual custom text / FAQ note to knowledge base
 */
export async function addCustomKnowledge(
  req: DashboardAuthRequest,
  res: Response,
) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { title, content, sourceUrl, targetDomain } = req.body;
    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required" });
    }

    let finalSourceUrl = sourceUrl;
    if (!finalSourceUrl) {
      const slug =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "") || String(Date.now());
      if (targetDomain && targetDomain !== "all" && targetDomain !== "global") {
        const cleanDomain = targetDomain
          .replace(/^https?:\/\//, "")
          .split("/")[0]
          .split(":")[0];
        finalSourceUrl = `https://${cleanDomain}/notes/${slug}`;
      } else {
        finalSourceUrl = `global://notes/${slug}`;
      }
    }

    const chunk = await addManualKnowledgeChunk(
      merchantId,
      title,
      content,
      finalSourceUrl,
    );
    invalidateMerchantCache(merchantId);

    return res.json({
      message: "Knowledge chunk added successfully",
      chunk: {
        id: chunk.id,
        url: chunk.url,
        content: chunk.content,
      },
    });
  } catch (error: any) {
    logger.error("Error adding custom knowledge:", error);
    return res.status(500).json({ error: "Failed to add custom knowledge" });
  }
}

/**
 * Delete a specific knowledge chunk
 */
export async function deleteKnowledge(
  req: DashboardAuthRequest,
  res: Response,
) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { id } = req.params;
    if (!id) {
      return res.status(400).json({ error: "Chunk ID is required" });
    }

    await prisma.knowledgeChunk.deleteMany({
      where: {
        id: String(id),
        merchantId,
      },
    });
    invalidateMerchantCache(merchantId);

    return res.json({ message: "Knowledge chunk deleted successfully" });
  } catch (error: any) {
    logger.error("Error deleting knowledge chunk:", error);
    return res.status(500).json({ error: "Failed to delete knowledge chunk" });
  }
}

/**
 * Delete ALL or Domain-scoped knowledge chunks for merchant
 */
export async function deleteAllKnowledge(
  req: DashboardAuthRequest,
  res: Response,
) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const domain = (req.query.domain || req.body?.domain) as string;
    if (domain && domain !== "all") {
      if (domain === "global") {
        await prisma.knowledgeChunk.deleteMany({
          where: {
            merchantId,
            OR: [
              { url: { startsWith: "global://" } },
              { url: { contains: "global", mode: "insensitive" } },
              { url: { startsWith: "doc:" } },
              { url: { startsWith: "custom-note" } },
            ],
          },
        });
        invalidateMerchantCache(merchantId);
        return res.json({
          message: "Global notes and documents deleted successfully",
        });
      } else {
        const cleanDomain = domain
          .replace(/^https?:\/\//, "")
          .split("/")[0]
          .split(":")[0];
        await prisma.knowledgeChunk.deleteMany({
          where: {
            merchantId,
            url: { contains: cleanDomain, mode: "insensitive" },
          },
        });
        invalidateMerchantCache(merchantId);
        return res.json({
          message: `Knowledge chunks for ${domain} deleted successfully`,
        });
      }
    }

    await prisma.knowledgeChunk.deleteMany({
      where: { merchantId },
    });
    invalidateMerchantCache(merchantId);

    return res.json({ message: "All knowledge chunks deleted successfully" });
  } catch (error: any) {
    logger.error("Error clearing all knowledge chunks:", error);
    return res.status(500).json({ error: "Failed to clear knowledge base" });
  }
}

/**
 * Trigger full rescrape of all merchant domains (Async Non-Blocking)
 */
export async function rescrapeAll(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const user = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { allowedDomains: true },
    });

    const publicDomains = (user?.allowedDomains || []).filter((d: string) => {
      const clean = d
        .trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .split("/")[0]
        .split(":")[0];
      return (
        clean &&
        clean !== "localhost" &&
        clean !== "127.0.0.1" &&
        clean !== "0.0.0.0"
      );
    });

    let domainsToCrawl = publicDomains;
    if (req.body?.domain !== undefined) {
      if (typeof req.body.domain !== "string" || !req.body.domain.trim()) {
        return res.status(400).json({ error: "Invalid domain provided" });
      }
      const requestedDomain = req.body.domain.trim();
      let parsedDomainUrl: URL;
      try {
        parsedDomainUrl = new URL(
          requestedDomain.startsWith("http")
            ? requestedDomain
            : `https://${requestedDomain}`,
        );
      } catch {
        return res.status(400).json({ error: "Invalid domain format" });
      }

      if (
        req.merchant?.role !== "ADMIN" &&
        !isDomainAllowedForMerchant(
          parsedDomainUrl.hostname,
          user?.allowedDomains || [],
        )
      ) {
        return res.status(403).json({
          error: "Target domain is not in your allowed domains",
        });
      }

      domainsToCrawl = [requestedDomain];
    }

    if (domainsToCrawl.length === 0) {
      return res.status(400).json({
        error: "No valid public domains configured for this merchant",
      });
    }

    logger.info(
      `Merchant ${merchantId} triggered rescrape for domains: ${domainsToCrawl.join(", ")}`,
    );

    // Launch non-blocking background crawler with mutex lock
    const crawlResult = triggerBackgroundCrawl(domainsToCrawl, merchantId);
    invalidateMerchantCache(merchantId);

    return res.status(202).json({
      success: true,
      message: crawlResult.message,
      domains: domainsToCrawl,
      status: "in_progress",
    });
  } catch (error: any) {
    logger.error("Error initiating full rescrape:", error);
    return res.status(500).json({ error: "Failed to initiate full rescrape" });
  }
}

/**
 * Get real-time background scrape status for merchant
 */
export async function getScrapeStatusHandler(
  req: DashboardAuthRequest,
  res: Response,
) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { getScrapeStatusAsync } = await import(
      "../../services/scraper.service"
    );
    const status = await getScrapeStatusAsync(merchantId);
    return res.json({ status });
  } catch (error: any) {
    logger.error("Error fetching scrape status:", error);
    return res
      .status(500)
      .json({ error: "Failed to fetch background scrape status" });
  }
}

/**
 * Upload and index a document (PDF, DOCX, TXT, MD) into Knowledge Base
 */
export async function uploadDoc(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant?.id;
    if (!merchantId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { filename, fileData, fileType, textContent, targetDomain } =
      req.body;
    if (!filename || typeof filename !== "string") {
      return res.status(400).json({ error: "Filename is required" });
    }

    const MAX_BASE64_LENGTH = 10 * 1024 * 1024; // ~7.5MB decoded
    if (fileData !== undefined) {
      if (typeof fileData !== "string") {
        return res.status(400).json({ error: "Invalid fileData format" });
      }
      if (fileData.length > MAX_BASE64_LENGTH) {
        return res.status(413).json({
          error: "Document exceeds maximum allowed size (10MB base64 limit)",
        });
      }
    }

    if (textContent !== undefined && typeof textContent !== "string") {
      return res.status(400).json({ error: "Invalid textContent format" });
    }

    if (fileType === "doc" || /\.doc$/i.test(filename)) {
      return res.status(400).json({
        error:
          "Legacy binary .doc files are not supported. Please save as .docx or .pdf and upload again.",
      });
    }

    let extractedText = textContent || "";

    // If PDF base64 provided, parse with pdf-parse v2
    if (fileData && (fileType === "pdf" || filename.toLowerCase().endsWith(".pdf"))) {
      try {
        const { PDFParse } = require("pdf-parse");
        const base64Clean = fileData
          .replace(/^data:application\/pdf;base64,/, "")
          .trim();
        const buffer = Buffer.from(base64Clean, "base64");
        const parser = new PDFParse({ data: buffer });
        try {
          const parsed = await parser.getText();
          extractedText = parsed?.text || "";
        } finally {
          await parser.destroy().catch(() => {});
        }
      } catch (err: any) {
        logger.error("PDF parsing error:", err);
        return res.status(400).json({ error: "Failed to parse PDF document" });
      }
    } else if (
      fileData &&
      (fileType === "docx" || filename.toLowerCase().endsWith(".docx"))
    ) {
      try {
        const mammoth = require("mammoth");
        const base64Clean = fileData.replace(/^data:[^;]+;base64,/, "").trim();
        const buffer = Buffer.from(base64Clean, "base64");
        const parsed = await mammoth.extractRawText({ buffer });
        extractedText = parsed?.value || "";
      } catch (err: any) {
        logger.error("DOCX parsing error:", err);
        return res.status(400).json({ error: "Failed to parse DOCX document" });
      }
    } else if (fileData && !extractedText) {
      // Plain text or base64 text fallback
      const base64Clean = fileData.replace(/^data:[^;]+;base64,/, "").trim();
      extractedText = Buffer.from(base64Clean, "base64").toString("utf-8");
    }

    extractedText = (extractedText || "").trim();
    if (!extractedText || extractedText.length < 10) {
      return res
        .status(400)
        .json({ error: "Could not extract meaningful text from document." });
    }

    // Split extracted text into semantic chunks (~500 chars)
    const rawParagraphs = extractedText.split(/\n\s*\n/);
    const chunks: string[] = [];
    let currentChunk = "";

    for (const para of rawParagraphs) {
      const cleanPara = para.replace(/\s+/g, " ").trim();
      if (!cleanPara) continue;

      if ((currentChunk + " " + cleanPara).length > 600) {
        if (currentChunk) chunks.push(currentChunk.trim());
        currentChunk = cleanPara;
      } else {
        currentChunk += (currentChunk ? "\n\n" : "") + cleanPara;
      }
    }
    if (currentChunk.trim()) {
      chunks.push(currentChunk.trim());
    }

    let sourceUrl = `doc:${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    if (targetDomain && targetDomain !== "all" && targetDomain !== "global") {
      const cleanDomain = targetDomain
        .replace(/^https?:\/\//, "")
        .split("/")[0]
        .split(":")[0];
      sourceUrl = `https://${cleanDomain}/doc/${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    } else {
      sourceUrl = `global://doc/${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
    }

    const { generateEmbedding } = await import("../../utils/embeddings");

    let createdCount = 0;
    for (const chunkText of chunks.slice(0, 100)) {
      const formatted = `# Document: ${filename}\nSource: ${sourceUrl}\n\n${chunkText}`;
      const chunkRecord = await prisma.knowledgeChunk.create({
        data: {
          merchantId,
          url: sourceUrl,
          content: formatted,
        },
      });

      try {
        const emb = await generateEmbedding(formatted);
        if (emb && emb.some((v) => v !== 0)) {
          await prisma.$executeRawUnsafe(
            `UPDATE "KnowledgeChunk" SET embedding = $1::vector WHERE id = $2`,
            `[${emb.join(",")}]`,
            chunkRecord.id,
          );
        }
      } catch (embErr) {
        logger.warn("Failed to embed chunk for document:", embErr);
      }

      createdCount++;
    }

    invalidateMerchantCache(merchantId);

    return res.json({
      message: "Document uploaded and indexed successfully",
      filename,
      chunksCreated: createdCount,
      sourceUrl,
    });
  } catch (error: any) {
    logger.error("Error uploading document:", error);
    return res.status(500).json({ error: "Failed to process document" });
  }
}
