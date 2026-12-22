import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import fs from "fs";
import path from "path";
import { connectDB } from "./config/db";
import { env } from "./config/env";
import { logger } from "./utils/logger";

import { toNodeHandler } from "better-auth/node";
import { auth } from "./config/auth";

import { initCronJobs } from "./jobs/cron";
import { adminRouter } from "./modules/admin/admin.routes";
import { blogRouter } from "./modules/blog/blog.routes";
import { getPublicPlatformSettings } from "./modules/admin/adminSettings.controller";
import analyticsRoutes from "./modules/analytics/analytics.routes";
import apiKeyRoutes from "./modules/apiKey/apiKey.routes";
import billingRoutes from "./modules/billing/billing.routes";
import widgetChatRoutes from "./modules/chat/chat.routes";
import { contactRouter } from "./modules/contact/contact.routes";
import knowledgeRoutes from "./modules/knowledge/knowledge.routes";
import integrationsRoutes from "./modules/integrations/integrations.routes";
import merchantRoutes from "./modules/merchant/merchant.routes";
import { newsletterRouter } from "./modules/newsletter/newsletter.routes";
import productRoutes from "./modules/product/product.routes";
import { reportsRouter } from "./modules/reports/reports.routes";
import widgetConfigRoutes from "./modules/widgetConfig/widgetConfig.routes";

const app = express();
app.set("trust proxy", 1);

// CORS Policy
const allowedDashboardOrigins = new Set(
  [
    env.FRONTEND_URL,
    "https://labtoai.com",
    "https://www.labtoai.com",
    "https://mako-frontend.vercel.app",
    "http://localhost:3000",
    "http://localhost:3005",
    "http://localhost:5173",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:3005",
    "http://127.0.0.1:5173",
  ]
    .filter(Boolean)
    .map((o) => o.replace(/\/+$/, "")),
);

function isAllowedDashboardOrigin(origin: string): boolean {
  const normalized = origin.replace(/\/+$/, "");
  if (allowedDashboardOrigins.has(normalized)) {
    return true;
  }
  if (
    env.NODE_ENV !== "production" &&
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)
  ) {
    return true;
  }
  return false;
}

const corsOptionsDelegate: cors.CorsOptionsDelegate<express.Request> = (
  req,
  callback,
) => {
  const isPublicWidgetRoute =
    req.path.startsWith("/api/widget") ||
    req.path === "/widget.js" ||
    req.path.startsWith("/public");

  if (isPublicWidgetRoute) {
    callback(null, {
      origin: "*",
      credentials: false,
      methods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Requested-With",
        "Accept",
        "Origin",
        "x-api-key",
        "X-API-KEY",
      ],
    });
    return;
  }

  callback(null, {
    origin: (origin, cb) => {
      if (!origin || isAllowedDashboardOrigin(origin)) {
        cb(null, true);
      } else {
        cb(null, false);
      }
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "Accept",
      "Origin",
      "x-api-key",
      "X-API-KEY",
    ],
    exposedHeaders: ["Content-Disposition"],
  });
};

app.use(cors(corsOptionsDelegate));
app.options("*", cors(corsOptionsDelegate) as any);

// Better Auth route handler (must be mounted before body parsers)
app.use("/api/auth", toNodeHandler(auth));

// Mount billing routes before express.json() to allow raw body verification for webhook
app.use("/api/billing", billingRoutes);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(cookieParser());

// Robust Static File Serving for widget.js
const publicPaths = [
  path.resolve(process.cwd(), "public"),
  path.resolve(__dirname, "../../public"),
  path.resolve(__dirname, "../public"),
];

let publicDir = publicPaths.find((p) => fs.existsSync(p)) || publicPaths[0];

app.use("/widget.js", (req, res, next) => {
  const widgetFilePath = path.join(publicDir, "widget.js");
  if (fs.existsSync(widgetFilePath)) {
    res.setHeader("Content-Type", "application/javascript");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.sendFile(widgetFilePath);
  } else {
    next();
  }
});
app.use("/public", express.static(publicDir));

// Health Check
app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "Labto AI Widget API",
    timestamp: new Date().toISOString(),
  });
});

// Register API Routes
app.use("/api/merchant", merchantRoutes);
app.use("/api/keys", apiKeyRoutes);
app.use("/api/products", productRoutes);
app.use("/api/widget-config", widgetConfigRoutes);
app.use("/api/widget", widgetChatRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/knowledge", knowledgeRoutes);
app.use("/api/integrations", integrationsRoutes);
app.use("/api/contact", contactRouter);
app.use("/api/subscribe", newsletterRouter);
app.use("/api/newsletter", newsletterRouter);
app.use("/api/reports", reportsRouter);
app.use("/api/admin", adminRouter);
app.use("/api/blog", blogRouter);
app.get("/api/settings/public", getPublicPlatformSettings);

// Global Error Handler
app.use(
  (
    err: any,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    logger.error("Unhandled Server Error:", err);
    res.status(500).json({ error: "Internal server error." });
  },
);

const PORT = env.PORT || 4000;

async function startServer() {
  await connectDB();
  initCronJobs();
  app.listen(PORT, () => {
    logger.info(`🚀 Backend Express API listening on port ${PORT}`);
    logger.info(
      `📦 Widget static bundle available at http://localhost:${PORT}/widget.js`,
    );
  });
}

startServer();
