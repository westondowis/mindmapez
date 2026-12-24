import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql } from "@/lib/db";
import {
  STYLE_EVERY_N_TURNS,
  buildMirroringBlock,
  buildStyleProfile,
  driftCheck,
  ingestCounts,
  isLevel,
  isStyleMode,
  mergeRefinedProfile,
  parseStoredProfile,
  selectStyleSamples,
  type MirroringLevel,
  type RefinementState,
  type SampleSource,
  type StyleProfile,
  type StyleSample,
} from "@/lib/personality";
import { ensureUserSettings } from "./seed";

type Sql = Awaited<ReturnType<typeof getSql>>;

export type Row = {
  style_profile_json: unknown;
  style_baseline_snapshot_json: unknown;
  mirroring_intensity: string | null;
  style_include_imports: boolean | null;
  style_mode: string | null;
  style_last_refined_at: string | Date | null;
  style_last_refined_provider: string | null;
  style_last_refined_model: string | null;
  style_chars_since_llm: number | string | null;
  style_items_since_llm: number | string | null;
};

/** jsonb may arrive parsed or as text, depending on the driver. */
export function asJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

export async function loadRow(userId: string): Promise<Row | null> {
  const sql = await getSql();
  const rows = await sql<Row>`
    select style_profile_json, style_baseline_snapshot_json, mirroring_intensity, style_include_imports,
           style_mode, style_last_refined_at, style_last_refined_provider, style_last_refined_model,
           style_chars_since_llm, style_items_since_llm
    from user_settings where user_id = ${userId}
  `;
  return rows[0] ?? null;
}

/** Drift counters and provenance, read from a settings row. A missing row reads as a fresh rules-only voice. */
export function refinementOf(r: Row | null): RefinementState {
  return {
    mode: r && isStyleMode(r.style_mode) ? r.style_mode : "rules",
    lastRefinedAt: r?.style_last_refined_at ? new Date(r.style_last_refined_at).toISOString() : null,
    lastRefinedProvider: r?.style_last_refined_provider ?? null,
    lastRefinedModel: r?.style_last_refined_model ?? null,
    charsSinceLlm: Number(r?.style_chars_since_llm ?? 0),
    itemsSinceLlm: Number(r?.style_items_since_llm ?? 0),
  };
}

/**
 * The prompt block for askAssistant (voice and text). Empty string when off or nothing learned. Never throws.
 */
export async function personalityPromptBlock(userId: string): Promise<{ block: string; level: MirroringLevel }> {
  try {
    const r = await loadRow(userId);
    const level: MirroringLevel = r && isLevel(r.mirroring_intensity) ? r.mirroring_intensity : "natural";
    if (!r) return { block: "", level };
    const profile = parseStoredProfile(asJson(r.style_profile_json));
    return { level, block: buildMirroringBlock({ level, profile }) };
  } catch {
    return { block: "", level: "natural" };
  }
}

/**
 * The user's own words, newest first. Memories that came from imported material are flagged. The SQL leaves them
 * out unless the user opted in; selectStyleSamples checks again before anything is analysed.
 */
async function gatherSamples(userId: string, includeImports: boolean): Promise<StyleSample[]> {
  const sql = await getSql();
  const said = await sql<{ content: string }>`
    select content from assistant_messages where user_id = ${userId} and role = 'user' order by created_at desc limit 25
  `;
  const voice = await sql<{ body: string; imported: boolean }>`
    select body, exists (
      select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved'
        and r.source_kind <> 'voice' and r.raw = memories.transcript
    ) as imported
    from memories
    where user_id = ${userId} and memory_type = 'voice'
      and (${includeImports}::boolean or not exists (
        select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved'
          and r.source_kind <> 'voice' and r.raw = memories.transcript
      ))
    order by created_at desc limit 12
  `;
  const notes = await sql<{ body: string; imported: boolean }>`
    select body, exists (
      select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved'
        and r.source_kind <> 'voice' and r.raw = memories.transcript
    ) as imported
    from memories
    where user_id = ${userId} and memory_type = 'text'
      and (${includeImports}::boolean or not exists (
        select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved'
          and r.source_kind <> 'voice' and r.raw = memories.transcript
      ))
    order by created_at desc limit 8
  `;
  return [
    ...said.map((r) => ({ text: r.content, source: "chat" as const })),
    ...voice.map((r) => ({ text: r.body, source: r.imported ? ("import" as const) : ("voice" as const) })),
    ...notes.map((r) => ({ text: r.body, source: r.imported ? ("import" as const) : ("note" as const) })),
  ];
}

/**
 * The usable samples for a user, with imports only when opted in. The rules and LLM refinement both read this, so
 * they see exactly the same material.
 */
export async function loadUsableSamples(userId: string): Promise<{ usable: StyleSample[]; includeImports: boolean; row: Row | null }> {
  const row = await loadRow(userId);
  const includeImports = row?.style_include_imports === true;
  const usable = selectStyleSamples(await gatherSamples(userId, includeImports), includeImports);
  return { usable, includeImports, row };
}

/**
 * Re-learn how the user builds sentences. Deterministic: no model call. The rules baseline is stored on every
 * rebuild. When the voice was refined by an LLM, its words are kept on top of the fresh rules. Best effort, never
 * throws. True when a profile was saved.
 */
export async function distillUserPersonality(userId: string): Promise<boolean> {
  try {
    const sql = await getSql();
    const { usable, row } = await loadUsableSamples(userId);
    const rules = buildStyleProfile(usable);
    if (!rules) return false;
    const refined = refinementOf(row).mode === "llm_refined" ? parseStoredProfile(asJson(row?.style_profile_json)) : null;
    const active = mergeRefinedProfile(rules, refined);
    await sql`
      update user_settings set voice_style_profile = ${active.summary},
        style_profile_json = ${JSON.stringify(active)}::jsonb,
        style_baseline_snapshot_json = ${JSON.stringify(rules)}::jsonb,
        signature_phrases_json = '[]'::jsonb, style_excerpts_json = '[]'::jsonb
      where user_id = ${userId}
    `;
    return true;
  } catch {
    return false;
  }
}

/**
 * Count new material toward the next LLM sync. Imports count only when opted in. Pass the transaction handle when
 * the ingest is part of a write, so the count and the write land together or not at all.
 */
export async function recordIngest(sql: Sql, userId: string, text: string, source: SampleSource): Promise<void> {
  const rows = await sql<{ include: boolean | null }>`
    select style_include_imports as include from user_settings where user_id = ${userId}
  `;
  const c = ingestCounts(text, source, rows[0]?.include === true);
  if (c.items === 0) return;
  await sql`
    update user_settings set style_chars_since_llm = style_chars_since_llm + ${c.chars},
      style_items_since_llm = style_items_since_llm + ${c.items}
    where user_id = ${userId}
  `;
}

/**
 * Count one assistant turn and the words the user spoke in it. Every few turns, re-learn in the background so the
 * reply is never delayed.
 */
export async function noteAssistantTurn(userId: string, userText = ""): Promise<void> {
  try {
    const sql = await getSql();
    const rows = await sql<{ n: number }>`
      update user_settings set style_turn_count = style_turn_count + 1 where user_id = ${userId} returning style_turn_count as n
    `;
    const n = Number(rows[0]?.n ?? 0);
    if (userText.trim()) await recordIngest(sql, userId, userText, "chat");
    if (n > 0 && n % STYLE_EVERY_N_TURNS === 0) void distillUserPersonality(userId);
  } catch {
    // counter is best effort
  }
}

export const getPersonality = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const r = await loadRow(context.userId);
    const profile = parseStoredProfile(asJson(r?.style_profile_json));
    const state = refinementOf(r);
    return {
      level: (r && isLevel(r.mirroring_intensity) ? r.mirroring_intensity : "natural") as MirroringLevel,
      includeImports: r?.style_include_imports === true,
      profile,
      refinement: { ...state, drift: driftCheck(state, profile?.sampleCount ?? 0) },
    };
  });

export const setMirroringIntensity = createServerFn({ method: "POST" })
  .validator((d: { level: string }) => d)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    if (!isLevel(data.level)) return { ok: false as const };
    const sql = await getSql();
    await ensureUserSettings(sql, context.userId);
    await sql`update user_settings set mirroring_intensity = ${data.level} where user_id = ${context.userId}`;
    return { ok: true as const };
  });

/** Opt in or out of learning from imported reference files. Re-learns straight away so the profile matches. */
export const setStyleIncludeImports = createServerFn({ method: "POST" })
  .validator((d: { include: boolean }) => d)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const sql = await getSql();
    await ensureUserSettings(sql, context.userId);
    await sql`update user_settings set style_include_imports = ${data.include === true} where user_id = ${context.userId}`;
    const refreshed = await distillUserPersonality(context.userId);
    return { ok: true as const, refreshed };
  });

export const refreshPersonality = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => ({ ok: await distillUserPersonality(context.userId) }));

export const resetPersonality = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await sql`
      update user_settings set voice_style_profile = null, style_profile_json = '{}'::jsonb,
        signature_phrases_json = '[]'::jsonb, style_excerpts_json = '[]'::jsonb,
        style_removed_json = '[]'::jsonb, style_turn_count = 0,
        style_mode = 'rules', style_last_refined_at = null, style_last_refined_provider = null,
        style_last_refined_model = null, style_chars_since_llm = 0, style_items_since_llm = 0,
        style_baseline_snapshot_json = '{}'::jsonb
      where user_id = ${context.userId}
    `;
    return { ok: true as const };
  });
