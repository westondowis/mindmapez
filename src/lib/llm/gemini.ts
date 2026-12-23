/**
 * Gemini adapter on the official Google Gen AI SDK (`@google/genai`). The deprecated
 * `@google/generative-ai` package is not used.
 *
 * Credentials: GEMINI_API_KEY (Gemini Developer API), or Vertex AI through
 * Application Default Credentials (GEMINI_USE_VERTEX=true, GOOGLE_CLOUD_PROJECT,
 * GOOGLE_CLOUD_LOCATION).
 *
 * The SDK is imported on first use, so the rest of the app never needs it loaded.
 * Tests inject a client through `createClient`, so this file runs without the package.
 */
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  DEFAULT_TIMEOUT_MS,
  LlmError,
  redact,
  type LLMProvider,
  type LlmCallOptions,
  type LlmContentPart,
  type LlmMessage,
  type LlmToolCall,
  type LlmToolSpec,
} from "./types.ts";

/** The slice of the @google/genai client this adapter uses. Structural, so tests can fake it. */
export type GenAIClientLike = {
  models: {
    generateContent(req: GeminiRequest): Promise<GeminiResponse>;
    generateContentStream(req: GeminiRequest): Promise<AsyncIterable<GeminiResponse>>;
  };
};

type GeminiPart = { text?: string; inlineData?: { mimeType: string; data: string } };
export type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };
export type GeminiFunctionCall = { id?: string; name?: string; args?: Record<string, unknown> };
export type GeminiRequest = { model: string; contents: GeminiContent[]; config: Record<string, unknown> };
export type GeminiResponse = { text?: string; functionCalls?: GeminiFunctionCall[] };

export type GeminiOptions = {
  model: string;
  apiKey: string | null;
  vertex: { project: string; location: string } | null;
};

export type GeminiDeps = {
  /** Replaces the real SDK client. Used by tests. */
  createClient?: () => Promise<GenAIClientLike>;
};

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

async function sdkClient(opts: GeminiOptions): Promise<GenAIClientLike> {
  if (opts.vertex) {
    if (!opts.vertex.project) throw new LlmError("GOOGLE_CLOUD_PROJECT is required for Vertex AI");
  } else if (!opts.apiKey) {
    throw new LlmError("GEMINI_API_KEY is not set");
  }
  // TEMP: the package is not in package-lock.json yet, so the module name sits in a variable.
  // The bundler then does not try to resolve it, which would fail the build. Once
  // `npm install @google/genai` is committed, switch this to a literal
  // `await import("@google/genai")` so the deploy bundle traces the package.
  const moduleName: string = "@google/genai";
  const sdk = (await import(/* @vite-ignore */ moduleName)) as {
    GoogleGenAI: new (options: Record<string, unknown>) => unknown;
  };
  const client = opts.vertex
    ? new sdk.GoogleGenAI({ vertexai: true, project: opts.vertex.project, location: opts.vertex.location })
    : new sdk.GoogleGenAI({ apiKey: opts.apiKey ?? undefined });
  return client as unknown as GenAIClientLike;
}

function textOf(content: LlmMessage["content"]): string {
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function partsOf(content: LlmMessage["content"]): GeminiPart[] {
  if (typeof content === "string") return [{ text: content }];
  return content.map((part: LlmContentPart): GeminiPart => {
    if (part.type === "text") return { text: part.text };
    const match = DATA_URL.exec(part.image_url.url);
    if (!match) throw new LlmError("Gemini needs images as base64 data URLs");
    return { inlineData: { mimeType: match[1]!, data: match[2]! } };
  });
}

/**
 * Converts the neutral message list into Gemini's shape. System messages become
 * systemInstruction, and assistant turns become the "model" role.
 */
export function toGeminiContents(messages: LlmMessage[]): { systemInstruction: string | undefined; contents: GeminiContent[] } {
  const system: string[] = [];
  const contents: GeminiContent[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      system.push(textOf(message.content));
      continue;
    }
    contents.push({ role: message.role === "assistant" ? "model" : "user", parts: partsOf(message.content) });
  }
  const systemInstruction = system.filter(Boolean).join("\n\n");
  return { systemInstruction: systemInstruction || undefined, contents };
}

function toFunctionDeclaration(tool: LlmToolSpec) {
  return { name: tool.name, description: tool.description, parametersJsonSchema: tool.parameters };
}

export function createGeminiProvider(cfg: GeminiOptions, deps: GeminiDeps = {}): LLMProvider {
  let clientPromise: Promise<GenAIClientLike> | null = null;

  const client = (): Promise<GenAIClientLike> => {
    if (!clientPromise) {
      clientPromise = (deps.createClient ?? (() => sdkClient(cfg)))();
      // A failed load (for example a missing package) is retried on the next call.
      clientPromise.catch(() => {
        clientPromise = null;
      });
    }
    return clientPromise;
  };

  const request = (messages: LlmMessage[], options: LlmCallOptions, extra: Record<string, unknown>): GeminiRequest => {
    const { systemInstruction, contents } = toGeminiContents(messages);
    return {
      model: options.model ?? cfg.model,
      contents,
      config: {
        maxOutputTokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
        temperature: options.temperature ?? DEFAULT_TEMPERATURE,
        abortSignal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
        ...(systemInstruction ? { systemInstruction } : {}),
        ...extra,
      },
    };
  };

  const failure = (err: unknown) => ({
    ok: false as const,
    error: redact(err instanceof Error ? err.message : "Gemini request failed", cfg.apiKey),
  });

  return {
    id: "google",
    model: cfg.model,

    async generateText(messages, options = {}) {
      try {
        const res = await (await client()).models.generateContent(request(messages, options, {}));
        return { ok: true, text: res.text ?? "" };
      } catch (err) {
        return failure(err);
      }
    },

    async *streamText(messages, options = {}) {
      try {
        const stream = await (await client()).models.generateContentStream(request(messages, options, {}));
        for await (const chunk of stream) {
          if (chunk.text) yield chunk.text;
        }
      } catch (err) {
        throw new LlmError(redact(err instanceof Error ? err.message : "Gemini stream failed", cfg.apiKey));
      }
    },

    async callWithTools(messages, tools, options = {}) {
      try {
        const res = await (await client()).models.generateContent(
          request(messages, options, { tools: [{ functionDeclarations: tools.map(toFunctionDeclaration) }] }),
        );
        const toolCalls: LlmToolCall[] = [];
        for (const call of res.functionCalls ?? []) {
          if (call.name) toolCalls.push({ id: call.id ?? null, name: call.name, args: call.args ?? {} });
        }
        return { ok: true, text: res.text ?? "", toolCalls };
      } catch (err) {
        return failure(err);
      }
    },
  };
}
