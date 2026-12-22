/**
 * Provider-neutral LLM contract. Call sites talk to LLMProvider only. The router
 * picks an adapter from the model name, so a new vendor is one adapter file plus
 * one matcher, with no change at call sites.
 *
 * Vendors are called directly over their own APIs. MCP is not an LLM transport:
 * /mcp is the inbound tool surface that external agents call into MindMeld.
 */

export type ProviderId = "openai_compat" | "google";

export type LlmRole = "system" | "user" | "assistant";

export type LlmContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };

export type LlmMessage = { role: LlmRole; content: string | LlmContentPart[] };

/** A tool the model may call. `parameters` is a JSON Schema object. */
export type LlmToolSpec = { name: string; description: string; parameters: Record<string, unknown> };

export type LlmToolCall = { id: string | null; name: string; args: Record<string, unknown> };

export type LlmCallOptions = {
  /** Overrides the model the provider was built with. */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
};

export type LlmResult<T extends object> = ({ ok: true } & T) | { ok: false; error: string };

export const DEFAULT_MAX_TOKENS = 700;
export const DEFAULT_TEMPERATURE = 0.4;
export const DEFAULT_TIMEOUT_MS = 25_000;

/** Thrown by streamText, which yields chunks rather than returning a result object. */
export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmError";
  }
}

export interface LLMProvider {
  readonly id: ProviderId;
  readonly model: string;
  generateText(messages: LlmMessage[], options?: LlmCallOptions): Promise<LlmResult<{ text: string }>>;
  /** Yields text deltas. Throws LlmError on failure. */
  streamText(messages: LlmMessage[], options?: LlmCallOptions): AsyncIterable<string>;
  callWithTools(
    messages: LlmMessage[],
    tools: LlmToolSpec[],
    options?: LlmCallOptions,
  ): Promise<LlmResult<{ text: string; toolCalls: LlmToolCall[] }>>;
}

/** Removes a secret from error text before it leaves a provider. */
export function redact(text: string, secret: string | null | undefined): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

/** Turns a provider's tool-call arguments into an object. Never throws. */
export function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
