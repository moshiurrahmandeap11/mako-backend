import { Response } from 'express';
import { prisma } from '../../config/db';
import { logger } from '../../utils/logger';
import { DashboardAuthRequest } from '../../middleware/authenticateDashboard';
import { getPlanConfig, getBillingPeriodStart, isUnlimitedCredits, CREDITS_PER_MESSAGE } from '../../config/pricing';

export async function getSummary(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const planTier = req.merchant?.planTier || 'FREE';
    const plan = getPlanConfig(planTier);

    const dbUser = await prisma.user.findUnique({
      where: { id: merchantId },
      select: {
        createdAt: true,
        subscriptionStart: true,
        rolloverCredits: true,
        extraCredits: true,
      },
    });

    const cycleStart = getBillingPeriodStart({
      planTier,
      createdAt: dbUser?.createdAt,
      subscriptionStart: dbUser?.subscriptionStart,
    });

    const [
      totalProducts,
      totalConversations,
      totalApiKeys,
      totalMessages,
      currentCycleMessages,
      totalUniqueVisitors,
      visitorCountriesRaw,
    ] = await Promise.all([
      prisma.product.count({ where: { merchantId } }),
      prisma.conversation.count({
        where: {
          merchantId,
          messages: {
            some: {},
          },
        },
      }),
      prisma.apiKey.count({ where: { merchantId, isActive: true } }),
      prisma.message.count({ where: { conversation: { merchantId } } }),
      prisma.message.count({
        where: {
          conversation: { merchantId },
          ...(cycleStart ? { createdAt: { gte: cycleStart } } : {}),
        },
      }),
      prisma.visitor.count({ where: { merchantId } }),
      prisma.visitor.groupBy({
        by: ['country', 'countryCode'],
        where: { merchantId },
        _count: { id: true },
        orderBy: { _count: { id: 'desc' } },
      }),
    ]);

    const regionNames =
      typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(['en'], { type: 'region' })
        : null;

    const countryBuckets = new Map<string, { country: string; countryCode: string; count: number }>();
    for (const v of visitorCountriesRaw) {
      const code = (v.countryCode || '').trim().toUpperCase();
      const rawCountry = (v.country || '').trim();
      const key = code || rawCountry.toUpperCase() || 'UNKNOWN';
      let displayCountry = rawCountry;
      if (code && regionNames) {
        try {
          displayCountry = regionNames.of(code) || rawCountry || code;
        } catch {
          displayCountry = rawCountry || code;
        }
      }
      const existing = countryBuckets.get(key);
      if (existing) {
        existing.count += v._count.id;
        if (displayCountry.length > existing.country.length) {
          existing.country = displayCountry;
        }
      } else {
        countryBuckets.set(key, {
          country: displayCountry || code || 'Unknown',
          countryCode: code || v.countryCode || 'XX',
          count: v._count.id,
        });
      }
    }

    const visitorCountries = Array.from(countryBuckets.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 6);

    const rolloverCredits = dbUser?.rolloverCredits || 0;
    const extraCredits = dbUser?.extraCredits || 0;
    const totalAllowedCredits = isUnlimitedCredits(plan.monthlyCredits)
      ? 999999999
      : plan.monthlyCredits + rolloverCredits + extraCredits;
    const creditsUsedThisCycle = (cycleStart ? currentCycleMessages : totalMessages) * CREDITS_PER_MESSAGE;
    const creditsRemaining = Math.max(0, totalAllowedCredits - creditsUsedThisCycle);

    res.json({
      summary: {
        totalProducts,
        totalConversations,
        totalApiKeys,
        totalMessages,
        currentMonthMessages: currentCycleMessages,
        totalUniqueVisitors,
        visitorCountries,
        planTier,
        credits: {
          planMonthlyGrant: plan.monthlyCredits,
          rolloverCredits,
          extraCredits,
          totalAllowedCredits,
          creditsUsedThisMonth: creditsUsedThisCycle,
          creditsRemaining,
          rolloverEnabled: plan.rolloverEnabled,
          creditsPerMessage: CREDITS_PER_MESSAGE,
        },
      },
    });
  } catch (error) {
    logger.error('Get Analytics Summary Error:', error);
    res.status(500).json({ error: 'Failed to fetch analytics summary.' });
  }
}

export async function listConversations(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const rawPage = parseInt((req.query.page as string) || '1', 10);
    const rawLimit = parseInt((req.query.limit as string) || '15', 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 15;
    const skip = (page - 1) * limit;

    const [conversations, total] = await Promise.all([
      prisma.conversation.findMany({
        where: {
          merchantId,
          messages: {
            some: {},
          },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          messages: {
            orderBy: { createdAt: 'asc' },
          },
        },
      }),
      prisma.conversation.count({
        where: {
          merchantId,
          messages: {
            some: {},
          },
        },
      }),
    ]);

    res.json({
      conversations,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    logger.error('List Conversations Error:', error);
    res.status(500).json({ error: 'Failed to fetch conversation logs.' });
  }
}

export async function exportConversationPdf(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const sessionId = String(req.params.sessionId || '');

    if (!sessionId) {
      res.status(400).json({ error: 'Session ID is required.' });
      return;
    }

    // Verify conversation belongs strictly to this merchant (Data Leak Prevention)
    const conversation = await (prisma.conversation as any).findFirst({
      where: {
        sessionId,
        merchantId,
      },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!conversation) {
      res.status(404).json({ error: 'Conversation session not found or unauthorized access.' });
      return;
    }

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ margin: 40, size: 'A4' });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="conversation_${sessionId.replace(/[^a-zA-Z0-9_-]/g, '')}.pdf"`
    );

    doc.pipe(res);

    // Title & Header
    doc.fillColor('#0f172a').fontSize(18).text('Labto AI Assistant - Session Transcript', { align: 'center' });
    doc.moveDown(0.3);
    doc.fillColor('#475569').fontSize(10).text(`Merchant Account: ${req.merchant?.name || 'Authorized Merchant'}`, { align: 'center' });
    doc.fillColor('#64748b').fontSize(9).text(`Session ID: ${sessionId}  |  Exported: ${new Date().toLocaleString()}`, { align: 'center' });
    doc.moveDown(0.8);

    // Divider Line
    doc.moveTo(40, doc.y).lineTo(555, doc.y).strokeColor('#cbd5e1').lineWidth(1).stroke();
    doc.moveDown(0.8);

    // Render Messages Feed
    if (!conversation.messages || conversation.messages.length === 0) {
      doc.fillColor('#94a3b8').fontSize(10).text('No messages recorded for this session.', { align: 'center' });
    } else {
      for (const msg of conversation.messages) {
        const isUser = msg.role === 'user';
        const roleLabel = isUser ? 'VISITOR' : 'AI ASSISTANT';
        const headerColor = isUser ? '#d97706' : '#0284c7';
        const timeStr = new Date(msg.createdAt).toLocaleString();

        doc.fillColor(headerColor).fontSize(10).text(`${roleLabel}  (${timeStr})`);
        doc.moveDown(0.2);

        // Sanitize ASCII/Latin text for standard PDFKit fonts
        const rawContent = msg.content || '';
        const cleanContent = rawContent
          .replace(/[^\x00-\x7F]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();

        doc.fillColor('#1e293b').fontSize(9.5).text(cleanContent || rawContent.substring(0, 100) || '[Attachment / Action]');
        doc.moveDown(0.6);
      }
    }

    doc.moveDown(1.5);
    doc.fillColor('#94a3b8').fontSize(8).text('Generated securely via Labto AI Analytics Engine. Confidentially exported for research.', { align: 'center' });

    doc.end();
  } catch (error) {
    logger.error('Export Conversation PDF Error:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to generate PDF export.' });
    }
  }
}
