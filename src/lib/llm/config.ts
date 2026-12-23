/**
 * Centralised LLM configuration, resolved from environment variables. Pure: no I/O,
 * so it is unit-tested directly.
 *
 * Precedence:
 *  1. Gemini: LLM_MODEL starts with "gemini-" AND (GEMINI_API_KEY is set, or
 *     GEMINI_USE_VERTEX=true for Vertex AI credentials via Application Default Credentials).
 *  2. LLM_API_KEY: any OpenAI-compatible endpoint (default OpenAI; LLM_BASE_URL and LLM_MODEL override).
 *  3. XAI_API_KEY: xAI through the same OpenAI-compatible adapter (default grok-4.5).
 *  Returns null when none of these is configured.
 */

export const OPENAI_BASE_URL = "https://api.openai.com/v1";
export const XAI_BASE_URL = "https://api.x.ai/v1";
export const DEFAULT_GEMINI_LOCATION = "us-central1";

export type OpenAICompatConfig = {
  provider: "openai_compat";
  apiKey: string;
  baseUrl: string;
  model: string;
};

export type GoogleConfig = {
  provider: "google";
  model: string;
  /** Gemini Developer API key, or null when authenticating to Vertex AI. */
  apiKey: string | null;
  vertex: { project: string; location: string } | null;
};

export type LlmConfig = OpenAICompatConfig | GoogleConfig;

const TRUTHY = /^(1|true|yes)$/i;

export function resolveLlmConfig(env: Record<string, string | undefined>): LlmConfig | null {
  const model = env.LLM_MODEL?.trim() ?? "";
  const geminiKey = env.GEMINI_API_KEY?.trim() || null;
  const useVertex = TRUTHY.test(env.GEMINI_USE_VERTEX?.trim() ?? "");

  if (/^gemini-/i.test(model) && (geminiKey || useVertex)) {
    return {
      provider: "google",
      model,
      apiKey: geminiKey,
      vertex: useVertex
        ? {
            project: env.GOOGLE_CLOUD_PROJECT?.trim() ?? "",
            location: env.GOOGLE_CLOUD_LOCATION?.trim() || DEFAULT_GEMINI_LOCATION,
          }
        : null,
    };
  }

  const llmKey = env.LLM_API_KEY?.trim();
  const apiKey = llmKey || env.XAI_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (env.LLM_BASE_URL?.trim() || (llmKey ? OPENAI_BASE_URL : XAI_BASE_URL)).replace(/\/+$/, "");
  return {
    provider: "openai_compat",
    apiKey,
    baseUrl,
    model: model || (llmKey ? "gpt-4o-mini" : "grok-4.5"),
  };
}
