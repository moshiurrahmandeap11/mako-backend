import {
  keyRotator,
  LlmCompletionResult,
  LlmToolCall,
  LlmToolDefinition,
} from "../../../utils/keyRotator";
import { env } from "../../../config/env";
import { logger } from "../../../utils/logger";
import { redactPII } from "../guards/chatGuards";
import {
  countProductsTool,
  filterProductsTool,
} from "../tools/catalogTools.tool";
import { getProductDetailsTool } from "../tools/getProductDetails.tool";
import { searchKnowledgeTool } from "../tools/searchKnowledge.tool";
import { searchProductsTool } from "../tools/searchProducts.tool";
import {
  CustomActionParam,
  executeCustomApiAction,
  lookupStoreOrder,
} from "../../integrations/integrationExecutor";

export interface LlmSourceItem {
  title: string;
  url: string;
  type: "product" | "knowledge" | "web";
}

export interface LlmExecutionResult {
  finalReply: string;
  estimatedTokens: number;
  thoughts: string[];
  retrievedProducts: any[];
  sources: LlmSourceItem[];
  usedExternalTool?: boolean;
}

export interface CustomActionToolRecord {
  id: string;
  name: string;
  slug: string;
  description: string;
  method: string;
  endpointUrl: string;
  encryptedHeaders: string | null;
  bodyTemplate: string | null;
  parameters: any;
}

export interface MerchantToolOptions {
  hasStoreProducts?: boolean;
  hasOrderLookup?: boolean;
  customActions?: CustomActionToolRecord[];
}

type ProviderName = "openai" | "openrouter" | "gemini" | "groq" | "claude";

const DEFAULT_PROVIDER_ORDER: ProviderName[] = [
  "openai",
  "gemini",
  "openrouter",
  "groq",
  "claude",
];

const MAX_TOOL_ROUNDS = 3;

const SEARCH_KNOWLEDGE_TOOL: LlmToolDefinition = {
  name: "search_knowledge",
  description:
    "Search website knowledge base, policies, FAQs, services, and portfolio pages.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Search query." },
      maxResults: {
        type: "number",
        description: "Max number of knowledge chunks (default 5).",
      },
    },
    required: ["query"],
  },
};

const STORE_PRODUCT_TOOLS: LlmToolDefinition[] = [
  {
    name: "count_products",
    description:
      "Count exact number of store catalog products, optionally filtered by stock or category.",
    parameters: {
      type: "object",
      properties: {
        inStockOnly: {
          type: "boolean",
          description: "True for in-stock only; false for out-of-stock.",
        },
        category: {
          type: "string",
          description: "Optional category name filter.",
        },
      },
    },
  },
  {
    name: "filter_products",
    description:
      "Filter and sort store products by price, category, stock, or keyword.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search keyword." },
        minPrice: { type: "number", description: "Minimum product price." },
        maxPrice: { type: "number", description: "Maximum product price." },
        category: { type: "string", description: "Category name filter." },
        inStockOnly: {
          type: "boolean",
          description: "Filter by in-stock availability.",
        },
        sortBy: {
          type: "string",
          enum: ["price_asc", "price_desc", "newest", "title_asc"],
          description: "Sort order for matching products.",
        },
        limit: {
          type: "number",
          description: "Max products to return (1-20, default 8).",
        },
      },
    },
  },
  {
    name: "get_product_details",
    description:
      "Fetch full details, price, stock, options, and variants for a product by ID or title.",
    parameters: {
      type: "object",
      properties: {
        productIdOrTitle: {
          type: "string",
          description: "Product ID, externalId, or product title.",
        },
      },
      required: ["productIdOrTitle"],
    },
  },
  {
    name: "search_products",
    description:
      "Semantic and keyword search across the merchant product catalog.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query." },
        maxResults: {
          type: "number",
          description: "Max number of results (default 5).",
        },
      },
      required: ["query"],
    },
  },
];

const LOOKUP_ORDER_TOOL: LlmToolDefinition = {
  name: "lookup_order_status",
  description:
    "Look up live customer order status, fulfillment, and tracking details from the connected store. Always pass customerEmail or customerPhone if provided.",
  parameters: {
    type: "object",
    properties: {
      orderNumber: {
        type: "string",
        description: "Order number or ID (e.g. '#1042' or '1042').",
      },
      customerEmail: {
        type: "string",
        description: "Customer email address used for verification.",
      },
      customerPhone: {
        type: "string",
        description: "Customer phone number used for verification.",
      },
    },
    required: ["orderNumber"],
  },
};

function customActionToToolDefinition(
  action: CustomActionToolRecord,
): LlmToolDefinition {
  const paramsList: CustomActionParam[] = Array.isArray(action.parameters)
    ? action.parameters
    : [];
  const properties: Record<string, any> = {};
  const required: string[] = [];

  for (const p of paramsList) {
    if (!p?.name) continue;
    properties[p.name] = {
      type: p.type === "number" || p.type === "boolean" ? p.type : "string",
      description: p.description || p.name,
    };
    if (p.required) {
      required.push(p.name);
    }
  }

  return {
    name: `custom_action_${action.slug}`,
    description: `${action.name}: ${action.description}`,
    parameters: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
  };
}

export const READ_ONLY_TOOLS: LlmToolDefinition[] = [
  ...STORE_PRODUCT_TOOLS,
  SEARCH_KNOWLEDGE_TOOL,
];

export function getToolsForMerchant(
  hasStoreProducts: boolean,
  hasOrderLookup: boolean = false,
  customActions: CustomActionToolRecord[] = [],
): LlmToolDefinition[] {
  const tools: LlmToolDefinition[] = hasStoreProducts
    ? [...READ_ONLY_TOOLS]
    : [SEARCH_KNOWLEDGE_TOOL];

  if (hasOrderLookup) {
    tools.push(LOOKUP_ORDER_TOOL);
  }
  for (const action of customActions) {
    tools.push(customActionToToolDefinition(action));
  }
  return tools;
}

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
  return redactPII(text);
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

  const safeUserMessage = redactPII(userMessage);
  const formattedUserText = safeUserMessage
    ? `### User Input:\n${safeUserMessage}`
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

function toAnthropicMessages(
  loopMessages: any[],
  imageUrl?: string,
): any[] {
  const anthropicMessages: any[] = [];
  const lastUserIdx = loopMessages.reduce(
    (acc, m, idx) => (m.role === "user" ? idx : acc),
    -1,
  );

  for (let idx = 0; idx < loopMessages.length; idx++) {
    const m = loopMessages[idx];
    if (m.role === "system") continue;

    if (m.role === "user") {
      let text = "";
      if (typeof m.content === "string") {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        const textPart = m.content.find((p: any) => p?.type === "text");
        text = textPart?.text || "Please analyze this attached image.";
      }

      if (idx === lastUserIdx && imageUrl) {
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
            source: { type: "url", url: imageUrl },
          });
        }
        contentBlocks.push({ type: "text", text });
        anthropicMessages.push({ role: "user", content: contentBlocks });
      } else {
        anthropicMessages.push({ role: "user", content: text });
      }
    } else if (m.role === "assistant") {
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        const blocks: any[] = [];
        if (m.content) blocks.push({ type: "text", text: String(m.content) });
        for (const tc of m.tool_calls) {
          let inputObj = {};
          try {
            inputObj =
              typeof tc.function?.arguments === "string"
                ? JSON.parse(tc.function.arguments)
                : tc.function?.arguments || {};
          } catch {}
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function?.name || tc.name,
            input: inputObj,
          });
        }
        anthropicMessages.push({ role: "assistant", content: blocks });
      } else {
        anthropicMessages.push({
          role: "assistant",
          content: String(m.content || ""),
        });
      }
    } else if (m.role === "tool") {
      const toolResultBlock = {
        type: "tool_result",
        tool_use_id: m.tool_call_id,
        content: String(m.content || ""),
      };
      const prev = anthropicMessages[anthropicMessages.length - 1];
      if (
        prev &&
        prev.role === "user" &&
        Array.isArray(prev.content) &&
        prev.content[0]?.type === "tool_result"
      ) {
        prev.content.push(toolResultBlock);
      } else {
        anthropicMessages.push({ role: "user", content: [toolResultBlock] });
      }
    }
  }

  return anthropicMessages;
}

async function executeReadOnlyTool(
  merchantId: string,
  call: LlmToolCall,
  collectedProducts: any[],
  collectedSources: LlmSourceItem[],
  targetDomain?: string,
  customActions: CustomActionToolRecord[] = [],
  markExternalToolUsed?: () => void,
): Promise<string> {
  const args = call.arguments || {};
  try {
    if (call.name === "lookup_order_status") {
      markExternalToolUsed?.();
      const res = await lookupStoreOrder(
        merchantId,
        String(args.orderNumber || ""),
        typeof args.customerEmail === "string" ? args.customerEmail : undefined,
        typeof args.customerPhone === "string" ? args.customerPhone : undefined,
      );
      return JSON.stringify(res);
    }

    if (call.name.startsWith("custom_action_")) {
      markExternalToolUsed?.();
      const targetSlug = call.name.replace(/^custom_action_/, "");
      const action = customActions.find((a) => a.slug === targetSlug);
      if (!action) {
        return JSON.stringify({ error: `Custom action ${targetSlug} not found` });
      }
      const res = await executeCustomApiAction(action, args);
      return JSON.stringify(res);
    }

    if (call.name === "count_products") {
      const res = await countProductsTool(
        merchantId,
        typeof args.inStockOnly === "boolean" ? args.inStockOnly : undefined,
        typeof args.category === "string" ? args.category : undefined,
        targetDomain,
      );
      return JSON.stringify(res);
    }

    if (call.name === "filter_products") {
      const items = await filterProductsTool(
        merchantId,
        {
          query: typeof args.query === "string" ? args.query : undefined,
          minPrice: typeof args.minPrice === "number" ? args.minPrice : undefined,
          maxPrice: typeof args.maxPrice === "number" ? args.maxPrice : undefined,
          category: typeof args.category === "string" ? args.category : undefined,
          inStockOnly:
            typeof args.inStockOnly === "boolean" ? args.inStockOnly : undefined,
          sortBy: args.sortBy,
          limit: typeof args.limit === "number" ? args.limit : 8,
        },
        targetDomain,
      );
      for (const p of items) {
        if (!collectedProducts.some((x) => x.id === p.id)) {
          collectedProducts.push(p);
        }
        if (p.productUrl) {
          collectedSources.push({
            title: p.title,
            url: p.productUrl,
            type: "product",
          });
        }
      }
      return JSON.stringify(items);
    }

    if (call.name === "get_product_details") {
      const product = await getProductDetailsTool(
        merchantId,
        String(args.productIdOrTitle || ""),
        targetDomain,
      );
      if (product) {
        if (!collectedProducts.some((x) => x.id === product.id)) {
          collectedProducts.push(product);
        }
        if (product.productUrl) {
          collectedSources.push({
            title: product.title,
            url: product.productUrl,
            type: "product",
          });
        }
      }
      return JSON.stringify(product || { error: "Product not found" });
    }

    if (call.name === "search_products") {
      const items = await searchProductsTool(
        merchantId,
        String(args.query || ""),
        typeof args.maxResults === "number"
          ? Math.min(Math.max(args.maxResults, 1), 12)
          : 5,
        targetDomain,
      );
      for (const p of items) {
        if (!collectedProducts.some((x) => x.id === p.id)) {
          collectedProducts.push(p);
        }
        if (p.productUrl) {
          collectedSources.push({
            title: p.title,
            url: p.productUrl,
            type: "product",
          });
        }
      }
      return JSON.stringify(items);
    }

    if (call.name === "search_knowledge") {
      const chunks = await searchKnowledgeTool(
        merchantId,
        String(args.query || ""),
        typeof args.maxResults === "number"
          ? Math.min(Math.max(args.maxResults, 1), 10)
          : 5,
        targetDomain,
      );
      for (const c of chunks) {
        if (c.url) {
          collectedSources.push({
            title: c.url,
            url: c.url,
            type: "knowledge",
          });
        }
      }
      return JSON.stringify(chunks);
    }

    return JSON.stringify({ error: `Unknown tool: ${call.name}` });
  } catch (err) {
    logger.warn(`Read-only tool ${call.name} execution error:`, err);
    return JSON.stringify({ error: "Tool execution failed" });
  }
}

async function runProviderToolLoop(
  provider: ProviderName,
  merchantId: string,
  systemPromptWithRag: string,
  initialMessages: any[],
  imageUrl: string | undefined,
  onToken?: (token: string) => void,
  toolOptions: MerchantToolOptions = { hasStoreProducts: true },
  targetDomain?: string,
): Promise<{
  content: string;
  tokensUsed: number;
  retrievedProducts: any[];
  sources: LlmSourceItem[];
  usedExternalTool: boolean;
}> {
  const loopMessages = [...initialMessages];
  let totalTokens = 0;
  let usedExternalTool = false;
  const collectedProducts: any[] = [];
  const collectedSources: LlmSourceItem[] = [];
  const customActions = toolOptions.customActions || [];
  const merchantTools = getToolsForMerchant(
    toolOptions.hasStoreProducts !== false,
    Boolean(toolOptions.hasOrderLookup),
    customActions,
  );

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const allowTools = round < MAX_TOOL_ROUNDS ? merchantTools : undefined;
    let res: LlmCompletionResult;

    if (provider === "openai") {
      res = onToken
        ? await keyRotator.executeOpenAIStream(
            env.OPENAI_MODEL,
            loopMessages,
            onToken,
            850,
            allowTools,
          )
        : await keyRotator.executeOpenAICompletion(
            env.OPENAI_MODEL,
            loopMessages,
            850,
            allowTools,
          );
    } else if (provider === "openrouter") {
      res = onToken
        ? await keyRotator.executeOpenRouterStream(
            "meta-llama/llama-3.3-70b-instruct",
            loopMessages,
            onToken,
            850,
            allowTools,
          )
        : await keyRotator.executeOpenRouterCompletion(
            "meta-llama/llama-3.3-70b-instruct",
            loopMessages,
            850,
            allowTools,
          );
    } else if (provider === "gemini") {
      res = onToken
        ? await keyRotator.executeGeminiStream(
            "gemini-3.5-flash-lite",
            loopMessages,
            onToken,
            850,
            allowTools,
          )
        : await keyRotator.executeGeminiCompletion(
            "gemini-3.5-flash-lite",
            loopMessages,
            850,
            allowTools,
          );
    } else if (provider === "groq") {
      const model = imageUrl
        ? "llama-3.2-11b-vision-preview"
        : "openai/gpt-oss-120b";
      res = onToken
        ? await keyRotator.executeGroqStream(
            model,
            loopMessages,
            onToken,
            850,
            allowTools,
          )
        : await keyRotator.executeGroqCompletion(
            model,
            loopMessages,
            850,
            allowTools,
          );
    } else {
      const anthropicMsgs = toAnthropicMessages(loopMessages, imageUrl);
      res = onToken
        ? await keyRotator.executeAnthropicStream(
            "claude-3-5-sonnet-20241022",
            systemPromptWithRag,
            anthropicMsgs,
            onToken,
            850,
            allowTools,
          )
        : await keyRotator.executeAnthropicCompletion(
            "claude-3-5-sonnet-20241022",
            systemPromptWithRag,
            anthropicMsgs,
            850,
            allowTools,
          );
    }

    totalTokens += res.tokensUsed || 0;

    if (!res.toolCalls || res.toolCalls.length === 0) {
      return {
        content: res.content,
        tokensUsed: totalTokens,
        retrievedProducts: collectedProducts,
        sources: collectedSources,
        usedExternalTool,
      };
    }

    loopMessages.push({
      role: "assistant",
      content: res.content || null,
      tool_calls: res.toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        function: {
          name: tc.name,
          arguments: JSON.stringify(tc.arguments || {}),
        },
      })),
    });

    for (const call of res.toolCalls) {
      const toolOutput = await executeReadOnlyTool(
        merchantId,
        call,
        collectedProducts,
        collectedSources,
        targetDomain,
        customActions,
        () => {
          usedExternalTool = true;
        },
      );
      loopMessages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.name,
        content: toolOutput,
      });
    }
  }

  return {
    content: "",
    tokensUsed: totalTokens,
    retrievedProducts: collectedProducts,
    sources: collectedSources,
    usedExternalTool,
  };
}

function hasProviderKeys(provider: ProviderName): boolean {
  if (provider === "openai") return keyRotator.hasOpenAIKeys();
  if (provider === "openrouter") return keyRotator.hasOpenRouterKeys();
  if (provider === "gemini") return keyRotator.hasGeminiKeys();
  if (provider === "groq") return keyRotator.hasGroqKeys();
  return keyRotator.hasAnthropicKeys();
}

async function runFallbackSearch(
  merchantId: string,
  userMessage: string,
  botMode: string,
  template?: string,
  targetDomain?: string,
): Promise<{ finalReply: string; retrievedProducts: any[] }> {
  const searchRes = await searchProductsTool(
    merchantId,
    userMessage,
    5,
    targetDomain,
  );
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
  toolOptions: MerchantToolOptions = { hasStoreProducts: true },
  targetDomain?: string,
): Promise<LlmExecutionResult> {
  const thoughts: string[] = [];
  let finalReply = "";
  let estimatedTokens = 0;
  let executionSuccess = false;
  let retrievedProducts: any[] = [];
  let sources: LlmSourceItem[] = [];
  let usedExternalTool = false;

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
    if (!hasProviderKeys(currentProvider)) continue;

    try {
      const result = await runProviderToolLoop(
        currentProvider,
        merchantId,
        systemPromptWithRag,
        fullMessages,
        imageUrl,
        undefined,
        toolOptions,
        targetDomain,
      );
      if (result.content) {
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        retrievedProducts = result.retrievedProducts;
        sources = result.sources;
        usedExternalTool = result.usedExternalTool;
        executionSuccess = true;
      }
    } catch (error) {
      logger.error(`${currentProvider} provider pool failed, trying next:`, error);
    }
  }

  if (!executionSuccess || !finalReply) {
    const fallback = await runFallbackSearch(
      merchantId,
      userMessage,
      botMode,
      template,
      targetDomain,
    );
    finalReply = fallback.finalReply;
    retrievedProducts = fallback.retrievedProducts;
  }

  return {
    finalReply,
    estimatedTokens,
    thoughts,
    retrievedProducts,
    sources,
    usedExternalTool,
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
  toolOptions: MerchantToolOptions = { hasStoreProducts: true },
  targetDomain?: string,
): Promise<LlmExecutionResult> {
  const thoughts: string[] = [];
  let finalReply = "";
  let estimatedTokens = 0;
  let executionSuccess = false;
  let retrievedProducts: any[] = [];
  let sources: LlmSourceItem[] = [];
  let usedExternalTool = false;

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
    if (!hasProviderKeys(currentProvider)) continue;

    try {
      const result = await runProviderToolLoop(
        currentProvider,
        merchantId,
        systemPromptWithRag,
        fullMessages,
        imageUrl,
        onToken,
        toolOptions,
        targetDomain,
      );
      if (result.content) {
        finalReply = result.content;
        estimatedTokens = result.tokensUsed;
        retrievedProducts = result.retrievedProducts;
        sources = result.sources;
        usedExternalTool = result.usedExternalTool;
        executionSuccess = true;
      }
    } catch (error) {
      logger.error(
        `${currentProvider} stream pool failed, trying next:`,
        error,
      );
    }
  }

  if (!executionSuccess || !finalReply) {
    const fallback = await runFallbackSearch(
      merchantId,
      userMessage,
      botMode,
      template,
      targetDomain,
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
    sources,
    usedExternalTool,
  };
}
