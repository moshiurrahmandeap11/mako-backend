import { PlanTier } from "@prisma/client";
import crypto from "crypto";
import { Request, Response } from "express";
import { prisma } from "../../config/db";
import { env } from "../../config/env";
import { getPlanConfig } from "../../config/pricing";
import {
  DashboardAuthRequest,
  clearPlanTierCache,
} from "../../middleware/authenticateDashboard";
import { logger } from "../../utils/logger";
import { polar } from "../../utils/polar";

export async function createCheckoutSession(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { tier, billingType } = req.body;
    const resolvedBillingType =
      billingType === "onetime" ? "onetime" : "monthly";

    if (!polar) {
      res
        .status(500)
        .json({ error: "Polar billing system not configured on server." });
      return;
    }

    if (!tier || !["STARTER", "PRO"].includes(tier)) {
      res
        .status(400)
        .json({ error: "Valid plan tier required (STARTER or PRO)." });
      return;
    }

    let productId = "";
    if (tier === "STARTER") {
      productId =
        resolvedBillingType === "onetime"
          ? env.POLAR_STARTER_ONETIME_PRODUCT_ID ||
            "22a1c6b5-4392-401c-9767-9b2cb6e33049"
          : env.POLAR_STARTER_PRODUCT_ID ||
            "eb079bce-d1af-4280-a77d-0318e7b7bde6";
    } else if (tier === "PRO") {
      productId =
        resolvedBillingType === "onetime"
          ? env.POLAR_PRO_ONETIME_PRODUCT_ID ||
            "51e49a61-74c8-4ecf-b45f-f1e2424ab9dc"
          : env.POLAR_PRO_PRODUCT_ID || "b97a3f4f-d036-4ceb-a26f-77fe0bf3d07d";
    }

    if (!productId) {
      res
        .status(500)
        .json({
          error: `Polar product ID for tier ${tier} (${resolvedBillingType}) is missing.`,
        });
      return;
    }

    // Fetch full merchant user from database
    const merchant = await prisma.user.findUnique({
      where: { id: merchantId },
    });

    if (!merchant) {
      res.status(404).json({ error: "Merchant account not found." });
      return;
    }

    // Create Polar.sh Checkout Session
    const checkout = await polar.checkouts.create({
      products: [productId],
      customerEmail: merchant.email,
      customerName: merchant.name || undefined,
      metadata: {
        merchantId: merchant.id,
        tier: tier,
        billingType: resolvedBillingType,
      },
      successUrl: `${env.FRONTEND_URL}/billing?session_id={CHECKOUT_ID}&tier=${tier}&billingType=${resolvedBillingType}`,
    });

    logger.info(
      `Polar: Created checkout session for Merchant ${merchantId} -> Tier: ${tier} (${resolvedBillingType}) -> URL: ${checkout.url}`,
    );
    res.json({ url: checkout.url });
  } catch (error: any) {
    logger.error("Error creating Polar checkout session:", error);
    res
      .status(500)
      .json({
        error: error.message || "Failed to initialize checkout session.",
      });
  }
}

export async function createPortalSession(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;

    if (!polar) {
      res
        .status(500)
        .json({ error: "Billing system not configured on server." });
      return;
    }

    const merchant = await prisma.user.findUnique({
      where: { id: merchantId },
    });

    if (!merchant) {
      res.status(404).json({ error: "Merchant account not found." });
      return;
    }

    let customerPortalUrl = "";

    // 1. Try customerId from database
    if (merchant.stripeCustomerId) {
      try {
        const session = await polar.customerSessions.create({
          customerId: merchant.stripeCustomerId,
        });
        if (session && session.customerPortalUrl) {
          customerPortalUrl = session.customerPortalUrl;
        }
      } catch (err: any) {
        logger.warn(
          `Polar customer session error for customerId ${merchant.stripeCustomerId}: ${err.message}`,
        );
      }
    }

    // 2. If not found by customerId, lookup customer by email
    if (!customerPortalUrl && merchant.email) {
      try {
        const customersList = await polar.customers.list({
          email: merchant.email,
          limit: 1,
        });
        const items =
          (customersList as any).result?.items ||
          (customersList as any).items ||
          [];
        const customer = items[0];
        if (customer?.id) {
          const session = await polar.customerSessions.create({
            customerId: customer.id,
          });
          if (session && session.customerPortalUrl) {
            customerPortalUrl = session.customerPortalUrl;
            await prisma.user.update({
              where: { id: merchant.id },
              data: { stripeCustomerId: customer.id },
            });
          }
        }
      } catch (err: any) {
        logger.warn(
          `Polar customer lookup error for email ${merchant.email}: ${err.message}`,
        );
      }
    }

    // 3. Direct customer portal link fallback
    if (!customerPortalUrl) {
      customerPortalUrl =
        env.POLAR_SERVER === "sandbox"
          ? "https://sandbox.polar.sh/purchases"
          : "https://polar.sh/purchases";
    }

    logger.info(
      `Polar: Generated billing portal session URL for merchant ${merchant.email}: ${customerPortalUrl}`,
    );
    res.json({ url: customerPortalUrl });
  } catch (error: any) {
    logger.error("Error creating Polar billing portal session:", error);
    res
      .status(500)
      .json({ error: error.message || "Failed to access billing portal." });
  }
}

const WEBHOOK_TIMESTAMP_TOLERANCE_SEC = 300; // 5 minutes
const MAX_IDEMPOTENCY_CACHE = 5000;
const processedWebhookEvents = new Set<string>();
const verifiedCheckoutSessions = new Set<string>();

function addToBoundedSet(set: Set<string>, key: string) {
  if (set.size >= MAX_IDEMPOTENCY_CACHE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPolarWebhookSignature(
  req: Request,
  rawBody: string | Buffer,
): boolean {
  if (!env.POLAR_WEBHOOK_SECRET) {
    if (env.NODE_ENV === "production") {
      logger.error("POLAR_WEBHOOK_SECRET is missing in production; rejecting webhook.");
      return false;
    }
    logger.warn(
      "POLAR_WEBHOOK_SECRET not set; skipping webhook HMAC signature check in dev mode.",
    );
    return true;
  }

  const webhookId = req.headers["webhook-id"] as string;
  const webhookTimestamp = req.headers["webhook-timestamp"] as string;
  const webhookSignature = req.headers["webhook-signature"] as string;

  if (!webhookId || !webhookTimestamp || !webhookSignature) {
    logger.warn("Missing required Standard Webhook headers on Polar webhook.");
    return false;
  }

  const tsSeconds = Number(webhookTimestamp);
  if (!Number.isFinite(tsSeconds)) {
    logger.warn("Invalid webhook-timestamp header on Polar webhook.");
    return false;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > WEBHOOK_TIMESTAMP_TOLERANCE_SEC) {
    logger.warn("Stale webhook-timestamp on Polar webhook (> 5 minutes).");
    return false;
  }

  try {
    const secretStr = env.POLAR_WEBHOOK_SECRET.startsWith("whsec_")
      ? env.POLAR_WEBHOOK_SECRET.substring(6)
      : env.POLAR_WEBHOOK_SECRET;

    const bodyStr = Buffer.isBuffer(rawBody)
      ? rawBody.toString("utf-8")
      : String(rawBody);
    const toSign = `${webhookId}.${webhookTimestamp}.${bodyStr}`;

    // Standard Webhooks base64-decodes whsec_ secrets, while some setups use raw UTF-8
    const candidateKeys: (string | Buffer)[] = [secretStr];
    if (env.POLAR_WEBHOOK_SECRET.startsWith("whsec_")) {
      candidateKeys.unshift(Buffer.from(secretStr, "base64"));
    }

    const expectedSignatures: string[] = [];
    for (const key of candidateKeys) {
      expectedSignatures.push(
        crypto.createHmac("sha256", key).update(toSign).digest("base64"),
        crypto.createHmac("sha256", key).update(toSign).digest("hex"),
      );
    }

    const signatureParts = webhookSignature.split(" ").filter(Boolean);
    for (const part of signatureParts) {
      const commaIdx = part.indexOf(",");
      const actualSig = commaIdx !== -1 ? part.slice(commaIdx + 1) : part;
      for (const expected of expectedSignatures) {
        if (timingSafeEqualStr(actualSig, expected)) {
          return true;
        }
      }
    }

    return false;
  } catch (err) {
    logger.error("Error validating Polar webhook signature:", err);
    return false;
  }
}

export async function handleWebhook(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const rawBody = (req as any).rawBody || req.body;
    let event: any;

    if (typeof rawBody === "string") {
      event = JSON.parse(rawBody);
    } else if (Buffer.isBuffer(rawBody)) {
      event = JSON.parse(rawBody.toString("utf-8"));
    } else {
      event = rawBody;
    }

    if (!event || !event.type) {
      logger.warn(
        "Polar Webhook received with invalid structure or empty event.",
      );
      res.status(400).json({ error: "Invalid webhook payload structure." });
      return;
    }

    if (env.POLAR_WEBHOOK_SECRET || env.NODE_ENV === "production") {
      const isValid = verifyPolarWebhookSignature(req, rawBody);
      if (!isValid) {
        logger.error(
          "Invalid Polar Webhook HMAC signature. Rejecting unauthorized request.",
        );
        res.status(401).json({ error: "Invalid webhook signature." });
        return;
      }
    }

    const eventId =
      (typeof event.id === "string" && event.id) ||
      (req.headers["webhook-id"] as string) ||
      "";
    if (eventId && processedWebhookEvents.has(eventId)) {
      logger.info(`Polar Webhook duplicate event ignored: ${eventId}`);
      res.json({ received: true, duplicate: true, event: event.type });
      return;
    }

    logger.info(`📢 Polar Webhook received: [${event.type}]`);

    const data = event.data || {};
    const productId = data.productId || data.product_id || data.product?.id;
    const customerId = data.customerId || data.customer_id || data.customer?.id;
    const customerEmail =
      data.customer?.email ||
      data.customerEmail ||
      data.user?.email ||
      data.email;
    const metadata = data.metadata || data.custom_field_data || {};

    let merchantId = metadata.merchantId;
    let resolvedTier: PlanTier = "FREE";

    const isStarterOneTime =
      productId === env.POLAR_STARTER_ONETIME_PRODUCT_ID ||
      String(productId).includes("22a1c6b5");
    const isProOneTime =
      productId === env.POLAR_PRO_ONETIME_PRODUCT_ID ||
      String(productId).includes("51e49a61");
    const isStarterMonthly =
      productId === env.POLAR_STARTER_PRODUCT_ID ||
      String(productId).includes("eb079bce") ||
      String(productId).includes("4bbbaba8");
    const isProMonthly =
      productId === env.POLAR_PRO_PRODUCT_ID ||
      String(productId).includes("b97a3f4f") ||
      String(productId).includes("1ca781e4");

    const isOneTime =
      isStarterOneTime || isProOneTime || metadata.billingType === "onetime";

    if (isStarterOneTime || isStarterMonthly) {
      resolvedTier = "STARTER";
    } else if (isProOneTime || isProMonthly) {
      resolvedTier = "PRO";
    }

    switch (event.type) {
      case "subscription.created":
      case "subscription.active":
      case "subscription.updated":
      case "checkout.updated":
      case "order.created": {
        // Find merchant by ID or Email
        let merchant = merchantId
          ? await prisma.user.findUnique({ where: { id: merchantId } })
          : null;

        if (!merchant && customerEmail) {
          merchant = await prisma.user.findUnique({
            where: { email: customerEmail },
          });
        }

        if (merchant) {
          // If event is checkout.updated, verify status
          if (
            event.type === "checkout.updated" &&
            data.status &&
            data.status !== "succeeded" &&
            data.status !== "confirmed"
          ) {
            logger.info(
              `Checkout updated but status is ${data.status}, skipping activation.`,
            );
            break;
          }

          const targetTier =
            resolvedTier !== "FREE"
              ? resolvedTier
              : (metadata.tier as PlanTier) || "STARTER";
          const plan = getPlanConfig(targetTier);
          const creditsToAdd = targetTier === "PRO" ? 30000 : 10000;

          if (isOneTime) {
            // One-Time Top-Up Refill Pack
            await prisma.user.update({
              where: { id: merchant.id },
              data: {
                planTier: merchant.planTier === "PRO" ? "PRO" : targetTier,
                subscriptionStatus: "active",
                subscriptionStart: new Date(),
                stripeCustomerId: customerId || merchant.stripeCustomerId,
                rolloverCredits: { increment: creditsToAdd },
              },
            });

            clearPlanTierCache(merchant.id);
            logger.info(
              `🎉 Polar Webhook Success: One-Time Refill (+${creditsToAdd.toLocaleString()} credits) for Merchant [${merchant.email}]`,
            );
          } else {
            // Monthly Recurring Subscription
            const updateData: Record<string, any> = {
              planTier: targetTier,
              subscriptionStatus: "active",
              stripeCustomerId: customerId || merchant.stripeCustomerId,
              stripeSubscriptionId: data.id || merchant.stripeSubscriptionId,
            };
            if (event.type !== "subscription.updated" || !merchant.subscriptionStart) {
              updateData.subscriptionStart = new Date();
            }

            await prisma.user.update({
              where: { id: merchant.id },
              data: updateData,
            });

            clearPlanTierCache(merchant.id);
            logger.info(
              `🎉 Polar Webhook Success: Activated Monthly Tier [${targetTier}] for Merchant [${merchant.email}] (${plan.monthlyCredits.toLocaleString()} credits/mo with rollover)`,
            );
          }
        } else {
          logger.warn(
            `Polar Webhook: Could not find merchant for email: ${customerEmail} / merchantId: ${merchantId}`,
          );
        }
        break;
      }

      case "subscription.canceled":
      case "subscription.revoked": {
        let merchant = merchantId
          ? await prisma.user.findUnique({ where: { id: merchantId } })
          : null;

        if (!merchant && customerEmail) {
          merchant = await prisma.user.findUnique({
            where: { email: customerEmail },
          });
        }

        if (merchant) {
          await prisma.user.update({
            where: { id: merchant.id },
            data: {
              planTier: "FREE",
              subscriptionStatus: "canceled",
              stripeSubscriptionId: null,
              rolloverCredits: 0, // Rollover expires when paid subscription is canceled
            },
          });

          clearPlanTierCache(merchant.id);
          logger.info(
            `Polar Webhook: Subscription revoked for Merchant [${merchant.email}]. Downgraded to FREE.`,
          );
        }
        break;
      }

      default:
        logger.info(`Polar Webhook [${event.type}] processed.`);
        break;
    }

    if (eventId) {
      addToBoundedSet(processedWebhookEvents, eventId);
    }

    res.json({ received: true, event: event.type });
  } catch (error: any) {
    logger.error("Polar Webhook event processing error:", error);
    res
      .status(500)
      .json({ error: error.message || "Internal processing error." });
  }
}

export async function verifyCheckout(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const sessionId =
      typeof req.query.session_id === "string" ? req.query.session_id.trim() : "";
    const merchantId = req.merchant?.id!;

    if (!sessionId) {
      res.status(400).json({ error: "Checkout session_id is required." });
      return;
    }

    if (!polar) {
      res
        .status(500)
        .json({ error: "Polar billing system not configured on server." });
      return;
    }

    if (verifiedCheckoutSessions.has(sessionId)) {
      res.json({
        success: true,
        alreadyVerified: true,
      });
      return;
    }

    const checkout = await polar.checkouts.get({ id: sessionId });
    if (!checkout) {
      res.status(404).json({ error: "Checkout session not found." });
      return;
    }

    if (checkout.status !== "succeeded" && checkout.status !== "confirmed") {
      res.status(400).json({
        error: `Checkout session is not completed (status: ${checkout.status}).`,
      });
      return;
    }

    const checkoutMeta = (checkout.metadata || {}) as Record<string, any>;
    const metaMerchantId =
      typeof checkoutMeta.merchantId === "string" ? checkoutMeta.merchantId : "";
    const checkoutEmail = checkout.customerEmail || "";

    if (
      (metaMerchantId && metaMerchantId !== merchantId) ||
      (!metaMerchantId &&
        checkoutEmail &&
        req.merchant?.email &&
        checkoutEmail.toLowerCase() !== req.merchant.email.toLowerCase())
    ) {
      res
        .status(403)
        .json({ error: "Checkout session does not belong to this merchant." });
      return;
    }

    const metaTier =
      typeof checkoutMeta.tier === "string" ? checkoutMeta.tier : undefined;
    const queryTier =
      typeof req.query.tier === "string" ? req.query.tier : undefined;
    const candidateTier = metaTier || queryTier;

    if (candidateTier && ["STARTER", "PRO"].includes(candidateTier)) {
      const resolvedTier = candidateTier as PlanTier;
      const resolvedBillingType =
        checkoutMeta.billingType === "onetime" ||
        req.query.billingType === "onetime"
          ? "onetime"
          : "monthly";
      const isOneTime = resolvedBillingType === "onetime";
      const creditsToAdd = resolvedTier === "PRO" ? 30000 : 10000;

      const merchant = await prisma.user.findUnique({
        where: { id: merchantId },
      });

      if (merchant) {
        if (isOneTime) {
          await prisma.user.update({
            where: { id: merchantId },
            data: {
              subscriptionStatus: "active",
              planTier: merchant.planTier === "PRO" ? "PRO" : resolvedTier,
              rolloverCredits: { increment: creditsToAdd },
            },
          });
          logger.info(
            `Verified Polar One-Time checkout (+${creditsToAdd} credits) for merchant ${merchantId}`,
          );
        } else {
          await prisma.user.update({
            where: { id: merchantId },
            data: {
              subscriptionStatus: "active",
              planTier: resolvedTier,
              ...(merchant.subscriptionStart
                ? {}
                : { subscriptionStart: new Date() }),
            },
          });
          logger.info(
            `Verified Polar Monthly checkout for merchant ${merchantId} -> Tier: ${resolvedTier}`,
          );
        }

        clearPlanTierCache(merchantId);
      }

      addToBoundedSet(verifiedCheckoutSessions, sessionId);
      res.json({
        success: true,
        tier: resolvedTier,
        billingType: resolvedBillingType,
      });
      return;
    }

    addToBoundedSet(verifiedCheckoutSessions, sessionId);
    res.json({ success: true });
  } catch (error: any) {
    logger.error("Error verifying Polar checkout:", error);
    res
      .status(500)
      .json({ error: error.message || "Failed to verify checkout status." });
  }
}

export async function getInvoices(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;

    const merchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { id: true, stripeCustomerId: true },
    });

    if (!merchant || !polar) {
      res.json({ invoices: [] });
      return;
    }

    let orders: any[] = [];
    try {
      const pageIter = await polar.orders.list({
        externalCustomerId: merchant.id,
        limit: 20,
      });
      orders = pageIter.result?.items || [];
    } catch {}

    if (orders.length === 0 && merchant.stripeCustomerId) {
      try {
        const pageIter = await polar.orders.list({
          customerId: merchant.stripeCustomerId,
          limit: 20,
        });
        orders = pageIter.result?.items || [];
      } catch {}
    }

    const invoices = orders.map((order) => ({
      id: order.id,
      number:
        order.invoiceNumber ||
        order.receiptNumber ||
        `ORD-${String(order.id).slice(0, 8).toUpperCase()}`,
      amount: ((Number(order.totalAmount) || 0) / 100).toFixed(2),
      currency: String(order.currency || "USD").toUpperCase(),
      status: order.paid ? "paid" : String(order.status || "open"),
      dateFormatted: order.createdAt
        ? new Date(order.createdAt).toLocaleDateString()
        : "N/A",
      pdf: `/api/billing/invoices/${order.id}/download`,
    }));

    res.json({ invoices });
  } catch (error: any) {
    logger.error("Error fetching Polar invoices:", error);
    res.status(500).json({ error: "Failed to load invoices." });
  }
}

export async function downloadInvoice(
  req: DashboardAuthRequest,
  res: Response,
): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const invoiceId = String(req.params.invoiceId || "").trim();

    if (!invoiceId || !polar) {
      res.status(400).json({ error: "Invalid invoice request." });
      return;
    }

    const merchant = await prisma.user.findUnique({
      where: { id: merchantId },
      select: { id: true, stripeCustomerId: true },
    });

    if (!merchant) {
      res.status(401).json({ error: "Unauthorized." });
      return;
    }

    const order = await polar.orders.get({ id: invoiceId });
    const ownsOrder =
      order.customer?.externalId === merchant.id ||
      (merchant.stripeCustomerId &&
        order.customerId === merchant.stripeCustomerId);

    if (!ownsOrder) {
      res.status(403).json({ error: "Forbidden." });
      return;
    }

    if (!order.isInvoiceGenerated) {
      await polar.orders.generateInvoice({ id: invoiceId }).catch(() => {});
    }

    let downloadUrl = "";
    try {
      const inv = await polar.orders.invoice({ id: invoiceId });
      downloadUrl = inv?.url || "";
    } catch {
      const receipt = await polar.orders
        .receipt({ id: invoiceId })
        .catch(() => undefined);
      downloadUrl = receipt?.url || "";
    }

    if (!downloadUrl) {
      res.status(404).json({ error: "Invoice PDF is not available yet." });
      return;
    }

    res.json({ url: downloadUrl });
  } catch (error: any) {
    logger.error("Error downloading Polar invoice:", error);
    res.status(500).json({ error: "Failed to download invoice." });
  }
}
