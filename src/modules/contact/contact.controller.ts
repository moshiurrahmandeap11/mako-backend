import { Request, Response } from 'express';
import { prisma } from '../../config/db';
import { logger } from '../../utils/logger';

export async function submitContactInquiry(req: Request, res: Response): Promise<void> {
  try {
    const { name, email, subject, message } = req.body;

    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof message !== 'string' ||
      (subject !== undefined && typeof subject !== 'string')
    ) {
      res.status(400).json({ error: 'Name, email, and message must be valid strings.' });
      return;
    }

    const cleanName = name.trim();
    const cleanEmail = email.trim().toLowerCase();
    const cleanSubject = subject ? subject.trim() : 'General Inquiry';
    const cleanMessage = message.trim();

    if (!cleanName || !cleanEmail || !cleanMessage) {
      res.status(400).json({ error: 'Name, email, and message are required fields.' });
      return;
    }

    if (cleanName.length > 120 || cleanEmail.length > 254 || cleanSubject.length > 200 || cleanMessage.length < 5 || cleanMessage.length > 5000) {
      res.status(400).json({ error: 'One or more fields exceed allowed length limits (message must be 5–5000 characters).' });
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      res.status(400).json({ error: 'Please provide a valid email address.' });
      return;
    }

    const inquiry = await (prisma as any).contactInquiry.create({
      data: {
        name: cleanName,
        email: cleanEmail,
        subject: cleanSubject || 'General Inquiry',
        message: cleanMessage,
        status: 'NEW',
      },
    });

    logger.info(`[Contact] New inquiry received from ${inquiry.email} (ID: ${inquiry.id})`);

    res.status(201).json({
      success: true,
      message: 'Thank you! Your message has been received. Our team will get back to you shortly.',
      inquiryId: inquiry.id,
    });
  } catch (error) {
    logger.error('Submit Contact Inquiry Error:', error);
    res.status(500).json({ error: 'Failed to submit your message. Please try again later.' });
  }
}
