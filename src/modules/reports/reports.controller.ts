import { Request, Response } from "express";
import { prisma } from "../../config/db";
import { uploadImageToCloudinary } from "../../services/cloudinary.service";
import { logger } from "../../utils/logger";

export async function submitBugReport(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const { title, description, imageUrl, userEmail } = req.body;

    if (typeof description !== "string" || description.trim().length < 5 || description.trim().length > 5000) {
      res.status(400).json({
        error:
          "Please provide a clear description of the bug (5–5000 characters).",
      });
      return;
    }

    if (title !== undefined && typeof title !== "string") {
      res.status(400).json({ error: "Title must be a string." });
      return;
    }
    const cleanTitle = title ? title.trim().slice(0, 200) : "Issue Reported";

    let cleanEmail: string | null = null;
    if (userEmail !== undefined && userEmail !== null && userEmail !== "") {
      if (typeof userEmail !== "string") {
        res.status(400).json({ error: "Email must be a string." });
        return;
      }
      cleanEmail = userEmail.trim().toLowerCase();
      if (cleanEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        res.status(400).json({ error: "Please provide a valid email address." });
        return;
      }
    }

    let finalImageUrl: string | null = null;
    if (imageUrl !== undefined && imageUrl !== null && imageUrl !== "") {
      if (typeof imageUrl !== "string") {
        res.status(400).json({ error: "imageUrl must be a string." });
        return;
      }
      const trimmedImage = imageUrl.trim();
      if (trimmedImage.startsWith("data:image")) {
        if (trimmedImage.length > 7 * 1024 * 1024) {
          res.status(413).json({ error: "Attached image exceeds maximum allowed size." });
          return;
        }
        try {
          finalImageUrl = await uploadImageToCloudinary(
            trimmedImage,
            "mako_bug_reports",
          );
        } catch (uploadErr) {
          logger.warn("Cloudinary Bug Image Upload Warning:", uploadErr);
          // Do not persist raw multi-MB base64 data URI in the database
          finalImageUrl = null;
        }
      } else {
        try {
          const parsedImg = new URL(trimmedImage);
          if (parsedImg.protocol === "http:" || parsedImg.protocol === "https:") {
            finalImageUrl = trimmedImage.slice(0, 2048);
          }
        } catch {
          res.status(400).json({ error: "Invalid imageUrl format." });
          return;
        }
      }
    }

    const bug = await (prisma as any).bugReport.create({
      data: {
        title: cleanTitle || "Issue Reported",
        description: description.trim(),
        imageUrl: finalImageUrl,
        userEmail: cleanEmail,
        status: "OPEN",
      },
    });

    logger.info(
      `[BugReport] New bug reported (ID: ${bug.id}, User: ${bug.userEmail || "Anonymous"})`,
    );

    res.status(201).json({
      success: true,
      message:
        "Bug report submitted successfully! Thank you for helping us improve Labto AI.",
      reportId: bug.id,
    });
  } catch (error) {
    logger.error("Submit Bug Report Error:", error);
    res
      .status(500)
      .json({ error: "Failed to submit bug report. Please try again." });
  }
}
