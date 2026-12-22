import { prisma } from "../../config/db";
import { logger } from "../../utils/logger";
import {
  assertSafeExternalUrl,
  decryptSecret,
} from "./integrationSecurity";

export interface StoreCredentials {
  accessToken?: string; // Shopify Admin API access token
  consumerKey?: string; // WooCommerce consumer key
  consumerSecret?: string; // WooCommerce consumer secret
}

export interface CustomActionParam {
  name: string;
  type: "string" | "number" | "boolean";
  description: string;
  required?: boolean;
}

const MAX_EXTERNAL_BODY_CHARS = 16000;
const EXTERNAL_TIMEOUT_MS = 8000;

function normalizeStoreBaseUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function normalizePhoneDigits(phone?: string): string {
  return String(phone || "").replace(/\D/g, "");
}

function matchesCustomerContact(
  orderEmail: string | undefined | null,
  orderPhones: Array<string | undefined | null>,
  providedEmail?: string,
  providedPhone?: string,
): boolean {
  const cleanProvidedEmail = String(providedEmail || "").trim().toLowerCase();
  const cleanOrderEmail = String(orderEmail || "").trim().toLowerCase();
  if (cleanProvidedEmail && cleanOrderEmail && cleanProvidedEmail === cleanOrderEmail) {
    return true;
  }

  const providedDigits = normalizePhoneDigits(providedPhone);
  if (providedDigits.length >= 6) {
    const providedSuffix = providedDigits.slice(-6);
    for (const rawPhone of orderPhones) {
      const orderDigits = normalizePhoneDigits(rawPhone || "");
      if (
        orderDigits.length >= 6 &&
        (orderDigits === providedDigits || orderDigits.endsWith(providedSuffix))
      ) {
        return true;
      }
    }
  }

  return false;
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
): Promise<{ status: number; ok: boolean; data: any; rawText: string }> {
  await assertSafeExternalUrl(url);
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(EXTERNAL_TIMEOUT_MS),
  });
  const text = (await res.text()).slice(0, MAX_EXTERNAL_BODY_CHARS);
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, ok: res.ok, data, rawText: text };
}

/**
 * Tests live connectivity for Shopify or WooCommerce read-only credentials.
 */
export async function testStoreConnection(
  platform: string,
  storeUrl: string,
  credentials: StoreCredentials,
): Promise<{ ok: boolean; message: string; shopName?: string }> {
  const baseUrl = normalizeStoreBaseUrl(storeUrl);
  await assertSafeExternalUrl(baseUrl);

  if (platform === "SHOPIFY") {
    if (!credentials.accessToken) {
      return { ok: false, message: "Shopify Admin Access Token is required." };
    }
    const url = `${baseUrl}/admin/api/2025-01/shop.json`;
    const res = await fetchJsonWithTimeout(url, {
      method: "GET",
      headers: {
        "X-Shopify-Access-Token": credentials.accessToken,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `Shopify API returned HTTP ${res.status}. Verify store URL and read_orders scope.`,
      };
    }
    return {
      ok: true,
      message: `Connected to Shopify store "${res.data?.shop?.name || baseUrl}".`,
      shopName: res.data?.shop?.name,
    };
  }

  if (platform === "WOOCOMMERCE") {
    if (!credentials.consumerKey || !credentials.consumerSecret) {
      return {
        ok: false,
        message: "WooCommerce Consumer Key and Consumer Secret are required.",
      };
    }
    const auth = Buffer.from(
      `${credentials.consumerKey}:${credentials.consumerSecret}`,
    ).toString("base64");
    const url = `${baseUrl}/wp-json/wc/v3/orders?per_page=1`;
    const res = await fetchJsonWithTimeout(url, {
      method: "GET",
      headers: {
        Authorization: `Basic ${auth}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `WooCommerce API returned HTTP ${res.status}. Verify REST API Read permissions.`,
      };
    }
    return {
      ok: true,
      message: `Connected to WooCommerce store at ${baseUrl}.`,
    };
  }

  return { ok: false, message: `Unsupported platform: ${platform}` };
}

/**
 * Looks up a customer order from the merchant's connected Shopify or WooCommerce store.
 */
export async function lookupStoreOrder(
  merchantId: string,
  orderNumber: string,
  customerEmail?: string,
  customerPhone?: string,
): Promise<Record<string, any>> {
  const integrations = await prisma.storeIntegration.findMany({
    where: { merchantId, isActive: true },
    orderBy: { updatedAt: "desc" },
  });

  if (integrations.length === 0) {
    return {
      found: false,
      error: "No active store order integration is configured for this website.",
    };
  }

  const integration = integrations[0];
  const cleanOrderNum = String(orderNumber || "").trim().replace(/^#/, "");
  if (!cleanOrderNum) {
    return {
      found: false,
      error: "Please provide a valid order number.",
    };
  }

  if (integration.requireVerification && !customerEmail && !customerPhone) {
    return {
      requiresVerification: true,
      message:
        "Please ask the customer for the email address or phone number used for this order before looking up or sharing order details.",
    };
  }

  let creds: StoreCredentials;
  try {
    creds = JSON.parse(decryptSecret(integration.encryptedCredentials));
  } catch (err) {
    logger.error("Failed to decrypt store credentials:", err);
    return { found: false, error: "Store integration credentials are invalid." };
  }

  const baseUrl = normalizeStoreBaseUrl(integration.storeUrl);

  if (integration.platform === "SHOPIFY") {
    const queryUrl = `${baseUrl}/admin/api/2025-01/orders.json?name=${encodeURIComponent(`#${cleanOrderNum}`)}&status=any`;
    const res = await fetchJsonWithTimeout(queryUrl, {
      method: "GET",
      headers: {
        "X-Shopify-Access-Token": creds.accessToken || "",
        Accept: "application/json",
      },
    });

    if (!res.ok) {
      return { found: false, error: `Store API error (HTTP ${res.status}).` };
    }

    const orders: any[] = Array.isArray(res.data?.orders) ? res.data.orders : [];
    const order = orders[0];
    if (!order) {
      return { found: false, message: `Order #${cleanOrderNum} was not found.` };
    }

    if (integration.requireVerification) {
      const verified = matchesCustomerContact(
        order.email || order.contact_email,
        [
          order.phone,
          order.billing_address?.phone,
          order.shipping_address?.phone,
        ],
        customerEmail,
        customerPhone,
      );
      if (!verified) {
        return {
          found: false,
          verificationFailed: true,
          message:
            "Order details could not be verified with the provided email or phone number.",
        };
      }
    }

    const fulfillments = Array.isArray(order.fulfillments) ? order.fulfillments : [];
    const tracking = fulfillments.flatMap((f: any) => ({
      company: f.tracking_company || null,
      number: f.tracking_number || null,
      url: f.tracking_url || null,
      status: f.shipment_status || f.status || null,
    }));

    return {
      found: true,
      platform: "SHOPIFY",
      orderNumber: order.name || `#${cleanOrderNum}`,
      financialStatus: order.financial_status,
      fulfillmentStatus: order.fulfillment_status || "unfulfilled",
      cancelledAt: order.cancelled_at || null,
      totalPrice: `${order.total_price} ${order.currency || ""}`.trim(),
      createdAt: order.created_at,
      tracking,
      items: (order.line_items || []).slice(0, 10).map((li: any) => ({
        title: li.title,
        quantity: li.quantity,
        variant: li.variant_title || undefined,
      })),
    };
  }

  if (integration.platform === "WOOCOMMERCE") {
    const auth = Buffer.from(
      `${creds.consumerKey || ""}:${creds.consumerSecret || ""}`,
    ).toString("base64");
    const headers = {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
    };

    let order: any = null;
    if (/^\d+$/.test(cleanOrderNum)) {
      const directRes = await fetchJsonWithTimeout(
        `${baseUrl}/wp-json/wc/v3/orders/${encodeURIComponent(cleanOrderNum)}`,
        { method: "GET", headers },
      );
      if (directRes.ok && directRes.data?.id) {
        order = directRes.data;
      }
    }

    if (!order) {
      const searchRes = await fetchJsonWithTimeout(
        `${baseUrl}/wp-json/wc/v3/orders?search=${encodeURIComponent(cleanOrderNum)}&per_page=5`,
        { method: "GET", headers },
      );
      if (searchRes.ok && Array.isArray(searchRes.data)) {
        order =
          searchRes.data.find(
            (o: any) =>
              String(o.number || o.id).replace(/^#/, "") === cleanOrderNum,
          ) || searchRes.data[0];
      }
    }

    if (!order) {
      return { found: false, message: `Order #${cleanOrderNum} was not found.` };
    }

    if (integration.requireVerification) {
      const verified = matchesCustomerContact(
        order.billing?.email,
        [order.billing?.phone, order.shipping?.phone],
        customerEmail,
        customerPhone,
      );
      if (!verified) {
        return {
          found: false,
          verificationFailed: true,
          message:
            "Order details could not be verified with the provided email or phone number.",
        };
      }
    }

    return {
      found: true,
      platform: "WOOCOMMERCE",
      orderNumber: `#${order.number || order.id}`,
      status: order.status,
      totalPrice: `${order.total} ${order.currency || ""}`.trim(),
      createdAt: order.date_created,
      paymentMethod: order.payment_method_title,
      items: (order.line_items || []).slice(0, 10).map((li: any) => ({
        title: li.name,
        quantity: li.quantity,
      })),
    };
  }

  return { found: false, error: "Unsupported store platform." };
}

function interpolateTemplate(
  template: string,
  args: Record<string, any>,
  urlEncode: boolean,
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
    const val = args[key] !== undefined && args[key] !== null ? String(args[key]) : "";
    return urlEncode ? encodeURIComponent(val) : val.replace(/["\\]/g, "\\$&");
  });
}

/**
 * Executes a merchant-defined Custom API Action (GET or POST) safely.
 */
export async function executeCustomApiAction(
  action: {
    id: string;
    name: string;
    method: string;
    endpointUrl: string;
    encryptedHeaders: string | null;
    bodyTemplate: string | null;
  },
  args: Record<string, any>,
): Promise<{ status: number; ok: boolean; data: any }> {
  const finalUrl = interpolateTemplate(action.endpointUrl, args, true);
  const method = action.method.toUpperCase() === "POST" ? "POST" : "GET";

  let headers: Record<string, string> = { Accept: "application/json" };
  if (action.encryptedHeaders) {
    try {
      const decrypted = JSON.parse(decryptSecret(action.encryptedHeaders));
      if (decrypted && typeof decrypted === "object") {
        headers = { ...headers, ...decrypted };
      }
    } catch (err) {
      logger.warn(`Failed to decrypt headers for custom action ${action.id}:`, err);
    }
  }

  let body: string | undefined;
  if (method === "POST") {
    if (action.bodyTemplate && action.bodyTemplate.trim()) {
      body = interpolateTemplate(action.bodyTemplate, args, false);
    } else {
      body = JSON.stringify(args || {});
    }
    if (!headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }
  }

  const res = await fetchJsonWithTimeout(finalUrl, {
    method,
    headers,
    body,
  });

  return {
    status: res.status,
    ok: res.ok,
    data: res.data,
  };
}
