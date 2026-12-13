import { Response } from 'express';
import { prisma } from '../../config/db';
import { DashboardAuthRequest } from '../../middleware/authenticateDashboard';
import { logger } from '../../utils/logger';
import { generateSlug, calculateReadTime } from '../blog/blog.controller';

function sanitizeBlogHtml(html: string): string {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src|action|formaction|poster)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html):[^"']*\2/gi, '$1=$2#$2');
}

function validateSafeBlogUrl(raw: unknown, fieldName: string): { value: string | null; error?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { value: null };
  }
  if (typeof raw !== 'string') {
    return { value: null, error: `${fieldName} must be a string.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: null };
  }
  if (trimmed.startsWith('/')) {
    return { value: trimmed };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { value: null, error: `${fieldName} must use http://, https://, or a relative path.` };
    }
    return { value: trimmed };
  } catch {
    return { value: null, error: `${fieldName} must be a valid URL.` };
  }
}

function optionalTrimmedString(val: unknown): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === null) return null;
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed || null;
}

export async function getAdminBlogs(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const page = Math.max(1, parseInt(req.query.page as string, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string, 10) || 15));
    const skip = (page - 1) * limit;
    const status = req.query.status ? String(req.query.status).toUpperCase() : 'ALL';
    const search = req.query.search ? String(req.query.search).trim() : '';
    const category = req.query.category ? String(req.query.category).trim() : '';

    const where: any = {};

    if (status === 'PUBLISHED') {
      where.published = true;
    } else if (status === 'DRAFT') {
      where.published = false;
    }

    if (category && category !== 'ALL') {
      where.category = category;
    }

    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { slug: { contains: search, mode: 'insensitive' } },
        { excerpt: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [total, blogs, totalPublished, totalDrafts, totalViewsAgg] = await Promise.all([
      (prisma as any).blogPost.count({ where }),
      (prisma as any).blogPost.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
      }),
      (prisma as any).blogPost.count({ where: { published: true } }),
      (prisma as any).blogPost.count({ where: { published: false } }),
      (prisma as any).blogPost.aggregate({
        _sum: { views: true },
      }),
    ]);

    res.json({
      blogs,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      stats: {
        totalBlogs: totalPublished + totalDrafts,
        publishedCount: totalPublished,
        draftCount: totalDrafts,
        totalViews: totalViewsAgg._sum.views || 0,
      },
    });
  } catch (error) {
    logger.error('Admin Get Blogs Error:', error);
    res.status(500).json({ error: 'Failed to fetch admin blog posts.' });
  }
}

export async function getAdminBlogById(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const blog = await (prisma as any).blogPost.findUnique({
      where: { id },
    });

    if (!blog) {
      res.status(404).json({ error: 'Blog post not found.' });
      return;
    }

    res.json({ blog });
  } catch (error) {
    logger.error('Admin Get Blog By ID Error:', error);
    res.status(500).json({ error: 'Failed to fetch blog post.' });
  }
}

export async function createAdminBlog(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const {
      title,
      slug: customSlug,
      excerpt,
      content,
      coverImage,
      category,
      tags,
      authorName,
      authorRole,
      authorAvatar,
      published,
      metaTitle,
      metaDescription,
      metaKeywords,
      canonicalUrl,
      ogImage,
    } = req.body;

    if (typeof title !== 'string' || !title.trim() || typeof content !== 'string' || !content.trim()) {
      res.status(400).json({ error: 'Title and content must be non-empty strings.' });
      return;
    }

    if (customSlug !== undefined && customSlug !== null && typeof customSlug !== 'string') {
      res.status(400).json({ error: 'Slug must be a string.' });
      return;
    }

    const coverCheck = validateSafeBlogUrl(coverImage, 'coverImage');
    if (coverCheck.error) {
      res.status(400).json({ error: coverCheck.error });
      return;
    }
    const avatarCheck = validateSafeBlogUrl(authorAvatar, 'authorAvatar');
    if (avatarCheck.error) {
      res.status(400).json({ error: avatarCheck.error });
      return;
    }
    const canonicalCheck = validateSafeBlogUrl(canonicalUrl, 'canonicalUrl');
    if (canonicalCheck.error) {
      res.status(400).json({ error: canonicalCheck.error });
      return;
    }
    const ogCheck = validateSafeBlogUrl(ogImage, 'ogImage');
    if (ogCheck.error) {
      res.status(400).json({ error: ogCheck.error });
      return;
    }

    const sanitizedContent = sanitizeBlogHtml(content);

    // Auto-generate unique slug
    let baseSlug = customSlug ? generateSlug(customSlug) : generateSlug(title);
    if (!baseSlug) {
      baseSlug = 'blog-' + Date.now();
    }

    let finalSlug = baseSlug;
    let collisionCount = 1;
    while (await (prisma as any).blogPost.findUnique({ where: { slug: finalSlug } })) {
      finalSlug = baseSlug + '-' + collisionCount;
      collisionCount++;
    }

    const readTime = calculateReadTime(sanitizedContent);
    const isPublished = Boolean(published);

    const newBlog = await (prisma as any).blogPost.create({
      data: {
        title: title.trim(),
        slug: finalSlug,
        excerpt: optionalTrimmedString(excerpt) ?? null,
        content: sanitizedContent,
        coverImage: coverCheck.value,
        category: optionalTrimmedString(category) || 'AI & E-commerce',
        tags: Array.isArray(tags) ? tags.filter((t) => typeof t === 'string') : [],
        authorName: optionalTrimmedString(authorName) || 'Labto AI Team',
        authorRole: optionalTrimmedString(authorRole) || 'AI Research & Product',
        authorAvatar: avatarCheck.value,
        published: isPublished,
        publishedAt: isPublished ? new Date() : null,
        readTime,
        metaTitle: optionalTrimmedString(metaTitle) || title.trim(),
        metaDescription: optionalTrimmedString(metaDescription) ?? optionalTrimmedString(excerpt) ?? null,
        metaKeywords: optionalTrimmedString(metaKeywords) ?? null,
        canonicalUrl: canonicalCheck.value,
        ogImage: ogCheck.value ?? coverCheck.value,
      },
    });

    res.status(201).json({ success: true, blog: newBlog });
  } catch (error) {
    logger.error('Admin Create Blog Error:', error);
    res.status(500).json({ error: 'Failed to create blog post.' });
  }
}

export async function updateAdminBlog(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const existing = await (prisma as any).blogPost.findUnique({ where: { id } });

    if (!existing) {
      res.status(404).json({ error: 'Blog post not found.' });
      return;
    }

    const {
      title,
      slug: newSlug,
      excerpt,
      content,
      coverImage,
      category,
      tags,
      authorName,
      authorRole,
      authorAvatar,
      published,
      metaTitle,
      metaDescription,
      metaKeywords,
      canonicalUrl,
      ogImage,
    } = req.body;

    const data: any = {};

    if (title !== undefined) {
      if (typeof title !== 'string' || !title.trim()) {
        res.status(400).json({ error: 'Title must be a non-empty string.' });
        return;
      }
      data.title = title.trim();
    }
    if (excerpt !== undefined) {
      if (excerpt !== null && typeof excerpt !== 'string') {
        res.status(400).json({ error: 'Excerpt must be a string.' });
        return;
      }
      data.excerpt = optionalTrimmedString(excerpt) ?? null;
    }
    if (content !== undefined) {
      if (typeof content !== 'string' || !content.trim()) {
        res.status(400).json({ error: 'Content must be a non-empty string.' });
        return;
      }
      const sanitizedContent = sanitizeBlogHtml(content);
      data.content = sanitizedContent;
      data.readTime = calculateReadTime(sanitizedContent);
    }
    if (coverImage !== undefined) {
      const check = validateSafeBlogUrl(coverImage, 'coverImage');
      if (check.error) {
        res.status(400).json({ error: check.error });
        return;
      }
      data.coverImage = check.value;
    }
    if (category !== undefined) {
      if (category !== null && typeof category !== 'string') {
        res.status(400).json({ error: 'Category must be a string.' });
        return;
      }
      data.category = optionalTrimmedString(category) || 'AI & E-commerce';
    }
    if (tags !== undefined) {
      data.tags = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string') : [];
    }
    if (authorName !== undefined) {
      if (typeof authorName !== 'string' || !authorName.trim()) {
        res.status(400).json({ error: 'Author name must be a non-empty string.' });
        return;
      }
      data.authorName = authorName.trim();
    }
    if (authorRole !== undefined) {
      if (typeof authorRole !== 'string' || !authorRole.trim()) {
        res.status(400).json({ error: 'Author role must be a non-empty string.' });
        return;
      }
      data.authorRole = authorRole.trim();
    }
    if (authorAvatar !== undefined) {
      const check = validateSafeBlogUrl(authorAvatar, 'authorAvatar');
      if (check.error) {
        res.status(400).json({ error: check.error });
        return;
      }
      data.authorAvatar = check.value;
    }
    if (metaTitle !== undefined) {
      if (metaTitle !== null && typeof metaTitle !== 'string') {
        res.status(400).json({ error: 'metaTitle must be a string.' });
        return;
      }
      data.metaTitle = optionalTrimmedString(metaTitle) ?? null;
    }
    if (metaDescription !== undefined) {
      if (metaDescription !== null && typeof metaDescription !== 'string') {
        res.status(400).json({ error: 'metaDescription must be a string.' });
        return;
      }
      data.metaDescription = optionalTrimmedString(metaDescription) ?? null;
    }
    if (metaKeywords !== undefined) {
      if (metaKeywords !== null && typeof metaKeywords !== 'string') {
        res.status(400).json({ error: 'metaKeywords must be a string.' });
        return;
      }
      data.metaKeywords = optionalTrimmedString(metaKeywords) ?? null;
    }
    if (canonicalUrl !== undefined) {
      const check = validateSafeBlogUrl(canonicalUrl, 'canonicalUrl');
      if (check.error) {
        res.status(400).json({ error: check.error });
        return;
      }
      data.canonicalUrl = check.value;
    }
    if (ogImage !== undefined) {
      const check = validateSafeBlogUrl(ogImage, 'ogImage');
      if (check.error) {
        res.status(400).json({ error: check.error });
        return;
      }
      data.ogImage = check.value;
    }

    // Handle slug change
    if (newSlug !== undefined && newSlug !== existing.slug) {
      if (typeof newSlug !== 'string') {
        res.status(400).json({ error: 'Slug must be a string.' });
        return;
      }
      const cleanSlug = generateSlug(newSlug) || `blog-${Date.now()}`;
      const collision = await (prisma as any).blogPost.findFirst({
        where: { slug: cleanSlug, id: { not: id } },
      });
      if (collision) {
        res.status(400).json({ error: 'Slug already exists. Please choose a unique slug.' });
        return;
      }
      data.slug = cleanSlug;
    }

    // Handle publish state change
    if (published !== undefined) {
      const isPub = Boolean(published);
      data.published = isPub;
      if (isPub && !existing.publishedAt) {
        data.publishedAt = new Date();
      }
    }

    const updated = await (prisma as any).blogPost.update({
      where: { id },
      data,
    });

    res.json({ success: true, blog: updated });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      res.status(404).json({ error: 'Blog post not found.' });
      return;
    }
    logger.error('Admin Update Blog Error:', error);
    res.status(500).json({ error: 'Failed to update blog post.' });
  }
}

export async function toggleAdminBlogStatus(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    const existing = await (prisma as any).blogPost.findUnique({ where: { id } });

    if (!existing) {
      res.status(404).json({ error: 'Blog post not found.' });
      return;
    }

    const newStatus = !existing.published;
    const updated = await (prisma as any).blogPost.update({
      where: { id },
      data: {
        published: newStatus,
        publishedAt: newStatus && !existing.publishedAt ? new Date() : existing.publishedAt,
      },
    });

    res.json({ success: true, published: updated.published });
  } catch (error) {
    logger.error('Admin Toggle Blog Status Error:', error);
    res.status(500).json({ error: 'Failed to toggle blog status.' });
  }
}

export async function deleteAdminBlog(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const { id } = req.params;
    await (prisma as any).blogPost.delete({ where: { id } });
    res.json({ success: true, message: 'Blog post deleted successfully.' });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      res.status(404).json({ error: 'Blog post not found.' });
      return;
    }
    logger.error('Admin Delete Blog Error:', error);
    res.status(500).json({ error: 'Failed to delete blog post.' });
  }
}
