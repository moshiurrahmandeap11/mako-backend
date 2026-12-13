import { Request, Response } from "express";
import { prisma } from "../../config/db";
import { sendNewsletterWelcomeEmail } from "../../utils/email";
import { logger } from "../../utils/logger";

/**
 * Public Newsletter / Email Subscription Controller
 * Allows any external website, landing page, or storefront to subscribe emails.
 */
export async function subscribeNewsletter(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const { email, name, source } = req.body;

    if (!email || typeof email !== "string") {
      res.status(400).json({
        success: false,
        error: "Email address is required.",
      });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (cleanEmail.length > 254 || !emailRegex.test(cleanEmail)) {
      res.status(400).json({
        success: false,
        error: "Please provide a valid email address.",
      });
      return;
    }

    if (name !== undefined && typeof name !== "string") {
      res.status(400).json({
        success: false,
        error: "Name must be a string.",
      });
      return;
    }

    if (source !== undefined && typeof source !== "string") {
      res.status(400).json({
        success: false,
        error: "Source must be a string.",
      });
      return;
    }

    // Check if subscriber already exists
    const existing = await (prisma as any).newsletterSubscriber.findUnique({
      where: { email: cleanEmail },
    });

    if (existing && existing.status === "SUBSCRIBED") {
      logger.info(
        `[Newsletter] Existing subscriber attempted resubscribe: ${cleanEmail}`,
      );
      res.status(200).json({
        success: true,
        alreadySubscribed: true,
        message: "You are already subscribed to Labto AI updates!",
        subscriber: {
          email: existing.email,
          status: existing.status,
          createdAt: existing.createdAt,
        },
      });
      return;
    }

    if (existing && existing.status === "UNSUBSCRIBED") {
      logger.info(
        `[Newsletter] Blocked silent re-subscribe attempt for unsubscribed email: ${cleanEmail}`,
      );
      res.status(409).json({
        success: false,
        error:
          "This email address has previously unsubscribed. Please contact support to re-subscribe.",
      });
      return;
    }

    const cleanSource = source ? source.trim().slice(0, 100) : "website";
    const cleanName = name ? name.trim().slice(0, 120) : undefined;

    // Create subscriber in database
    const subscriber = await (prisma as any).newsletterSubscriber.create({
      data: {
        email: cleanEmail,
        source: cleanSource || "website",
        status: "SUBSCRIBED",
      },
    });

    logger.info(
      `[Newsletter] New subscriber: ${cleanEmail} (Source: ${subscriber.source || "website"})`,
    );

    // Asynchronously dispatch welcome / confirmation email without blocking API response
    sendNewsletterWelcomeEmail({
      to: cleanEmail,
      name: cleanName,
    }).catch((emailErr) => {
      logger.error(
        `[Newsletter] Failed to dispatch welcome email to ${cleanEmail}:`,
        emailErr,
      );
    });

    res.status(200).json({
      success: true,
      alreadySubscribed: false,
      message:
        "Thank you for subscribing to Labto AI updates! A welcome confirmation email has been sent.",
      subscriber: {
        email: subscriber.email,
        status: subscriber.status,
        createdAt: subscriber.createdAt,
      },
    });
  } catch (error) {
    logger.error("[Newsletter] Subscription error:", error);
    res.status(500).json({
      success: false,
      error: "Failed to complete subscription. Please try again later.",
    });
  }
}
