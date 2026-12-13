import { Response } from 'express';
import { prisma } from '../../config/db';
import { logger } from '../../utils/logger';
import { DashboardAuthRequest } from '../../middleware/authenticateDashboard';
import { uploadImageToCloudinary } from '../../services/cloudinary.service';

const DEFAULT_GREETING_MESSAGE = 'Hi! How can I help you today?';
const HEX_COLOR_REGEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const ALLOWED_POSITIONS = new Set(['bottom-right', 'bottom-left', 'top-right', 'top-left']);
const IMAGE_DATA_URI_REGEX = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_AVATAR_DATA_URI_LENGTH = 7 * 1024 * 1024; // ~5MB raw image in base64

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function getConfig(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;

    let config = await prisma.widgetConfig.findUnique({ where: { merchantId } });

    if (!config) {
      config = await prisma.widgetConfig.create({
        data: {
          merchantId,
          primaryColor: '#1DBF73',
          headerBgColor: '#FFFFFF',
          headerTextColor: '#222325',
          launcherBgColor: '#1DBF73',
          launcherIconColor: '#FFFFFF',
          greetingMessage: DEFAULT_GREETING_MESSAGE,
          botName: 'AI Assistant',
          position: 'bottom-right',
          addToCartEnabled: true,
          botAvatarUrl: null,
          launcherPromptText: 'Ask with AI',
          showLauncherPrompt: true,
        },
      });
    }

    res.json({ config });
  } catch (error) {
    logger.error('Get Widget Config Error:', error);
    res.status(500).json({ error: 'Failed to fetch widget config.' });
  }
}

export async function updateConfig(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;

    const {
      primaryColor,
      headerBgColor,
      headerTextColor,
      launcherBgColor,
      launcherIconColor,
      greetingMessage,
      botName,
      position,
      addToCartEnabled,
      suggestionChips,
      botAvatarUrl,
      launcherPromptText,
      showLauncherPrompt,
    } = req.body;

    const colorFields: [string, unknown][] = [
      ['primaryColor', primaryColor],
      ['headerBgColor', headerBgColor],
      ['headerTextColor', headerTextColor],
      ['launcherBgColor', launcherBgColor],
      ['launcherIconColor', launcherIconColor],
    ];
    for (const [fieldName, value] of colorFields) {
      if (value !== undefined && (typeof value !== 'string' || !HEX_COLOR_REGEX.test(value))) {
        res.status(400).json({ error: `${fieldName} must be a valid hex color (e.g. #1DBF73).` });
        return;
      }
    }

    if (position !== undefined && (typeof position !== 'string' || !ALLOWED_POSITIONS.has(position))) {
      res.status(400).json({
        error: 'position must be one of: bottom-right, bottom-left, top-right, top-left.',
      });
      return;
    }

    if (botName !== undefined && typeof botName !== 'string') {
      res.status(400).json({ error: 'botName must be a string.' });
      return;
    }

    if (greetingMessage !== undefined && typeof greetingMessage !== 'string') {
      res.status(400).json({ error: 'greetingMessage must be a string.' });
      return;
    }

    if (
      suggestionChips !== undefined &&
      (!Array.isArray(suggestionChips) ||
        suggestionChips.length > 10 ||
        suggestionChips.some((chip) => typeof chip !== 'string'))
    ) {
      res.status(400).json({ error: 'suggestionChips must be an array of up to 10 strings.' });
      return;
    }

    if (botAvatarUrl !== undefined && botAvatarUrl !== null && (typeof botAvatarUrl !== 'string' || !isValidHttpUrl(botAvatarUrl))) {
      res.status(400).json({ error: 'botAvatarUrl must be a valid http or https URL.' });
      return;
    }

    if (
      launcherPromptText !== undefined &&
      (typeof launcherPromptText !== 'string' || launcherPromptText.trim().length > 60)
    ) {
      res.status(400).json({ error: 'launcherPromptText must be a string up to 60 characters.' });
      return;
    }

    const config = await prisma.widgetConfig.upsert({
      where: { merchantId },
      create: {
        merchantId,
        primaryColor: primaryColor || '#1DBF73',
        headerBgColor: headerBgColor || '#FFFFFF',
        headerTextColor: headerTextColor || '#222325',
        launcherBgColor: launcherBgColor || '#1DBF73',
        launcherIconColor: launcherIconColor || '#FFFFFF',
        greetingMessage: greetingMessage || DEFAULT_GREETING_MESSAGE,
        botName: botName || 'AI Assistant',
        position: position || 'bottom-right',
        addToCartEnabled: addToCartEnabled !== undefined ? Boolean(addToCartEnabled) : true,
        suggestionChips: suggestionChips !== undefined ? suggestionChips : ["Show me your portfolio projects", "What services do you provide?", "How can I contact you?"],
        botAvatarUrl: botAvatarUrl !== undefined ? botAvatarUrl : null,
        launcherPromptText: launcherPromptText !== undefined ? launcherPromptText.trim() || 'Ask with AI' : 'Ask with AI',
        showLauncherPrompt: showLauncherPrompt !== undefined ? Boolean(showLauncherPrompt) : true,
      },
      update: {
        ...(primaryColor !== undefined && { primaryColor }),
        ...(headerBgColor !== undefined && { headerBgColor }),
        ...(headerTextColor !== undefined && { headerTextColor }),
        ...(launcherBgColor !== undefined && { launcherBgColor }),
        ...(launcherIconColor !== undefined && { launcherIconColor }),
        ...(greetingMessage !== undefined && { greetingMessage }),
        ...(botName !== undefined && { botName }),
        ...(position !== undefined && { position }),
        ...(addToCartEnabled !== undefined && { addToCartEnabled: Boolean(addToCartEnabled) }),
        ...(suggestionChips !== undefined && { suggestionChips }),
        ...(botAvatarUrl !== undefined && { botAvatarUrl }),
        ...(launcherPromptText !== undefined && { launcherPromptText: launcherPromptText.trim() || 'Ask with AI' }),
        ...(showLauncherPrompt !== undefined && { showLauncherPrompt: Boolean(showLauncherPrompt) }),
      },
    });

    res.json({ message: 'Widget configuration updated successfully', config });
  } catch (error) {
    logger.error('Update Widget Config Error:', error);
    res.status(500).json({ error: 'Failed to update widget config.' });
  }
}

export async function uploadAvatar(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;
    const { image, url } = req.body;

    let avatarUrl = url;
    if (image !== undefined) {
      if (
        typeof image !== 'string' ||
        image.length > MAX_AVATAR_DATA_URI_LENGTH ||
        !IMAGE_DATA_URI_REGEX.test(image)
      ) {
        res.status(400).json({
          error: 'image must be a valid base64 data URI (png, jpeg, webp, or gif) under 5MB.',
        });
        return;
      }
      avatarUrl = await uploadImageToCloudinary(image, 'mako_avatars');
    } else if (url !== undefined) {
      if (typeof url !== 'string' || !isValidHttpUrl(url)) {
        res.status(400).json({ error: 'Avatar URL must use http:// or https://.' });
        return;
      }
    }

    if (!avatarUrl) {
      res.status(400).json({ error: 'Image data (base64) or URL is required.' });
      return;
    }

    const config = await prisma.widgetConfig.upsert({
      where: { merchantId },
      create: {
        merchantId,
        botAvatarUrl: avatarUrl,
      },
      update: {
        botAvatarUrl: avatarUrl,
      },
    });

    res.json({ message: 'Avatar uploaded successfully', avatarUrl, config });
  } catch (error: any) {
    logger.error('Upload Avatar Error:', error);
    res.status(500).json({ error: 'Failed to upload avatar image.' });
  }
}

export async function resetConfig(req: DashboardAuthRequest, res: Response): Promise<void> {
  try {
    const merchantId = req.merchant?.id!;

    const defaultConfig = {
      primaryColor: '#1DBF73',
      headerBgColor: '#FFFFFF',
      headerTextColor: '#222325',
      launcherBgColor: '#1DBF73',
      launcherIconColor: '#FFFFFF',
      greetingMessage: DEFAULT_GREETING_MESSAGE,
      botName: 'AI Assistant',
      position: 'bottom-right',
      addToCartEnabled: true,
      suggestionChips: ["Show me your portfolio projects", "What services do you provide?", "How can I contact you?"],
      botAvatarUrl: null,
      launcherPromptText: 'Ask with AI',
      showLauncherPrompt: true,
    };

    const config = await prisma.widgetConfig.upsert({
      where: { merchantId },
      create: {
        merchantId,
        ...defaultConfig,
      },
      update: defaultConfig,
    });

    res.json({ message: 'Widget configuration reset to default settings', config });
  } catch (error) {
    logger.error('Reset Widget Config Error:', error);
    res.status(500).json({ error: 'Failed to reset widget config.' });
  }
}
