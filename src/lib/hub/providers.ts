/**
 * Provider adapters for the model hub. Pure request builders and response parsers plus one fetch wrapper,
 * so every provider can be tested without the network. Keys are passed in per call and never logged.
 */
export type HubProvider = "openai" | "anthropic" | "google" | "openai_compat";
export const HUB_PROVIDERS: readonly HubProvider[] = ["openai", "anthropic", "google", "openai_compat"];

export type HubTurn = { role: "user" | "assistant"; content: string };
export type ProviderTarget = { provider: HubProvider; model: string; baseUrl?: string | null; apiKey: string };
export type BuiltRequest = { url: string; headers: Record<string, string>; body: unknown };

const DEFAULT_BASE: Record<HubProvider, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  openai_compat: "",
};

export function isHubProvider(v: unknown): v is HubProvider {
  return typeof v === "string" && (HUB_PROVIDERS as readonly string[]).includes(v);
}

/** Base URL for a target; custom endpoints must be https (http only for localhost). Null when unusable. */
export function resolveBaseUrl(t: Pick<ProviderTarget, "provider" | "baseUrl">): string | null {
  const raw = (t.baseUrl?.trim() || DEFAULT_BASE[t.provider]).replace(/\/+$/, "");
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
    return raw;
  } catch {
    return null;
  }
}

/** @param system Instructions plus the labeled context pack. @param turns Conversation so far, last is the new user turn. */
export function buildProviderRequest(
  t: ProviderTarget,
  system: string,
  turns: HubTurn[],
  opts: { maxTokens?: number; temperature?: number } = {},
): BuiltRequest | null {
  const base = resolveBaseUrl(t);
  if (!base || !t.apiKey || !t.model) return null;
  const maxTokens = opts.maxTokens ?? 1200;
  const temperature = opts.temperature ?? 0.5;
  if (t.provider === "anthropic") {
    return {
      url: `${base}/messages`,
      headers: { "content-type": "application/json", "x-api-key": t.apiKey, "anthropic-version": "2023-06-01" },
      body: { model: t.model, system, max_tokens: maxTokens, temperature, messages: turns.map((m) => ({ role: m.role, content: m.content })) },
    };
  }
  if (t.provider === "google") {
    return {
      url: `${base}/models/${encodeURIComponent(t.model)}:generateContent`,
      headers: { "content-type": "application/json", "x-goog-api-key": t.apiKey },
      body: {
        systemInstruction: { parts: [{ text: system }] },
        contents: turns.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] })),
        generationConfig: { maxOutputTokens: maxTokens, temperature },
      },
    };
  }
  return {
    url: `${base}/chat/completions`,
    headers: { "content-type": "application/json", authorization: `Bearer ${t.apiKey}` },
    body: {
      model: t.model,
      max_tokens: maxTokens,
      temperature,
      messages: [{ role: "system", content: system }, ...turns.map((m) => ({ role: m.role, content: m.content }))],
    },
  };
}

type Json = Record<string, unknown>;

/** Reply text from a provider's JSON body, or null when the shape is unexpected. */
export function parseProviderResponse(provider: HubProvider, json: unknown): string | null {
  const j = (json ?? {}) as Json;
  if (provider === "anthropic") {
    const parts = Array.isArray(j.content) ? (j.content as Json[]) : [];
    const text = parts.filter((p) => p.type === "text").map((p) => String(p.text ?? "")).join("");
    return text || null;
  }
  if (provider === "google") {
    const cand = Array.isArray(j.candidates) ? (j.candidates as Json[])[0] : null;
    const parts = ((cand?.content as Json | undefined)?.parts as Json[] | undefined) ?? [];
    const text = parts.map((p) => String(p.text ?? "")).join("");
    return text || null;
  }
  const choice = Array.isArray(j.choices) ? (j.choices as Json[])[0] : null;
  const text = (choice?.message as Json | undefined)?.content;
  return typeof text === "string" && text ? text : null;
}

export type ProviderResult = { ok: true; text: string } | { ok: false; error: string };

/** Call a provider. Errors never include the key or the response body. */
export async function callProvider(
  t: ProviderTarget,
  system: string,
  turns: HubTurn[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProviderResult> {
  const req = buildProviderRequest(t, system, turns, opts);
  if (!req) return { ok: false, error: "This model is not configured correctly (check provider, model, key and endpoint)." };
  try {
    const res = await (opts.fetchImpl ?? fetch)(req.url, {
      method: "POST",
      headers: req.headers,
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 45_000),
    });
    if (!res.ok) return { ok: false, error: `The provider returned HTTP ${res.status}.` };
    const text = parseProviderResponse(t.provider, await res.json());
    return text ? { ok: true, text } : { ok: false, error: "The provider returned no text." };
  } catch (err) {
    return { ok: false, error: err instanceof Error && err.name === "TimeoutError" ? "The provider timed out." : "The provider request failed." };
  }
}
