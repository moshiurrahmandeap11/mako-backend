import { Response } from "express";
import { prisma } from "../../config/db";
import { DashboardAuthRequest } from "../../middleware/authenticateDashboard";
import { logger } from "../../utils/logger";
import {
  executeCustomApiAction,
  testStoreConnection,
} from "./integrationExecutor";
import {
  assertSafeExternalUrl,
  decryptSecret,
  encryptSecret,
  maskSecret,
} from "./integrationSecurity";

function toActionSlug(name: string): string {
  const clean = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  return clean || `action_${Date.now()}`;
}

export async function getIntegrations(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const [stores, actions] = await Promise.all([
      prisma.storeIntegration.findMany({
        where: { merchantId },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.customApiAction.findMany({
        where: { merchantId },
        orderBy: { createdAt: "desc" },
      }),
    ]);

    const safeStores = stores.map((s) => {
      let masked: Record<string, string> = {};
      try {
        const creds = JSON.parse(decryptSecret(s.encryptedCredentials));
        if (creds.accessToken) masked.accessToken = maskSecret(creds.accessToken);
        if (creds.consumerKey) masked.consumerKey = maskSecret(creds.consumerKey);
        if (creds.consumerSecret) {
          masked.consumerSecret = maskSecret(creds.consumerSecret);
        }
      } catch {}
      return {
        id: s.id,
        platform: s.platform,
        storeUrl: s.storeUrl,
        isActive: s.isActive,
        requireVerification: s.requireVerification,
        lastTestedAt: s.lastTestedAt,
        maskedCredentials: masked,
        updatedAt: s.updatedAt,
      };
    });

    const safeActions = actions.map((a) => {
      const headerKeys: string[] = [];
      if (a.encryptedHeaders) {
        try {
          const parsed = JSON.parse(decryptSecret(a.encryptedHeaders));
          if (parsed && typeof parsed === "object") {
            headerKeys.push(...Object.keys(parsed));
          }
        } catch {}
      }
      return {
        id: a.id,
        name: a.name,
        slug: a.slug,
        description: a.description,
        method: a.method,
        endpointUrl: a.endpointUrl,
        bodyTemplate: a.bodyTemplate,
        parameters: a.parameters,
        isActive: a.isActive,
        headerKeys,
        hasHeaders: headerKeys.length > 0,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      };
    });

    res.json({ stores: safeStores, customActions: safeActions });
  } catch (err) {
    logger.error("getIntegrations error:", err);
    res.status(500).json({ error: "Failed to load integrations." });
  }
}

export async function upsertStoreIntegration(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const {
      platform,
      storeUrl,
      accessToken,
      consumerKey,
      consumerSecret,
      isActive = true,
      requireVerification = true,
    } = req.body || {};

    const upperPlatform = String(platform || "").toUpperCase();
    if (upperPlatform !== "SHOPIFY" && upperPlatform !== "WOOCOMMERCE") {
      return res.status(400).json({
        error: "Platform must be SHOPIFY or WOOCOMMERCE.",
      });
    }

    const cleanUrl = String(storeUrl || "").trim().replace(/\/+$/, "");
    if (!cleanUrl) {
      return res.status(400).json({ error: "Store URL is required." });
    }
    const normalizedUrl = /^https?:\/\//i.test(cleanUrl)
      ? cleanUrl
      : `https://${cleanUrl}`;
    await assertSafeExternalUrl(normalizedUrl);

    const existing = await prisma.storeIntegration.findUnique({
      where: {
        merchantId_platform: { merchantId, platform: upperPlatform },
      },
    });

    let existingCreds: Record<string, string> = {};
    if (existing?.encryptedCredentials) {
      try {
        existingCreds = JSON.parse(decryptSecret(existing.encryptedCredentials));
      } catch {}
    }

    const nextCreds =
      upperPlatform === "SHOPIFY"
        ? {
            accessToken:
              String(accessToken || "").trim() || existingCreds.accessToken || "",
          }
        : {
            consumerKey:
              String(consumerKey || "").trim() || existingCreds.consumerKey || "",
            consumerSecret:
              String(consumerSecret || "").trim() ||
              existingCreds.consumerSecret ||
              "",
          };

    if (upperPlatform === "SHOPIFY" && !nextCreds.accessToken) {
      return res
        .status(400)
        .json({ error: "Shopify Admin API Access Token is required." });
    }
    if (
      upperPlatform === "WOOCOMMERCE" &&
      (!nextCreds.consumerKey || !nextCreds.consumerSecret)
    ) {
      return res.status(400).json({
        error: "WooCommerce Consumer Key and Consumer Secret are required.",
      });
    }

    const saved = await prisma.storeIntegration.upsert({
      where: {
        merchantId_platform: { merchantId, platform: upperPlatform },
      },
      create: {
        merchantId,
        platform: upperPlatform,
        storeUrl: normalizedUrl,
        encryptedCredentials: encryptSecret(JSON.stringify(nextCreds)),
        isActive: Boolean(isActive),
        requireVerification: Boolean(requireVerification),
      },
      update: {
        storeUrl: normalizedUrl,
        encryptedCredentials: encryptSecret(JSON.stringify(nextCreds)),
        isActive: Boolean(isActive),
        requireVerification: Boolean(requireVerification),
      },
    });

    res.json({
      success: true,
      store: {
        id: saved.id,
        platform: saved.platform,
        storeUrl: saved.storeUrl,
        isActive: saved.isActive,
        requireVerification: saved.requireVerification,
      },
    });
  } catch (err: any) {
    logger.error("upsertStoreIntegration error:", err);
    res
      .status(400)
      .json({ error: err?.message || "Failed to save store integration." });
  }
}

export async function testStoreIntegrationRoute(
  req: DashboardAuthRequest,
  res: Response,
) {
  try {
    const merchantId = req.merchant!.id;
    const { platform, storeUrl, accessToken, consumerKey, consumerSecret } =
      req.body || {};
    const upperPlatform = String(platform || "").toUpperCase();

    const existing = await prisma.storeIntegration.findUnique({
      where: {
        merchantId_platform: { merchantId, platform: upperPlatform },
      },
    });

    let existingCreds: Record<string, string> = {};
    if (existing?.encryptedCredentials) {
      try {
        existingCreds = JSON.parse(decryptSecret(existing.encryptedCredentials));
      } catch {}
    }

    const targetUrl = String(storeUrl || existing?.storeUrl || "").trim();
    if (!targetUrl) {
      return res.status(400).json({ error: "Store URL is required to test." });
    }

    const result = await testStoreConnection(upperPlatform, targetUrl, {
      accessToken:
        String(accessToken || "").trim() || existingCreds.accessToken,
      consumerKey:
        String(consumerKey || "").trim() || existingCreds.consumerKey,
      consumerSecret:
        String(consumerSecret || "").trim() || existingCreds.consumerSecret,
    });

    if (result.ok && existing) {
      await prisma.storeIntegration.update({
        where: { id: existing.id },
        data: { lastTestedAt: new Date() },
      });
    }

    res.status(result.ok ? 200 : 400).json(result);
  } catch (err: any) {
    logger.error("testStoreIntegration error:", err);
    res
      .status(400)
      .json({ ok: false, message: err?.message || "Connection test failed." });
  }
}

export async function deleteStoreIntegration(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const id = String(req.params.id || "");
    await prisma.storeIntegration.deleteMany({
      where: { id, merchantId },
    });
    res.json({ success: true });
  } catch (err) {
    logger.error("deleteStoreIntegration error:", err);
    res.status(500).json({ error: "Failed to remove store integration." });
  }
}

export async function createCustomAction(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const {
      name,
      description,
      method = "GET",
      endpointUrl,
      headers,
      bodyTemplate,
      parameters = [],
      isActive = true,
    } = req.body || {};

    if (!name || !description || !endpointUrl) {
      return res.status(400).json({
        error: "Action name, description, and endpoint URL are required.",
      });
    }

    await assertSafeExternalUrl(String(endpointUrl).replace(/\{\{[^}]+\}\}/g, "test"));

    const baseSlug = toActionSlug(String(name));
    let slug = baseSlug;
    const collision = await prisma.customApiAction.findUnique({
      where: { merchantId_slug: { merchantId, slug } },
    });
    if (collision) {
      slug = `${baseSlug}_${Math.floor(100 + Math.random() * 900)}`;
    }

    const encryptedHeaders =
      headers && typeof headers === "object" && Object.keys(headers).length > 0
        ? encryptSecret(JSON.stringify(headers))
        : null;

    const created = await prisma.customApiAction.create({
      data: {
        merchantId,
        name: String(name).trim(),
        slug,
        description: String(description).trim(),
        method: String(method).toUpperCase() === "POST" ? "POST" : "GET",
        endpointUrl: String(endpointUrl).trim(),
        encryptedHeaders,
        bodyTemplate: bodyTemplate ? String(bodyTemplate) : null,
        parameters: Array.isArray(parameters) ? parameters : [],
        isActive: Boolean(isActive),
      },
    });

    res.status(201).json({ success: true, action: created });
  } catch (err: any) {
    logger.error("createCustomAction error:", err);
    res
      .status(400)
      .json({ error: err?.message || "Failed to create custom API action." });
  }
}

export async function updateCustomAction(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const id = String(req.params.id || "");
    const existing = await prisma.customApiAction.findFirst({
      where: { id, merchantId },
    });
    if (!existing) {
      return res.status(404).json({ error: "Custom action not found." });
    }

    const {
      name,
      description,
      method,
      endpointUrl,
      headers,
      bodyTemplate,
      parameters,
      isActive,
    } = req.body || {};

    if (endpointUrl) {
      await assertSafeExternalUrl(
        String(endpointUrl).replace(/\{\{[^}]+\}\}/g, "test"),
      );
    }

    let encryptedHeaders = existing.encryptedHeaders;
    if (headers !== undefined) {
      encryptedHeaders =
        headers && typeof headers === "object" && Object.keys(headers).length > 0
          ? encryptSecret(JSON.stringify(headers))
          : null;
    }

    const updated = await prisma.customApiAction.update({
      where: { id: existing.id },
      data: {
        name: name !== undefined ? String(name).trim() : existing.name,
        description:
          description !== undefined
            ? String(description).trim()
            : existing.description,
        method:
          method !== undefined
            ? String(method).toUpperCase() === "POST"
              ? "POST"
              : "GET"
            : existing.method,
        endpointUrl:
          endpointUrl !== undefined
            ? String(endpointUrl).trim()
            : existing.endpointUrl,
        encryptedHeaders,
        bodyTemplate:
          bodyTemplate !== undefined
            ? bodyTemplate
              ? String(bodyTemplate)
              : null
            : existing.bodyTemplate,
        parameters:
          parameters !== undefined && Array.isArray(parameters)
            ? parameters
            : (existing.parameters as any),
        isActive: isActive !== undefined ? Boolean(isActive) : existing.isActive,
      },
    });

    res.json({ success: true, action: updated });
  } catch (err: any) {
    logger.error("updateCustomAction error:", err);
    res
      .status(400)
      .json({ error: err?.message || "Failed to update custom API action." });
  }
}

export async function testCustomAction(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const id = String(req.params.id || "");
    const action = await prisma.customApiAction.findFirst({
      where: { id, merchantId },
    });
    if (!action) {
      return res.status(404).json({ error: "Custom action not found." });
    }

    const sampleArgs =
      req.body?.params && typeof req.body.params === "object"
        ? req.body.params
        : {};
    const result = await executeCustomApiAction(action, sampleArgs);
    res.json(result);
  } catch (err: any) {
    logger.error("testCustomAction error:", err);
    res
      .status(400)
      .json({ ok: false, error: err?.message || "Test execution failed." });
  }
}

export async function deleteCustomAction(req: DashboardAuthRequest, res: Response) {
  try {
    const merchantId = req.merchant!.id;
    const id = String(req.params.id || "");
    await prisma.customApiAction.deleteMany({
      where: { id, merchantId },
    });
    res.json({ success: true });
  } catch (err) {
    logger.error("deleteCustomAction error:", err);
    res.status(500).json({ error: "Failed to delete custom action." });
  }
}
