import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql } from "@/lib/db";
import {
  STYLE_EVERY_N_TURNS,
  buildMirroringBlock,
  formatSamples,
  isLevel,
  mergePhrases,
  parseDistillation,
  type MirroringLevel,
  type SignaturePhrase,
  type StyleExcerpt,
  type StyleSample,
} from "@/lib/personality";
import { llmChat } from "./ai";
import { ensureUserSettings } from "./seed";

type Row = {
  voice_style_profile: string | null;
  signature_phrases_json: SignaturePhrase[] | string | null;
  style_excerpts_json: StyleExcerpt[] | string | null;
  style_removed_json: string[] | string | null;
  mirroring_intensity: string | null;
};

const arr = <T,>(v: unknown): T[] => {
  if (Array.isArray(v)) return v as T[];
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? (p as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
};

async function loadRow(userId: string): Promise<Row | null> {
  const sql = await getSql();
  const rows = await sql<Row>`
    select voice_style_profile, signature_phrases_json, style_excerpts_json, style_removed_json, mirroring_intensity
    from user_settings where user_id = ${userId}
  `;
  return rows[0] ?? null;
}

/** The prompt block for askAssistant (voice and text). Empty string when off or nothing learned. Never throws. */
export async function personalityPromptBlock(userId: string): Promise<{ block: string; level: MirroringLevel }> {
  try {
    const r = await loadRow(userId);
    const level: MirroringLevel = isLevel(r?.mirroring_intensity) ? r.mirroring_intensity : "natural";
    if (!r) return { block: "", level };
    return {
      level,
      block: buildMirroringBlock({ level, profile: r.voice_style_profile, phrases: arr<SignaturePhrase>(r.signature_phrases_json), excerpts: arr<StyleExcerpt>(r.style_excerpts_json) }),
    };
  } catch {
    return { block: "", level: "natural" };
  }
}

/**
 * Re-learn how the user talks. Voice recordings and the user's own assistant messages count 3x, typed notes 1x;
 * imported files (csv, pdf, docx, html, email, webpage) are never read. Best effort, never throws.
 */
export async function distillUserPersonality(userId: string): Promise<boolean> {
  try {
    const sql = await getSql();
    const said = await sql<{ content: string }>`
      select content from assistant_messages where user_id = ${userId} and role = 'user' order by created_at desc limit 25
    `;
    const voice = await sql<{ body: string }>`
      select body from memories where user_id = ${userId} and memory_type = 'voice'
        and not exists (select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved' and r.source_kind <> 'voice' and r.raw = memories.transcript) order by created_at desc limit 12
    `;
    const notes = await sql<{ body: string }>`
      select body from memories where user_id = ${userId} and memory_type = 'text'
        and not exists (select 1 from pending_reviews r where r.user_id = memories.user_id and r.status = 'approved' and r.source_kind <> 'voice' and r.raw = memories.transcript) order by created_at desc limit 8
    `;
    const samples: StyleSample[] = [
      ...voice.map((r) => ({ text: r.body, source: "voice" as const })),
      ...said.map((r) => ({ text: r.content, source: "chat" as const })),
      ...notes.map((r) => ({ text: r.body, source: "note" as const })),
    ];
    const formatted = formatSamples(samples);
    if (samples.length < 3 || !formatted) return false;
    const prev = await loadRow(userId);
    const ai = await llmChat(
      [
        {
          role: "system",
          content:
            'Analyze how this person talks. Samples are tagged with a weight (x3 = their own speech or chat, weigh heavily; x1 = typed notes). Reply with ONLY JSON: {"profile": "about 80 words, instructions for an assistant that should mirror them: pacing (punchy vs analytical), formality, humor, emotional directness, how they frame decisions", "signaturePhrases": [{"phrase": "...", "context": "when they say it", "weight": 1-5}], "verbatimExcerpts": [{"text": "1-2 sentences, exact words", "sourceType": "voice|chat|note"}]}. At most 10 phrases, only ones that recur across several samples. 5 to 6 excerpts that best capture their authentic rhythm. Remove phone numbers, emails and other personal identifiers from excerpts.',
        },
        { role: "user", content: `${prev?.voice_style_profile ? `Current profile: ${prev.voice_style_profile}\n\n` : ""}Samples:\n${formatted}` },
      ],
      { maxTokens: 900, temperature: 0.3, timeoutMs: 30000 },
    );
    if (!ai.ok) return false;
    const d = parseDistillation(ai.text);
    if (!d) return false;
    const removed = arr<string>(prev?.style_removed_json);
    const phrases = mergePhrases(arr<SignaturePhrase>(prev?.signature_phrases_json), d.phrases, removed);
    await sql`
      update user_settings set voice_style_profile = ${d.profile},
        signature_phrases_json = ${JSON.stringify(phrases)}::jsonb,
        style_excerpts_json = ${JSON.stringify(d.excerpts)}::jsonb
      where user_id = ${userId}
    `;
    return true;
  } catch {
    return false;
  }
}

/** Count one assistant turn; every few turns, re-learn in the background so the reply is never delayed. */
export async function noteAssistantTurn(userId: string): Promise<void> {
  try {
    const sql = await getSql();
    const rows = await sql<{ n: number }>`
      update user_settings set style_turn_count = style_turn_count + 1 where user_id = ${userId} returning style_turn_count as n
    `;
    const n = Number(rows[0]?.n ?? 0);
    if (n > 0 && n % STYLE_EVERY_N_TURNS === 0) void distillUserPersonality(userId);
  } catch {
    // counter is best effort
  }
}

export const getPersonality = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const r = await loadRow(context.userId);
    return {
      level: (isLevel(r?.mirroring_intensity) ? r.mirroring_intensity : "natural") as MirroringLevel,
      profile: r?.voice_style_profile ?? null,
      phrases: arr<SignaturePhrase>(r?.signature_phrases_json),
      excerpts: arr<StyleExcerpt>(r?.style_excerpts_json),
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

export const removeSignaturePhrase = createServerFn({ method: "POST" })
  .validator((d: { phrase: string }) => d)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const phrase = String(data.phrase ?? "").trim().toLowerCase();
    if (!phrase) return { ok: false as const };
    const r = await loadRow(context.userId);
    const phrases = arr<SignaturePhrase>(r?.signature_phrases_json).filter((p) => p.phrase.toLowerCase() !== phrase);
    const removed = [...new Set([...arr<string>(r?.style_removed_json), phrase])].slice(-50);
    const sql = await getSql();
    await sql`update user_settings set signature_phrases_json = ${JSON.stringify(phrases)}::jsonb, style_removed_json = ${JSON.stringify(removed)}::jsonb where user_id = ${context.userId}`;
    return { ok: true as const };
  });

export const refreshPersonality = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => ({ ok: await distillUserPersonality(context.userId) }));

export const resetPersonality = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await getSql();
    await sql`
      update user_settings set voice_style_profile = null, signature_phrases_json = '[]'::jsonb,
        style_excerpts_json = '[]'::jsonb, style_removed_json = '[]'::jsonb, style_turn_count = 0
      where user_id = ${context.userId}
    `;
    return { ok: true as const };
  });
