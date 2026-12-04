/** Pure helpers for adaptive voice mirroring: sample weighting, PII scrubbing, JSON parsing, prompt block. */

export type MirroringLevel = "off" | "subtle" | "natural";
export type SampleSource = "voice" | "chat" | "note";
export type StyleSample = { text: string; source: SampleSource };
export type SignaturePhrase = { phrase: string; context: string; weight: number };
export type StyleExcerpt = { text: string; sourceType: SampleSource; capturedAt: string };
export type Distilled = { profile: string; phrases: SignaturePhrase[]; excerpts: StyleExcerpt[] };

/** Memory types that are the user's own words. Everything else (csv, pdf, docx, html, email, webpage...) is excluded. */
export const OWN_VOICE_MEMORY_TYPES = ["voice", "text"] as const;
export const STYLE_EVERY_N_TURNS = 6;
export const isLevel = (v: unknown): v is MirroringLevel => v === "off" || v === "subtle" || v === "natural";

/** Voice and spoken/typed assistant turns count 3x; typed notes 1x. */
export const SOURCE_WEIGHT: Record<SampleSource, number> = { voice: 3, chat: 3, note: 1 };

/** Strip emails, phone numbers and long digit runs before anything is stored or sent to the model. */
export function scrubPII(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]")
    .replace(/\b\d{5,}\b/g, "[number]");
}

/** One labelled line per sample ("[voice x3] ...") so the model can weigh sources without repeating tokens. */
export function formatSamples(samples: StyleSample[], maxChars = 300): string {
  return samples
    .map((s) => ({ ...s, text: scrubPII(s.text.replace(/\s+/g, " ").trim()).slice(0, maxChars) }))
    .filter((s) => s.text.length > 0)
    .map((s) => `- [${s.source} x${SOURCE_WEIGHT[s.source]}] ${s.text}`)
    .join("\n");
}

function firstJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (ch === "\\") i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return raw.slice(start, i + 1);
  }
  return null;
}

const str = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** Validate the model's JSON: profile text, <=10 phrases, <=6 scrubbed excerpts. Null when unusable. */
export function parseDistillation(raw: string, now = new Date().toISOString()): Distilled | null {
  const json = firstJsonObject(raw);
  if (!json) return null;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
  const profile = str(v.profile, 700);
  if (!profile) return null;
  const phrases: SignaturePhrase[] = [];
  for (const p of Array.isArray(v.signaturePhrases) ? v.signaturePhrases : []) {
    const o = (typeof p === "string" ? { phrase: p } : p) as Record<string, unknown>;
    const phrase = str(o?.phrase, 60);
    if (!phrase) continue;
    const weight = Number(o.weight);
    phrases.push({ phrase, context: str(o.context, 120), weight: Number.isFinite(weight) && weight > 0 ? Math.min(weight, 10) : 1 });
  }
  const excerpts: StyleExcerpt[] = [];
  for (const e of Array.isArray(v.verbatimExcerpts) ? v.verbatimExcerpts : []) {
    const o = (typeof e === "string" ? { text: e } : e) as Record<string, unknown>;
    const text = scrubPII(str(o?.text, 240));
    if (!text) continue;
    const t = o.sourceType;
    excerpts.push({ text, sourceType: t === "voice" || t === "chat" || t === "note" ? t : "chat", capturedAt: now });
  }
  return { profile, phrases: phrases.slice(0, 10), excerpts: excerpts.slice(0, 6) };
}

/** Merge fresh phrases into the old list: dedupe, drop anything the user removed, keep the 10 heaviest. */
export function mergePhrases(prev: SignaturePhrase[], next: SignaturePhrase[], removed: string[]): SignaturePhrase[] {
  const gone = new Set(removed.map((r) => r.toLowerCase()));
  const map = new Map<string, SignaturePhrase>();
  for (const p of [...prev, ...next]) {
    const key = p.phrase.toLowerCase();
    if (gone.has(key)) continue;
    const old = map.get(key);
    map.set(key, old ? { ...p, weight: old.weight + p.weight } : p);
  }
  return [...map.values()].sort((a, b) => b.weight - a.weight).slice(0, 10);
}

/**
 * The "Conversational Cadence & Verbiage Mirroring" prompt block. Empty when mirroring is off or nothing is learned yet.
 * subtle: profile + one excerpt, phrases rarely. natural: profile + all phrases + all excerpts.
 */
export function buildMirroringBlock(o: { level: MirroringLevel; profile: string | null; phrases: SignaturePhrase[]; excerpts: StyleExcerpt[] }): string {
  const profile = o.profile?.trim();
  if (o.level === "off" || !profile) return "";
  const subtle = o.level === "subtle";
  const lines = ["CONVERSATIONAL CADENCE & VERBIAGE MIRRORING", `How this person talks: ${profile}`];
  if (o.phrases.length) lines.push(`Phrases they genuinely use: ${o.phrases.map((p) => `"${p.phrase}"`).join(", ")}`);
  const ex = subtle ? o.excerpts.slice(0, 1) : o.excerpts.slice(0, 6);
  if (ex.length) lines.push("Examples of how the user naturally talks and phrases things:", ...ex.map((e) => `- "${e.text}"`));
  lines.push(
    "Rules: match their energy, sentence length, directness and vocabulary the way a sharp friend picks up your lingo over time.",
    subtle
      ? "Mirror lightly. Use one of their phrases only rarely and only when it truly fits."
      : "Weave in at most one of their phrases or habits, only when it genuinely fits the moment.",
    "Never force catchphrases into every reply, never mimic profanity beyond their own casual energy, and never lose clarity when giving facts or numbers.",
  );
  return lines.join("\n");
}
