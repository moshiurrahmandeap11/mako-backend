import { keyRotator } from "../../../utils/keyRotator";
import { logger } from "../../../utils/logger";
import { searchProductsTool } from "../tools/searchProducts.tool";

export interface LlmExecutionResult {
  finalReply: string;
  estimatedTokens: number;
  thoughts: string[];
  retrievedProducts: any[];
}

type ProviderName = "openrouter" | "gemini" | "groq" | "claude";

const DEFAULT_PROVIDER_ORDER: ProviderName[] = [
  "openrouter",
  "gemini",
  "groq",
  "claude",
];

function getProviderOrder(preferredProvider?: string): ProviderName[] {
  const normalized = (preferredProvider || "").trim().toLowerCase();
  const mapped: ProviderName | undefined =
    normalized === "anthropic"
      ? "claude"
      : DEFAULT_PROVIDER_ORDER.includes(normalized as ProviderName)
        ? (normalized as ProviderName)
        : undefined;

  if (!mapped) return [...DEFAULT_PROVIDER_ORDER];
  return [mapped, ...DEFAULT_PROVIDER_ORDER.filter((p) => p !== mapped)];
}

function sanitizeHistoryText(content: string): string {
  let text = content || "";
  if (text.includes("data:image/")) {
    text = text
      .replace(
        /!\[Uploaded Image\]\(data:image\/[^)]+\)/g,
        "[Image Attached]",
      )
      .replace(
        /data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g,
        "[Image Attached]",
      );
  }
  return text;
}

function constructMessagesParam(
  conversationMessages: any[],
  userMessage: string,
  imageUrl?: string,
): any[] {
  const messagesParam: any[] = conversationMessages.map((m) => ({
    role: m.role === "user" ? ("user" as const) : ("assistant" as const),
    content: sanitizeHistoryText(m.content),
  }));

  const formattedUserText = userMessage
    ? `### User Input:\n${userMessage}`
    : `Please analyze this attached image.`;
  const userContent = imageUrl
    ? [
        { type: "text", text: formattedUserText },
        { type: "image_url", image_url: { url: imageUrl } },
      ]
    : formattedUserText;

  messagesParam.push({ role: "user", content: userContent as any });
  return messagesParam;
}

function constructAnthropicMessagesParam(
  conversationMessages: any[],
  userMessage: string,
  imageUrl?: string,
): any[] {
  const anthropicMessages: any[] = conversationMessages.map((m) => ({
    role: m.role === "user" ? ("user" as const) : ("assistant" as const),
    content: sanitizeHistoryText(m.content),
  }));

  const formattedUserText = userMessage
    ? `### User Input:\n${userMessage}`
    : `Please analyze this attached image.`;

  if (imageUrl) {
    const contentBlocks: any[] = [];
    const dataMatch = imageUrl.match(/^data:(image\/[^;]+);base64,(.+)$/);
    if (dataMatch) {
      contentBlocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: dataMatch[1],
          data: dataMatch[2],
        },
      });
    } else if (/^https?:\/\//i.test(imageUrl)) {
      contentBlocks.push({
        type: "image",
        source: {
          type: "url",
          url: imageUrl,
        },
      });
    }
    contentBlocks.push({ type: "text", text: formattedUserText });
    anthropicMessages.push({ role: "user" as const, content: contentBlocks });
  } else {
    anthropicMessages.push({
      role: "user" as const,
      content: formattedUserText,
    });
  }

  return anthropicMessages;
}

async function runFallbackSearch(
  merchantId: string,
  userMessage: string,
  botMode: string,
  template?: string,
): Promise<{ finalReply: string; retrievedProducts: any[] }> {
  const searchRes = await searchProductsTool(merchantId, userMessage, 5);
  let finalReply: string;
  if (searchRes.length > 0) {
    finalReply = `Here are some products matching "${userMessage}":`;
  } else if (botMode === "support" || template === "Customer Support") {
    finalReply = `I am here to assist with questions about our company, services, and projects.`;
  } else if (botMode === "sales") {
    finalReply = `Welcome! How can I assist you with our services and projects today?`;
  } else {
    finalReply = `Welcome! How can I help you explore our website today?`;
  }
  return { finalReply, retrievedProducts: searchRes };
}

export async function executeLlmCascade(
  merchantId: string,
  userMessage: string,
  systemPromptWithRag: string,
  conversationMessages: any[],
  imageUrl?: string,
  preferredProvider?: string,
  botMode: string = "shopping",
  template?: string,
): Promise<LlmExecutionResult> {
  const thoughts: string[] = [];
  let finalReply = "";
  let estimatedTokens = 0;
  let executionSuccess = false;
  let retrievedProducts: any[] = [];

  const providerOrder = getProviderOrder(preferredProvider);
  const messagesParam = constructMessagesParam(
    conversationMessages,
    userMessage,
    imageUrl,
  );
  const fullMessages = [
    { role: "system", content: systemPromptWithRag },
    ...messagesParam,
  ];

  for (const currentProvider of providerOrder) {
    if (executionSuccess) break;

    if (currentProvider === "openrouter" && keyRotator.hasOpenRouterKeys()) {
      try {
        const result = await keyRotator.executeOpenRouterCompletion(
          "meta-llama/llama-3.3-70b-instruct",
          fullMessages,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("OpenRouter provider pool failed, trying next:", error);
      }
    } else if (currentProvider === "gemini" && keyRotator.hasGeminiKeys()) {
      try {
        const result = await keyRotator.executeGeminiCompletion(
          "gemini-1.5-flash",
          fullMessages,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Gemini provider pool failed, trying next:", error);
      }
    } else if (currentProvider === "groq" && keyRotator.hasGroqKeys()) {
      try {
        const model = imageUrl
          ? "llama-3.2-11b-vision-preview"
          : "openai/gpt-oss-120b";
        const result = await keyRotator.executeGroqCompletion(
          model,
          fullMessages,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Groq provider pool failed, trying next:", error);
      }
    } else if (currentProvider === "claude" && keyRotator.hasAnthropicKeys()) {
      try {
        const anthropicMessages = constructAnthropicMessagesParam(
          conversationMessages,
          userMessage,
          imageUrl,
        );
        const result = await keyRotator.executeAnthropicCompletion(
          "claude-3-5-sonnet-20241022",
          systemPromptWithRag,
          anthropicMessages,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Anthropic provider pool failed, trying next:", error);
      }
    }
  }

  // Fallback to local DB text search when API calls fail or keys are missing
  if (!executionSuccess || !finalReply) {
    const fallback = await runFallbackSearch(
      merchantId,
      userMessage,
      botMode,
      template,
    );
    finalReply = fallback.finalReply;
    retrievedProducts = fallback.retrievedProducts;
  }

  return {
    finalReply,
    estimatedTokens,
    thoughts,
    retrievedProducts,
  };
}

/**
 * Executes LLM Provider Cascade in real-time streaming mode.
 */
export async function executeLlmCascadeStream(
  merchantId: string,
  userMessage: string,
  systemPromptWithRag: string,
  conversationMessages: any[],
  onToken: (token: string) => void,
  imageUrl?: string,
  preferredProvider?: string,
  botMode: string = "shopping",
  template?: string,
): Promise<LlmExecutionResult> {
  const thoughts: string[] = [];
  let finalReply = "";
  let estimatedTokens = 0;
  let executionSuccess = false;
  let retrievedProducts: any[] = [];

  const providerOrder = getProviderOrder(preferredProvider);
  const messagesParam = constructMessagesParam(
    conversationMessages,
    userMessage,
    imageUrl,
  );
  const fullMessages = [
    { role: "system", content: systemPromptWithRag },
    ...messagesParam,
  ];

  for (const currentProvider of providerOrder) {
    if (executionSuccess) break;

    if (currentProvider === "openrouter" && keyRotator.hasOpenRouterKeys()) {
      try {
        const result = await keyRotator.executeOpenRouterStream(
          "meta-llama/llama-3.3-70b-instruct",
          fullMessages,
          onToken,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("OpenRouter stream pool failed, trying next:", error);
      }
    } else if (currentProvider === "gemini" && keyRotator.hasGeminiKeys()) {
      try {
        const result = await keyRotator.executeGeminiStream(
          "gemini-1.5-flash",
          fullMessages,
          onToken,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Gemini stream pool failed, trying next:", error);
      }
    } else if (currentProvider === "groq" && keyRotator.hasGroqKeys()) {
      try {
        const model = imageUrl
          ? "llama-3.2-11b-vision-preview"
          : "openai/gpt-oss-120b";
        const result = await keyRotator.executeGroqStream(
          model,
          fullMessages,
          onToken,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Groq stream pool failed, trying next:", error);
      }
    } else if (currentProvider === "claude" && keyRotator.hasAnthropicKeys()) {
      try {
        const anthropicMessages = constructAnthropicMessagesParam(
          conversationMessages,
          userMessage,
          imageUrl,
        );
        const result = await keyRotator.executeAnthropicStream(
          "claude-3-5-sonnet-20241022",
          systemPromptWithRag,
          anthropicMessages,
          onToken,
          850,
        );
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        executionSuccess = true;
      } catch (error) {
        logger.error("Anthropic stream pool failed, trying next:", error);
      }
    }
  }

  // Fallback to local DB search
  if (!executionSuccess || !finalReply) {
    const fallback = await runFallbackSearch(
      merchantId,
      userMessage,
      botMode,
      template,
    );
    finalReply = fallback.finalReply;
    retrievedProducts = fallback.retrievedProducts;
    onToken(finalReply);
  }

  return {
    finalReply,
    estimatedTokens,
    thoughts,
    retrievedProducts,
  };
}
