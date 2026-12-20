/**
 * Model discovery for the hub. A provider key does not name a model; each request does. So when the user
 * leaves the model id blank, the server asks the provider which models this key can use and picks one.
 * Pure request builder and parsers here; the network call lives in service.ts.
 */
import { resolveBaseUrl, type BuiltRequest, type HubProvider } from "./providers.ts";

type Json = Record<string, unknown>;

/** Models that cannot answer a chat message, so they are never auto-picked. */
const NOT_CHAT = /embed|moderation|image|dall|tts|whisper|transcribe|audio|speech|rerank|search/i;

/** @returns The request that lists models for this key, or null when the endpoint is unusable. */
export function buildListModelsRequest(t: { provider: HubProvider; baseUrl?: string | null; apiKey: string }): BuiltRequest | null {
  const base = resolveBaseUrl(t);
  if (!base || !t.apiKey) return null;
  if (t.provider === "anthropic") {
    return { url: `${base}/models`, headers: { "x-api-key": t.apiKey, "anthropic-version": "2023-06-01" }, body: undefined };
  }
  if (t.provider === "google") {
    return { url: `${base}/models`, headers: { "x-goog-api-key": t.apiKey }, body: undefined };
  }
  return { url: `${base}/models`, headers: { authorization: `Bearer ${t.apiKey}` }, body: undefined };
}

/** Model ids from a provider's list response. Google ids lose their "models/" prefix and must support text generation. */
export function parseModelIds(provider: HubProvider, json: unknown): string[] {
  const j = (json ?? {}) as Json;
  if (provider === "google") {
    const list = Array.isArray(j.models) ? (j.models as Json[]) : [];
    return list
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && (m.supportedGenerationMethods as string[]).includes("generateContent"))
      .map((m) => String(m.name ?? "").replace(/^models\//, ""))
      .filter(Boolean);
  }
  const list = Array.isArray(j.data) ? (j.data as Json[]) : [];
  return list.map((m) => String(m.id ?? "")).filter(Boolean);
}

/** The first id that can chat, in the provider's own order. Null when nothing usable is listed. */
export function pickChatModel(ids: readonly string[]): string | null {
  return ids.find((id) => !NOT_CHAT.test(id)) ?? null;
}
