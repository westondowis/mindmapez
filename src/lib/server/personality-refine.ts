import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { recordAudit } from "@/lib/connectors/service";
import { getSql, withTransaction } from "@/lib/db";
import { allowsChannel, normalizeCapabilities } from "@/lib/hub/capabilities";
import { hubSecret, openKey } from "@/lib/hub/crypto";
import { callProvider, type HubProvider } from "@/lib/hub/providers";
import { listAgents, loadAgent, principalOf } from "@/lib/hub/service";
import {
  REFINE_MAX_TOKENS,
  REFINE_TIMEOUT_MS,
  afterRefinement,
  afterRevert,
  buildRefinementPrompt,
  buildStyleProfile,
  interpretRefinement,
  mergeRefinedProfile,
  parseStoredProfile,
  selectRefineExcerpts,
} from "@/lib/personality";
import { asJson, loadRow, loadUsableSamples, refinementOf, type Row } from "./personality";

export type RefineResult =
  | { ok: true; summary: string; displayName: string; provider: string; model: string; refinedAt: string }
  | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/**
 * Refine the voice with one connected helper key. Runs only on an explicit click, never from the automatic refresh.
 * The key goes through the same owner-scoped lookup and checks as a hub send. Nothing is written unless the answer
 * passes the strict check, so a failed call leaves the rule-based voice exactly as it was.
 */
async function refineWithHelper(userId: string, helperKeyId: string): Promise<RefineResult> {
  const sql = await getSql();
  const secret = hubSecret();
  if (!secret) return fail("The server has no secret configured for sealing API keys.");

  const agent = await loadAgent(sql, userId, helperKeyId);
  if (!agent || agent.connector_status !== "active") return fail("That helper key is not connected. Add one in Helpers and connectors.");
  if (!agent.enabled) return fail(`${agent.display_name} is turned off.`);
  if (!allowsChannel(normalizeCapabilities(agent.capabilities), "chat")) {
    return fail(`${agent.display_name} is not set up for chat use. Change its uses in Helpers and connectors.`);
  }

  const { usable, includeImports, row } = await loadUsableSamples(userId);
  const rules = buildStyleProfile(usable);
  if (!rules) return fail("Not enough of your own words to refine yet.");
  const excerpts = selectRefineExcerpts(usable, includeImports);
  const prompt = buildRefinementPrompt({ profile: rules, excerpts });

  const apiKey = await openKey(agent.credential_enc, secret);
  if (!apiKey) return fail("The saved API key can no longer be read. Enter it again.");

  // Audit before the send, the same way a hub chat send is recorded.
  await recordAudit(sql, principalOf(agent), {
    action: "read",
    status: "allowed",
    toolName: "voice_refine",
    detail: { provider: agent.provider, model: agent.model, excerpt_count: excerpts.length, context_chars: prompt.user.length },
  });

  const consumed = refinementOf(row);
  const result = await callProvider(
    { provider: agent.provider as HubProvider, model: agent.model, baseUrl: agent.base_url, apiKey },
    prompt.system,
    [{ role: "user", content: prompt.user }],
    { maxTokens: REFINE_MAX_TOKENS, temperature: 0.2, timeoutMs: REFINE_TIMEOUT_MS },
  );
  const verdict = interpretRefinement(result, excerpts);
  if (!verdict.ok) return fail(`${verdict.reason} Your rule-based voice is unchanged.`);

  const refinedAt = new Date().toISOString();
  const active = mergeRefinedProfile(rules, verdict.value);
  await withTransaction(async (tx) => {
    // Re-read the counters under a row lock, so material that arrived during the call still counts toward the next sync.
    const cur = await tx<Row>`
      select style_profile_json, style_baseline_snapshot_json, mirroring_intensity, style_include_imports,
             style_mode, style_last_refined_at, style_last_refined_provider, style_last_refined_model,
             style_chars_since_llm, style_items_since_llm
      from user_settings where user_id = ${userId} for update
    `;
    const next = afterRefinement(refinementOf(cur[0] ?? null), {
      at: refinedAt,
      provider: agent.provider,
      model: agent.model,
      consumed: { chars: consumed.charsSinceLlm, items: consumed.itemsSinceLlm },
    });
    await tx`
      update user_settings set voice_style_profile = ${active.summary},
        style_profile_json = ${JSON.stringify(active)}::jsonb,
        style_baseline_snapshot_json = ${JSON.stringify(rules)}::jsonb,
        style_mode = ${next.mode},
        style_last_refined_at = ${next.lastRefinedAt},
        style_last_refined_provider = ${next.lastRefinedProvider},
        style_last_refined_model = ${next.lastRefinedModel},
        style_chars_since_llm = ${next.charsSinceLlm},
        style_items_since_llm = ${next.itemsSinceLlm}
      where user_id = ${userId}
    `;
  });
  return { ok: true, summary: verdict.value.summary, displayName: agent.display_name, provider: agent.provider, model: agent.model, refinedAt };
}

/** Connected helper keys that may be used for voice refinement: enabled, active, and granted chat use. */
export const listRefineKeys = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const agents = await listAgents(await getSql(), context.userId);
    return agents
      .filter((a) => a.enabled && allowsChannel(a.capabilities, "chat"))
      .map((a) => ({ id: a.id, displayName: a.displayName, provider: a.provider, model: a.model }));
  });

export const refineVoiceWithLlm = createServerFn({ method: "POST" })
  .validator((d: { helperKeyId: string }) => d)
  .middleware([authMiddleware])
  .handler(async ({ context, data }): Promise<RefineResult> => {
    if (typeof data.helperKeyId !== "string" || !data.helperKeyId || data.helperKeyId.length > 80) {
      return fail("Choose a connected helper key first.");
    }
    try {
      return await refineWithHelper(context.userId, data.helperKeyId);
    } catch {
      return fail("Refining failed before anything was saved. Your rule-based voice is unchanged.");
    }
  });

/**
 * Back to rule-based output. Restores the stored rules baseline, or rebuilds it from the samples when none is stored.
 * Clears the LLM lock-in; the last-sync provenance and the drift counters are kept.
 */
export const revertVoiceToRules = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    const row = await loadRow(context.userId);
    const baseline = parseStoredProfile(asJson(row?.style_baseline_snapshot_json));
    const active = baseline ?? buildStyleProfile((await loadUsableSamples(context.userId)).usable);
    const next = afterRevert(refinementOf(row));
    await sql`
      update user_settings set style_mode = ${next.mode},
        voice_style_profile = ${active?.summary ?? null},
        style_profile_json = ${JSON.stringify(active ?? {})}::jsonb
      where user_id = ${context.userId}
    `;
    return { ok: true as const, restored: active !== null };
  });
