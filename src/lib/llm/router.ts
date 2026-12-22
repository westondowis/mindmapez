/**
 * Picks the provider from the model name, so business code never names a vendor.
 *
 * To add a vendor: write an adapter that implements LLMProvider, add a matcher
 * here, and add its factory in buildRouter. Call sites stay unchanged.
 */
import type { LlmConfig } from "./config.ts";
import { createGeminiProvider, type GeminiDeps } from "./gemini.ts";
import { createOpenAICompatibleProvider, type FetchLike } from "./openai-compatible.ts";
import { LlmError, type LLMProvider, type ProviderId } from "./types.ts";

export type ModelMatcher = { provider: ProviderId; test: (model: string) => boolean };

export const DEFAULT_MATCHERS: readonly ModelMatcher[] = [
  { provider: "google", test: (model) => /^gemini-/i.test(model) },
  { provider: "openai_compat", test: (model) => /^(gpt-|chatgpt-|o\d|grok-)/i.test(model) },
];

export type ProviderFactory = (model: string) => LLMProvider;

export class ModelRouter {
  private readonly factories: Partial<Record<ProviderId, ProviderFactory>>;
  private readonly matchers: readonly ModelMatcher[];
  private readonly fallback: ProviderId;

  constructor(
    factories: Partial<Record<ProviderId, ProviderFactory>>,
    options: { matchers?: readonly ModelMatcher[]; fallback?: ProviderId } = {},
  ) {
    this.factories = factories;
    this.matchers = options.matchers ?? DEFAULT_MATCHERS;
    // Unmatched names go to the OpenAI-compatible endpoint, which many gateways serve.
    this.fallback = options.fallback ?? "openai_compat";
  }

  /** The vendor a model name belongs to, before checking that it is configured. */
  providerIdFor(model: string): ProviderId {
    return this.matchers.find((matcher) => matcher.test(model))?.provider ?? this.fallback;
  }

  route(model: string): LLMProvider {
    const id = this.providerIdFor(model);
    const factory = this.factories[id];
    if (!factory) throw new LlmError(`Model "${model}" needs the ${id} provider, which is not configured`);
    return factory(model);
  }
}

/** A router with only the provider that the resolved config actually has credentials for. */
export function buildRouter(
  cfg: LlmConfig,
  deps: { fetchImpl?: FetchLike; gemini?: GeminiDeps } = {},
): ModelRouter {
  if (cfg.provider === "google") {
    return new ModelRouter({
      google: (model) => createGeminiProvider({ model, apiKey: cfg.apiKey, vertex: cfg.vertex }, deps.gemini),
    });
  }
  return new ModelRouter({
    openai_compat: (model) =>
      createOpenAICompatibleProvider({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model }, deps.fetchImpl),
  });
}
