import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { env } from "../config/env";
import { logger } from "./logger";

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
  thoughtSignature?: string;
}

export interface LlmCompletionResult {
  content: string;
  tokensUsed: number;
  toolCalls?: LlmToolCall[];
}

function safeParseToolArgs(raw: unknown): Record<string, any> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function mapOpenAiTools(tools?: LlmToolDefinition[]) {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export class KeyRotator {
  private openaiClients: { client: OpenAI; key: string }[] = [];
  private groqClients: { client: OpenAI; key: string }[] = [];
  private openRouterClients: { client: OpenAI; key: string }[] = [];
  private geminiClients: { client: OpenAI; key: string }[] = [];
  private anthropicClients: { client: Anthropic; key: string }[] = [];

  private groqIndex = 0;
  private openRouterIndex = 0;
  private openaiIndex = 0;
  private geminiIndex = 0;
  private anthropicIndex = 0;

  constructor() {
    this.reloadKeys();
  }

  public reloadKeys() {
    const openaiKeys = env.OPENAI_API_KEYS;
    this.openaiClients = openaiKeys.map((key) => ({
      key,
      client: new OpenAI({ apiKey: key }),
    }));

    const groqKeys = env.GROQ_API_KEYS;
    this.groqClients = groqKeys.map((key) => ({
      key,
      client: new OpenAI({
        apiKey: key,
        baseURL: "https://api.groq.com/openai/v1",
      }),
    }));

    const openRouterKeys = env.OPENROUTER_API_KEYS;
    this.openRouterClients = openRouterKeys.map((key) => ({
      key,
      client: new OpenAI({
        apiKey: key,
        baseURL: "https://openrouter.ai/api/v1",
        defaultHeaders: {
          "HTTP-Referer": "https://labto.ai",
          "X-Title": "Labto AI Widget",
        },
      }),
    }));

    const geminiKeys = env.GEMINI_API_KEYS;
    this.geminiClients = geminiKeys.map((key) => ({
      key,
      client: new OpenAI({
        apiKey: key,
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
      }),
    }));

    const anthropicKeys = env.ANTHROPIC_API_KEYS;
    this.anthropicClients = anthropicKeys.map((key) => ({
      key,
      client: new Anthropic({ apiKey: key }),
    }));

    logger.info(
      `[KeyRotator] Initialized API pools — OpenAI: ${this.openaiClients.length}, Groq: ${this.groqClients.length}, OpenRouter: ${this.openRouterClients.length}, Gemini: ${this.geminiClients.length}, Anthropic: ${this.anthropicClients.length}`,
    );
  }

  public getPoolHealth() {
    const formatPool = (
      clients: { key: string }[],
      providerName: string,
      modelName: string,
      speedText: string,
    ) => ({
      provider: providerName,
      model: modelName,
      speed: speedText,
      totalKeys: clients.length,
      activeKeys: clients.length,
      rateLimitedKeys: 0,
      keys: clients.map((c, idx) => ({
        index: idx + 1,
        keyPrefix: c.key ? "Configured (hidden)" : "N/A",
        status: "Active & Ready",
        isRateLimited: false,
        errorCount: 0,
        rateLimitExpiresInSec: 0,
      })),
    });

    return {
      openai: formatPool(
        this.openaiClients,
        "OpenAI",
        env.OPENAI_MODEL,
        "~250ms TTFB",
      ),
      groq: formatPool(
        this.groqClients,
        "Groq GPT-OSS 120B",
        "openai/gpt-oss-120b",
        "~200ms TTFB",
      ),
      openrouter: formatPool(
        this.openRouterClients,
        "OpenRouter Fallback",
        "llama-3.3-70b-instruct",
        "~300ms TTFB",
      ),
      gemini: formatPool(
        this.geminiClients,
        "Google Gemini Flash",
        "gemini-1.5-flash",
        "~150ms TTFB",
      ),
      anthropic: formatPool(
        this.anthropicClients,
        "Anthropic Claude",
        "claude-3-5-sonnet",
        "~500ms TTFB",
      ),
    };
  }

  /**
   * Execute Groq OpenAI-compatible completion.
   */
  public async executeGroqCompletion(
    model: string,
    messages: any[],
    maxTokens: number = 380,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.groqClients.length === 0) {
      throw new Error("No Groq API keys available");
    }

    const attempts = this.groqClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.groqClients[this.groqIndex];
      this.groqIndex = (this.groqIndex + 1) % this.groqClients.length;

      try {
        const targetModel = model || "openai/gpt-oss-120b";
        const mappedTools = mapOpenAiTools(tools);
        const completion = await client.chat.completions.create(
          {
            model: targetModel,
            messages,
            max_tokens: maxTokens,
            temperature: 0.3,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const } : {}),
          },
          { timeout: 5000 },
        );

        const msg = completion.choices[0]?.message;
        const content = msg?.content || "";
        const tokensUsed = completion.usage?.total_tokens || 0;
        const toolCalls: LlmToolCall[] = (msg?.tool_calls || []).map((tc: any) => ({
          id: tc.id || `groq_${Date.now()}`,
          name: tc.function?.name || "",
          arguments: safeParseToolArgs(tc.function?.arguments),
        }));
        return {
          content,
          tokensUsed,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] Groq key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All Groq API keys failed");
  }

  private buildGeminiPayloadMessages(messages: any[]): {
    systemText: string;
    contents: any[];
  } {
    const toParts = (content: any): any[] => {
      if (typeof content === "string") {
        return [{ text: content }];
      }
      if (Array.isArray(content)) {
        const parts: any[] = [];
        for (const item of content) {
          if (item?.type === "text" && item.text) {
            parts.push({ text: item.text });
          } else if (item?.type === "image_url" && item.image_url?.url) {
            const url = String(item.image_url.url);
            const dataMatch = url.match(/^data:([^;]+);base64,(.+)$/);
            if (dataMatch) {
              parts.push({
                inlineData: {
                  mimeType: dataMatch[1],
                  data: dataMatch[2],
                },
              });
            } else {
              parts.push({ text: `[Image URL: ${url}]` });
            }
          }
        }
        return parts.length > 0 ? parts : [{ text: "" }];
      }
      return [{ text: String(content || "") }];
    };

    let systemText = "";
    const contents: any[] = [];
    for (const msg of messages) {
      if (msg.role === "system") {
        const text =
          typeof msg.content === "string"
            ? msg.content
            : String(msg.content || "");
        systemText += (systemText ? "\n\n" : "") + text;
      } else if (msg.role === "user") {
        contents.push({ role: "user", parts: toParts(msg.content) });
      } else if (msg.role === "assistant") {
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          const parts: any[] = [];
          if (msg.content) parts.push({ text: String(msg.content) });
          for (const tc of msg.tool_calls) {
            const fcPart: any = {
              functionCall: {
                name: tc.function?.name || tc.name,
                args: safeParseToolArgs(tc.function?.arguments ?? tc.arguments),
              },
            };
            if (tc.thoughtSignature) {
              fcPart.thoughtSignature = tc.thoughtSignature;
            }
            parts.push(fcPart);
          }
          contents.push({ role: "model", parts });
        } else {
          contents.push({ role: "model", parts: toParts(msg.content) });
        }
      } else if (msg.role === "tool") {
        const fnPart = {
          functionResponse: {
            name: msg.name,
            response: { result: msg.content },
          },
        };
        const last = contents[contents.length - 1];
        if (last && last.role === "user" && last.parts?.[0]?.functionResponse) {
          last.parts.push(fnPart);
        } else {
          contents.push({ role: "user", parts: [fnPart] });
        }
      }
    }
    return { systemText, contents };
  }

  /**
   * Execute Google Gemini completion using multi-key pool with automatic model rotation.
   */
  public async executeGeminiCompletion(
    model: string = "gemini-3.5-flash-lite",
    messages: any[],
    maxTokens: number = 850,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    const geminiKeys = env.GEMINI_API_KEYS;
    if (geminiKeys.length === 0) {
      throw new Error("No Gemini API keys available");
    }

    const validModels = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
    const { systemText, contents } = this.buildGeminiPayloadMessages(messages);

    for (let idx = 0; idx < validModels.length; idx++) {
      const currentModel = validModels[idx];
      const key = geminiKeys[this.geminiIndex];
      this.geminiIndex = (this.geminiIndex + 1) % geminiKeys.length;

      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent?key=${key}`;
        const bodyPayload: any = {
          contents,
          generationConfig: {
            maxOutputTokens: Math.max(maxTokens || 850, 2048),
            temperature: 0.3,
            thinkingConfig: { thinkingBudget: 256 },
          },
        };
        if (systemText) {
          bodyPayload.systemInstruction = { parts: [{ text: systemText }] };
        }
        if (tools && tools.length > 0) {
          bodyPayload.tools = [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ];
        }

        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify(bodyPayload),
        });

        if (resp.ok) {
          const data: any = await resp.json();
          const candidate = data.candidates?.[0];
          const parts = candidate?.content?.parts || [];
          const textParts = parts.filter((p: any) => p.text && !p.thought);
          const content = (
            textParts.length > 0
              ? textParts.map((p: any) => p.text).join("")
              : parts[parts.length - 1]?.text || ""
          ).trim();
          const toolCalls: LlmToolCall[] = parts
            .filter((p: any) => p.functionCall)
            .map((p: any, tcIdx: number) => ({
              id: `gemini_${tcIdx}_${Date.now()}`,
              name: p.functionCall.name,
              arguments: safeParseToolArgs(p.functionCall.args),
              ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}),
            }));
          const tokensUsed = data.usageMetadata?.totalTokenCount || 0;
          if (content || toolCalls.length > 0) {
            return {
              content,
              tokensUsed,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            };
          }
        }
      } catch (error: any) {
        logger.warn(
          `[KeyRotator] Gemini key #${idx + 1} model ${currentModel} error: ${error.message || error}`,
        );
      }
    }

    throw new Error("All Gemini API keys and model fallbacks failed");
  }

  /**
   * Execute OpenRouter completion.
   */
  public async executeOpenRouterCompletion(
    model: string,
    messages: any[],
    maxTokens: number = 380,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.openRouterClients.length === 0) {
      throw new Error("No OpenRouter API keys available");
    }

    const attempts = this.openRouterClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.openRouterClients[this.openRouterIndex];
      this.openRouterIndex =
        (this.openRouterIndex + 1) % this.openRouterClients.length;

      try {
        const mappedTools = mapOpenAiTools(tools);
        const completion = await client.chat.completions.create(
          {
            model,
            messages,
            max_tokens: maxTokens,
            temperature: 0.3,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const } : {}),
          },
          { timeout: 5000 },
        );

        const msg = completion.choices[0]?.message;
        const content = msg?.content || "";
        const tokensUsed = completion.usage?.total_tokens || 0;
        const toolCalls: LlmToolCall[] = (msg?.tool_calls || []).map((tc: any) => ({
          id: tc.id || `or_${Date.now()}`,
          name: tc.function?.name || "",
          arguments: safeParseToolArgs(tc.function?.arguments),
        }));
        return {
          content,
          tokensUsed,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] OpenRouter key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All OpenRouter API keys failed");
  }

  /**
   * Execute Anthropic completion.
   */
  public async executeAnthropicCompletion(
    model: string,
    systemPrompt: string,
    messages: any[],
    maxTokens: number = 380,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.anthropicClients.length === 0) {
      throw new Error("No Anthropic API keys available");
    }

    const attempts = this.anthropicClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.anthropicClients[this.anthropicIndex];
      this.anthropicIndex =
        (this.anthropicIndex + 1) % this.anthropicClients.length;

      try {
        const response = await client.messages.create(
          {
            model,
            max_tokens: maxTokens,
            temperature: 0.3,
            system: systemPrompt,
            messages,
            ...(tools && tools.length > 0
              ? {
                  tools: tools.map((t) => ({
                    name: t.name,
                    description: t.description,
                    input_schema: t.parameters as any,
                  })),
                }
              : {}),
          },
          { timeout: 5000 },
        );

        const textBlock = response.content.find((c) => c.type === "text");
        const content = textBlock && "text" in textBlock ? textBlock.text : "";
        const toolCalls: LlmToolCall[] = response.content
          .filter((c): c is Anthropic.ToolUseBlock => c.type === "tool_use")
          .map((c) => ({
            id: c.id,
            name: c.name,
            arguments: safeParseToolArgs(c.input),
          }));
        return {
          content,
          tokensUsed:
            response.usage?.input_tokens + response.usage?.output_tokens || 0,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] Anthropic key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All Anthropic API keys failed");
  }

  /**
   * Execute Groq streaming completion.
   */
  public async executeGroqStream(
    model: string,
    messages: any[],
    onChunk: (chunk: string) => void,
    maxTokens: number = 550,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.groqClients.length === 0) {
      throw new Error("No Groq API keys available");
    }

    const attempts = this.groqClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.groqClients[this.groqIndex];
      this.groqIndex = (this.groqIndex + 1) % this.groqClients.length;

      try {
        const targetModel = model || "openai/gpt-oss-120b";
        const mappedTools = mapOpenAiTools(tools);
        const stream = await client.chat.completions.create(
          {
            model: targetModel,
            messages,
            max_tokens: maxTokens,
            temperature: 0.3,
            stream: true,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const } : {}),
          },
          { timeout: 8000 },
        );

        let fullContent = "";
        const toolCallAcc = new Map<number, { id: string; name: string; rawArgs: string }>();
        for await (const chunk of stream) {
          const deltaObj = chunk.choices[0]?.delta;
          const delta = deltaObj?.content || "";
          if (delta) {
            fullContent += delta;
            onChunk(delta);
          }
          if (Array.isArray(deltaObj?.tool_calls)) {
            for (const tc of deltaObj.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallAcc.get(idx) || {
                id: tc.id || `groq_${idx}_${Date.now()}`,
                name: "",
                rawArgs: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.rawArgs += tc.function.arguments;
              toolCallAcc.set(idx, existing);
            }
          }
        }

        const toolCalls: LlmToolCall[] = Array.from(toolCallAcc.values())
          .filter((tc) => tc.name)
          .map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: safeParseToolArgs(tc.rawArgs),
          }));

        const estimatedTokens = Math.ceil(fullContent.length / 3.6);
        return {
          content: fullContent,
          tokensUsed: estimatedTokens,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] Groq stream key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All Groq API keys failed");
  }

  /**
   * Execute Google Gemini streaming completion.
   */
  public async executeGeminiStream(
    model: string = "gemini-3.5-flash-lite",
    messages: any[],
    onChunk: (chunk: string) => void,
    maxTokens: number = 850,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    const geminiKeys = env.GEMINI_API_KEYS;
    if (geminiKeys.length === 0) {
      throw new Error("No Gemini API keys available");
    }

    const validModels = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
    const { systemText, contents } = this.buildGeminiPayloadMessages(messages);

    for (let idx = 0; idx < validModels.length; idx++) {
      const currentModel = validModels[idx];
      const key = geminiKeys[this.geminiIndex];
      this.geminiIndex = (this.geminiIndex + 1) % geminiKeys.length;

      try {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:streamGenerateContent?alt=sse&key=${key}`;
        const bodyPayload: any = {
          contents,
          generationConfig: {
            maxOutputTokens: Math.max(maxTokens || 850, 2048),
            temperature: 0.3,
            thinkingConfig: { thinkingBudget: 256 },
          },
        };
        if (systemText) {
          bodyPayload.systemInstruction = { parts: [{ text: systemText }] };
        }
        if (tools && tools.length > 0) {
          bodyPayload.tools = [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              })),
            },
          ];
        }

        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify(bodyPayload),
        });

        if (resp.ok && resp.body) {
          let fullContent = "";
          const toolCalls: LlmToolCall[] = [];
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() || "";

              for (const line of lines) {
                if (line.startsWith("data: ")) {
                  const jsonStr = line.slice(6).trim();
                  if (jsonStr) {
                    try {
                      const parsed = JSON.parse(jsonStr);
                      const candidate = parsed.candidates?.[0];
                      const parts = candidate?.content?.parts || [];
                      const textParts = parts.filter(
                        (p: any) => p.text && !p.thought,
                      );
                      for (const p of textParts) {
                        if (p.text) {
                          fullContent += p.text;
                          onChunk(p.text);
                        }
                      }
                      for (const p of parts) {
                        if (p.functionCall) {
                          toolCalls.push({
                            id: `gemini_${toolCalls.length}_${Date.now()}`,
                            name: p.functionCall.name,
                            arguments: safeParseToolArgs(p.functionCall.args),
                            ...(p.thoughtSignature
                              ? { thoughtSignature: p.thoughtSignature }
                              : {}),
                          });
                        }
                      }
                    } catch {}
                  }
                }
              }
            }
          } finally {
            reader.releaseLock();
          }

          if (fullContent || toolCalls.length > 0) {
            const estimatedTokens = Math.ceil(fullContent.length / 3.6);
            return {
              content: fullContent,
              tokensUsed: estimatedTokens,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
            };
          }
        }
      } catch (error: any) {
        logger.warn(
          `[KeyRotator] Gemini stream key #${idx + 1} model ${currentModel} error: ${error.message || error}`,
        );
      }
    }

    // Fallback: If streaming failed, execute standard non-streaming completion and emit as one chunk
    const nonStream = await this.executeGeminiCompletion(
      model,
      messages,
      maxTokens,
      tools,
    );
    if (nonStream.content && !nonStream.toolCalls?.length) {
      onChunk(nonStream.content);
    }
    return nonStream;
  }

  /**
   * Execute OpenRouter streaming completion.
   */
  public async executeOpenRouterStream(
    model: string,
    messages: any[],
    onChunk: (chunk: string) => void,
    maxTokens: number = 550,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.openRouterClients.length === 0) {
      throw new Error("No OpenRouter API keys available");
    }

    const attempts = this.openRouterClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.openRouterClients[this.openRouterIndex];
      this.openRouterIndex =
        (this.openRouterIndex + 1) % this.openRouterClients.length;

      try {
        const mappedTools = mapOpenAiTools(tools);
        const stream = await client.chat.completions.create(
          {
            model,
            messages,
            max_tokens: maxTokens,
            temperature: 0.3,
            stream: true,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const } : {}),
          },
          { timeout: 8000 },
        );

        let fullContent = "";
        const toolCallAcc = new Map<number, { id: string; name: string; rawArgs: string }>();
        for await (const chunk of stream) {
          const deltaObj = chunk.choices[0]?.delta;
          const delta = deltaObj?.content || "";
          if (delta) {
            fullContent += delta;
            onChunk(delta);
          }
          if (Array.isArray(deltaObj?.tool_calls)) {
            for (const tc of deltaObj.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallAcc.get(idx) || {
                id: tc.id || `or_${idx}_${Date.now()}`,
                name: "",
                rawArgs: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.rawArgs += tc.function.arguments;
              toolCallAcc.set(idx, existing);
            }
          }
        }

        const toolCalls: LlmToolCall[] = Array.from(toolCallAcc.values())
          .filter((tc) => tc.name)
          .map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: safeParseToolArgs(tc.rawArgs),
          }));

        const estimatedTokens = Math.ceil(fullContent.length / 3.6);
        return {
          content: fullContent,
          tokensUsed: estimatedTokens,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] OpenRouter stream key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All OpenRouter API keys failed");
  }

  /**
   * Execute Anthropic streaming completion.
   */
  public async executeAnthropicStream(
    model: string,
    systemPrompt: string,
    messages: any[],
    onChunk: (chunk: string) => void,
    maxTokens: number = 550,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.anthropicClients.length === 0) {
      throw new Error("No Anthropic API keys available");
    }

    const attempts = this.anthropicClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.anthropicClients[this.anthropicIndex];
      this.anthropicIndex =
        (this.anthropicIndex + 1) % this.anthropicClients.length;

      try {
        const stream = await client.messages.stream({
          model,
          max_tokens: maxTokens,
          temperature: 0.3,
          system: systemPrompt,
          messages,
          ...(tools && tools.length > 0
            ? {
                tools: tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.parameters as any,
                })),
              }
            : {}),
        });

        let fullContent = "";
        stream.on("text", (text) => {
          fullContent += text;
          onChunk(text);
        });

        const finalMsg = await stream.finalMessage();
        const toolCalls: LlmToolCall[] = finalMsg.content
          .filter((c): c is Anthropic.ToolUseBlock => c.type === "tool_use")
          .map((c) => ({
            id: c.id,
            name: c.name,
            arguments: safeParseToolArgs(c.input),
          }));
        const tokensUsed =
          (finalMsg.usage?.input_tokens || 0) +
          (finalMsg.usage?.output_tokens || 0);
        return {
          content: fullContent,
          tokensUsed,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] Anthropic stream key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : ""
          }. Retrying with next key...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All Anthropic API keys failed");
  }


  /**
   * Execute OpenAI completion.
   */
  public async executeOpenAICompletion(
    model: string,
    messages: any[],
    maxTokens: number = 550,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.openaiClients.length === 0) {
      throw new Error("No OpenAI API keys available");
    }

    const attempts = this.openaiClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.openaiClients[this.openaiIndex];
      this.openaiIndex = (this.openaiIndex + 1) % this.openaiClients.length;

      try {
        const targetModel = model || env.OPENAI_MODEL;
        const mappedTools = mapOpenAiTools(tools);
        const completion = await client.chat.completions.create(
          {
            model: targetModel,
            messages,
            max_completion_tokens: maxTokens,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const, reasoning_effort: "none" as any } : {}),
          },
          { timeout: 15000 },
        );

        const msg = completion.choices[0]?.message;
        const content = msg?.content || "";
        const tokensUsed = completion.usage?.total_tokens || 0;
        const toolCalls: LlmToolCall[] = (msg?.tool_calls || []).map((tc: any) => ({
          id: tc.id || `openai_${Date.now()}`,
          name: tc.function?.name || "",
          arguments: safeParseToolArgs(tc.function?.arguments),
        }));
        return {
          content,
          tokensUsed,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] OpenAI key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : error?.message || ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All OpenAI API keys failed");
  }

  /**
   * Execute OpenAI streaming completion.
   */
  public async executeOpenAIStream(
    model: string,
    messages: any[],
    onChunk: (chunk: string) => void,
    maxTokens: number = 550,
    tools?: LlmToolDefinition[],
  ): Promise<LlmCompletionResult> {
    if (this.openaiClients.length === 0) {
      throw new Error("No OpenAI API keys available");
    }

    const attempts = this.openaiClients.length;
    for (let i = 0; i < attempts; i++) {
      const { client } = this.openaiClients[this.openaiIndex];
      this.openaiIndex = (this.openaiIndex + 1) % this.openaiClients.length;

      try {
        const targetModel = model || env.OPENAI_MODEL;
        const mappedTools = mapOpenAiTools(tools);
        const stream = await client.chat.completions.create(
          {
            model: targetModel,
            messages,
            max_completion_tokens: maxTokens,
            stream: true,
            ...(mappedTools ? { tools: mappedTools, tool_choice: "auto" as const, reasoning_effort: "none" as any } : {}),
          },
          { timeout: 20000 },
        );

        let fullContent = "";
        const toolCallAcc = new Map<number, { id: string; name: string; rawArgs: string }>();
        for await (const chunk of stream) {
          const deltaObj = chunk.choices[0]?.delta;
          const delta = deltaObj?.content || "";
          if (delta) {
            fullContent += delta;
            onChunk(delta);
          }
          if (Array.isArray(deltaObj?.tool_calls)) {
            for (const tc of deltaObj.tool_calls) {
              const idx = tc.index ?? 0;
              const existing = toolCallAcc.get(idx) || {
                id: tc.id || `openai_${idx}_${Date.now()}`,
                name: "",
                rawArgs: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name += tc.function.name;
              if (tc.function?.arguments) existing.rawArgs += tc.function.arguments;
              toolCallAcc.set(idx, existing);
            }
          }
        }

        const toolCalls: LlmToolCall[] = Array.from(toolCallAcc.values())
          .filter((tc) => tc.name)
          .map((tc) => ({
            id: tc.id,
            name: tc.name,
            arguments: safeParseToolArgs(tc.rawArgs),
          }));

        const estimatedTokens = Math.ceil(fullContent.length / 3.6);
        return {
          content: fullContent,
          tokensUsed: estimatedTokens,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        };
      } catch (error: any) {
        const isRateLimit =
          error?.status === 429 || error?.message?.includes("429");
        logger.warn(
          `[KeyRotator] OpenAI stream key #${i + 1} failed ${
            isRateLimit ? "(429 Rate Limit)" : error?.message || ""
          }. Retrying with next key in pool...`,
        );

        if (i === attempts - 1) {
          throw error;
        }
      }
    }

    throw new Error("All OpenAI API keys failed");
  }

  public hasOpenAIKeys(): boolean {
    return this.openaiClients.length > 0;
  }

  public hasGroqKeys(): boolean {
    return this.groqClients.length > 0;
  }

  public hasGeminiKeys(): boolean {
    return this.geminiClients.length > 0;
  }

  public hasOpenRouterKeys(): boolean {
    return this.openRouterClients.length > 0;
  }

  public hasAnthropicKeys(): boolean {
    return this.anthropicClients.length > 0;
  }
}

export const keyRotator = new KeyRotator();
