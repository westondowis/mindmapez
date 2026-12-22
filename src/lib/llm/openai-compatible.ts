/**
 * Adapter for any endpoint that speaks OpenAI's /chat/completions: OpenAI, xAI,
 * OpenRouter, Together or a self-hosted gateway. The request body for generateText
 * is the same one llmChat always sent, so existing callers see no change.
 */
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_TEMPERATURE,
  DEFAULT_TIMEOUT_MS,
  LlmError,
  parseToolArgs,
  redact,
  type LLMProvider,
  type LlmCallOptions,
  type LlmMessage,
  type LlmToolCall,
  type LlmToolSpec,
} from "./types.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type OpenAICompatOptions = { apiKey: string; baseUrl: string; model: string };

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

function failureText(err: unknown, secret: string): string {
  return redact(err instanceof Error ? err.message : "AI request failed", secret);
}

function toOpenAITool(tool: LlmToolSpec) {
  return { type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } };
}

function sseDelta(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as { choices?: { delta?: { content?: unknown } }[] };
    const content = parsed.choices?.[0]?.delta?.content;
    return typeof content === "string" ? content : "";
  } catch {
    return "";
  }
}

/** Reads server-sent events and yields text deltas. Handles lines split across network chunks. */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        const delta = sseDelta(payload);
        if (delta) yield delta;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export function createOpenAICompatibleProvider(cfg: OpenAICompatOptions, fetchImpl: FetchLike = defaultFetch): LLMProvider {
  const base = cfg.baseUrl.replace(/\/+$/, "");

  const buildBody = (messages: LlmMessage[], options: LlmCallOptions, extra: Record<string, unknown> = {}) => ({
    model: options.model ?? cfg.model,
    messages,
    max_tokens: options.maxTokens ?? DEFAULT_MAX_TOKENS,
    temperature: options.temperature ?? DEFAULT_TEMPERATURE,
    ...extra,
  });

  const post = (body: unknown, options: LlmCallOptions) =>
    fetchImpl(`${base}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });

  return {
    id: "openai_compat",
    model: cfg.model,

    async generateText(messages, options = {}) {
      try {
        const res = await post(buildBody(messages, options), options);
        if (!res.ok) return { ok: false, error: `LLM API error ${res.status}` };
        const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
        return { ok: true, text: body.choices?.[0]?.message?.content ?? "" };
      } catch (err) {
        return { ok: false, error: failureText(err, cfg.apiKey) };
      }
    },

    async *streamText(messages, options = {}) {
      let res: Response;
      try {
        res = await post(buildBody(messages, options, { stream: true }), options);
      } catch (err) {
        throw new LlmError(failureText(err, cfg.apiKey));
      }
      if (!res.ok) throw new LlmError(`LLM API error ${res.status}`);
      if (!res.body) throw new LlmError("LLM stream had no body");
      try {
        yield* readSse(res.body);
      } catch (err) {
        throw new LlmError(failureText(err, cfg.apiKey));
      }
    },

    async callWithTools(messages, tools, options = {}) {
      try {
        const res = await post(buildBody(messages, options, { tools: tools.map(toOpenAITool) }), options);
        if (!res.ok) return { ok: false, error: `LLM API error ${res.status}` };
        const body = (await res.json()) as {
          choices?: {
            message?: {
              content?: string | null;
              tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
            };
          }[];
        };
        const message = body.choices?.[0]?.message;
        const toolCalls: LlmToolCall[] = [];
        for (const call of message?.tool_calls ?? []) {
          const name = call.function?.name;
          if (name) toolCalls.push({ id: call.id ?? null, name, args: parseToolArgs(call.function?.arguments) });
        }
        return { ok: true, text: message?.content ?? "", toolCalls };
      } catch (err) {
        return { ok: false, error: failureText(err, cfg.apiKey) };
      }
    },
  };
}
