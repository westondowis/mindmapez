/**
 * Structural voice mirroring. Reads how the user builds sentences (length, openings, closings, framing devices,
 * formality and directness) and which stock phrases they never use. Nothing is kept as a vocabulary chip: the
 * output is measured traits, negative rules and a few complete quotes. Pure: no I/O and no model calls.
 */

export type MirroringLevel = "off" | "subtle" | "natural";
/** "import" is a reference file or pasted AI output. It is read only when the user opts in. */
export type SampleSource = "voice" | "chat" | "note" | "import";
export type StyleSample = { text: string; source: SampleSource };
export type Opening = "claim" | "question" | "first-person" | "second-person" | "conjunction" | "command";
export type Closing = "question" | "call-to-action" | "statement";
export type Framing = "contrast" | "drill" | "checklist" | "triad" | "questions";
export type StyleTraits = {
  /** Mean words per sentence, rounded. */
  avgWords: number;
  cadence: "punchy" | "measured" | "flowing";
  /** Share of sentences of three words or fewer, 0 to 1. */
  fragmentShare: number;
  opening: Opening | null;
  closing: Closing | null;
  framing: Framing[];
  formality: "casual" | "neutral" | "formal";
  directness: "direct" | "balanced" | "hedged";
};
export type StyleQuote = { text: string; source: SampleSource };
export type StyleProfile = {
  sampleCount: number;
  sourceCounts: Record<SampleSource, number>;
  traits: StyleTraits;
  /** Negative style rules: stock phrases this person never uses. */
  avoid: string[];
  summary: string;
  /** At most MAX_QUOTES complete sentences. Never cut mid-sentence. */
  quotes: StyleQuote[];
  /** At most MAX_RAW scrubbed samples, for the collapsed "raw samples" disclosure. */
  rawSamples: StyleSample[];
  learnedAt: string;
};

export const MIN_SAMPLES = 3;
export const MAX_QUOTES = 3;
export const MAX_RAW = 8;
export const STYLE_EVERY_N_TURNS = 6;
/** Voice and assistant turns carry more weight than typed notes when choosing quotes. */
export const SOURCE_WEIGHT: Record<SampleSource, number> = { voice: 3, chat: 3, note: 1, import: 1 };
/** Stock AI-style phrases. A phrase is offered as a negative rule only when the user never says it. */
export const STOCK_PHRASES = [
  "delve",
  "game-changer",
  "great question",
  "it's important to note",
  "in today's fast-paced world",
  "at the end of the day",
  "moving forward",
  "circle back",
  "dive into",
  "leverage",
  "seamless",
  "robust",
  "synergy",
] as const;

export const isLevel = (v: unknown): v is MirroringLevel => v === "off" || v === "subtle" || v === "natural";

/** Strip emails, phone numbers and long digit runs before anything is analysed, quoted or stored. */
export function scrubPII(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]")
    .replace(/\b\d{5,}\b/g, "[number]");
}

/**
 * Keep the samples the profile may learn from. Imported samples are dropped unless the user opted in.
 * Line breaks are kept (checklists are structure); spaces are collapsed; PII is scrubbed.
 */
export function selectStyleSamples(samples: StyleSample[], includeImports: boolean): StyleSample[] {
  const out: StyleSample[] = [];
  for (const s of samples) {
    if (s.source === "import" && !includeImports) continue;
    const text = scrubPII(s.text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim());
    if (text) out.push({ text, source: s.source });
  }
  return out;
}

/** Whole sentences of a sample, whitespace collapsed. A trailing fragment without punctuation is kept as-is. */
export function splitSentences(text: string): string[] {
  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return [];
  return (t.match(/[^.!?]+(?:[.!?]+|$)/g) ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
}

export function wordCount(sentence: string): number {
  return sentence.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

const COMMAND = /^(do|don't|dont|stop|make|get|let's|lets|start|find|keep|call|send|go|take|check|pick|focus|try|write|build|use|put|set|pull|cut|ask|tell|show|never|always)\b/i;
const CONTRAST = /\b(?:not|isn't|aren't|wasn't|don't|doesn't|never)\b[^.!?\n]{0,60}?\b(?:but|instead)\b|\b\w+,\s+not\s+\w+/i;
const TRIAD = /\b\w+,\s+\w+,?\s+(?:and|or)\s+\w+\b/i;
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)]|\[[ xX]\])\s+\S/;
const CONTRACTION = /\b\w+['’](?:s|re|ve|ll|d|t|m)\b/gi;
const SLANG = /\b(?:gonna|wanna|yeah|nah|yep|nope|kinda|sorta|dude|bro|lol|ok|okay)\b/gi;
const HEDGE = /\b(?:maybe|perhaps|probably|i think|i guess|i feel like|kind of|sort of|might|could be|seems like|i suppose)\b/gi;

function openingOf(sentence: string): Opening {
  if (/\?$/.test(sentence)) return "question";
  if (/^(i|i'm|i’m|i've|i'll|i'd|my|me)\b/i.test(sentence)) return "first-person";
  if (/^(you|your|you're|you've)\b/i.test(sentence)) return "second-person";
  if (/^(so|and|but|because|or)\b/i.test(sentence)) return "conjunction";
  if (COMMAND.test(sentence)) return "command";
  return "claim";
}

function closingOf(sentence: string): Closing {
  if (/\?$/.test(sentence)) return "question";
  if (COMMAND.test(sentence)) return "call-to-action";
  return "statement";
}

/** The most common value, only when it covers at least `minShare` of the samples. */
function dominant<T extends string>(items: T[], minShare = 0.4): T | null {
  if (!items.length) return null;
  const counts = new Map<T, number>();
  for (const i of items) counts.set(i, (counts.get(i) ?? 0) + 1);
  let best: T | null = null;
  let bestN = 0;
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return best !== null && bestN / items.length >= minShare ? best : null;
}

/** Three or more consecutive sentences that open with the same word: "Do this. Do that. Do the rest." */
function hasDrill(sentences: string[]): boolean {
  const firsts = sentences.map((s) => (s.split(/\s+/)[0] ?? "").toLowerCase().replace(/[^\p{L}']/gu, ""));
  for (let i = 0; i + 2 < firsts.length; i++) {
    const f = firsts[i] ?? "";
    if (f.length >= 2 && f === firsts[i + 1] && f === firsts[i + 2]) return true;
  }
  return false;
}

function framingOf(text: string, sentences: string[]): Framing[] {
  const found: Framing[] = [];
  if (CONTRAST.test(text)) found.push("contrast");
  if (hasDrill(sentences)) found.push("drill");
  if (text.split("\n").filter((l) => LIST_LINE.test(l)).length >= 2) found.push("checklist");
  if (TRIAD.test(text)) found.push("triad");
  const questions = sentences.filter((s) => /\?$/.test(s)).length;
  if (sentences.length >= 3 && questions / sentences.length >= 0.3) found.push("questions");
  return found;
}

/**
 * Measure how the samples are built. Vocabulary is ignored except for the hedge, slang and contraction counts that
 * feed tone. Pure and deterministic.
 */
export function analyzeTraits(samples: StyleSample[]): StyleTraits {
  const perSample = samples.map((s) => ({ text: s.text, sentences: splitSentences(s.text) })).filter((x) => x.sentences.length > 0);
  const sentences = perSample.flatMap((x) => x.sentences);
  const lengths = sentences.map(wordCount).filter((n) => n > 0);
  const avgWords = lengths.length ? Math.round(lengths.reduce((a, b) => a + b, 0) / lengths.length) : 0;
  const fragmentShare = lengths.length ? lengths.filter((n) => n <= 3).length / lengths.length : 0;
  const cadence: StyleTraits["cadence"] = avgWords <= 9 ? "punchy" : avgWords <= 16 ? "measured" : "flowing";

  const opening = dominant(perSample.map((x) => openingOf(x.sentences[0] ?? "")));
  const closing = dominant(perSample.map((x) => closingOf(x.sentences[x.sentences.length - 1] ?? "")));

  const framingCounts = new Map<Framing, number>();
  for (const x of perSample) {
    for (const f of framingOf(x.text, x.sentences)) framingCounts.set(f, (framingCounts.get(f) ?? 0) + 1);
  }
  const need = Math.max(2, Math.ceil(perSample.length * 0.3));
  const framing = [...framingCounts.entries()].filter(([, n]) => n >= need).map(([f]) => f);

  const all = perSample.map((x) => x.text).join("\n");
  const sentenceCount = Math.max(1, sentences.length);
  const contractions = (all.match(CONTRACTION) ?? []).length / sentenceCount;
  const slang = (all.match(SLANG) ?? []).length / sentenceCount;
  const exclaim = (all.match(/!/g) ?? []).length / sentenceCount;
  const casualScore = contractions + slang * 2 + exclaim;
  const formality: StyleTraits["formality"] = casualScore >= 0.5 ? "casual" : avgWords >= 16 && casualScore < 0.15 ? "formal" : "neutral";

  const hedges = (all.match(HEDGE) ?? []).length / sentenceCount;
  const directness: StyleTraits["directness"] = hedges >= 0.25 ? "hedged" : hedges < 0.05 ? "direct" : "balanced";

  return { avgWords, cadence, fragmentShare: Math.round(fragmentShare * 100) / 100, opening, closing, framing, formality, directness };
}

/** Negative rules: stock phrases that appear nowhere in the user's samples. At most five. */
export function avoidedPhrases(samples: StyleSample[]): string[] {
  const all = samples.map((s) => s.text.toLowerCase().replace(/’/g, "'")).join("\n");
  return STOCK_PHRASES.filter((p) => !all.includes(p.toLowerCase())).slice(0, 5);
}

/** A whole sentence that is safe to show: complete, in a readable length, with no scrub placeholders. */
export function isQuotable(sentence: string): boolean {
  return (
    sentence.length >= 30 &&
    sentence.length <= 220 &&
    /[.!?]$/.test(sentence) &&
    /^[\p{L}\p{N}"“'(]/u.test(sentence) &&
    !/[[\]{}<>]/.test(sentence) &&
    wordCount(sentence) >= 5
  );
}

/** Up to `max` complete sentences, one per sample, strongest sources first. Never truncates a sentence. */
export function pickQuotes(samples: StyleSample[], max = MAX_QUOTES): StyleQuote[] {
  const ranked = [...samples].sort((a, b) => SOURCE_WEIGHT[b.source] - SOURCE_WEIGHT[a.source]);
  const out: StyleQuote[] = [];
  const seen = new Set<string>();
  for (const s of ranked) {
    if (out.length >= max) break;
    const quote = splitSentences(s.text).find((q) => isQuotable(q) && !seen.has(q));
    if (!quote) continue;
    seen.add(quote);
    out.push({ text: quote, source: s.source });
  }
  return out;
}

const OPENING_LABEL: Record<Opening, string> = {
  claim: "Opens with a claim.",
  question: "Opens with a question.",
  "first-person": "Opens in the first person.",
  "second-person": "Speaks to you directly.",
  conjunction: "Often starts with so, and, or but.",
  command: "Opens with a direct instruction.",
};
const DIRECTNESS_LABEL: Record<StyleTraits["directness"], string> = {
  direct: "speaks directly",
  balanced: "balanced directness",
  hedged: "often hedges",
};
const FRAMING_LABEL: Record<Framing, string> = {
  contrast: "contrasts (not X, but Y)",
  drill: "repeated drills",
  checklist: "checklists",
  triad: "three-part lists",
  questions: "questions",
};

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

const OPENING_NAME: Record<Opening, string> = {
  claim: "A claim",
  question: "A question",
  "first-person": "First person (I)",
  "second-person": "Speaks to you (you)",
  conjunction: "So, and, but",
  command: "A direct instruction",
};
const CLOSING_NAME: Record<Closing, string> = {
  question: "Often a question",
  "call-to-action": "Often a call to action",
  statement: "Usually a statement",
};

/** The structured attributes as label and value pairs, for the card. Same facts as the summary, laid out. */
export function traitRows(t: StyleTraits, avoid: string[]): { label: string; value: string }[] {
  return [
    { label: "Sentences", value: t.avgWords > 0 ? `About ${t.avgWords} words · ${t.cadence}` : "Not enough text yet" },
    { label: "Openings", value: t.opening ? OPENING_NAME[t.opening] : "No single pattern" },
    { label: "Closings", value: t.closing ? CLOSING_NAME[t.closing] : "No single pattern" },
    { label: "Framing", value: t.framing.length ? joinList(t.framing.map((f) => FRAMING_LABEL[f])) : "None consistent" },
    { label: "Tone", value: `${t.formality[0]?.toUpperCase()}${t.formality.slice(1)}; ${DIRECTNESS_LABEL[t.directness]}` },
    { label: "Never uses", value: avoid.length ? avoid.map((p) => `“${p}”`).join(", ") : "Nothing flagged" },
  ];
}

/** The concise voice summary shown on the card and sent to the assistant. Built from traits, not from a model. */
export function summarize(t: StyleTraits, avoid: string[]): string {
  const parts: string[] = [];
  if (t.avgWords > 0) {
    parts.push(
      t.cadence === "punchy"
        ? `Short, punchy sentences (about ${t.avgWords} words).`
        : t.cadence === "measured"
          ? `Measured sentences (about ${t.avgWords} words).`
          : `Longer, flowing sentences (about ${t.avgWords} words).`,
    );
  }
  if (t.opening) parts.push(OPENING_LABEL[t.opening]);
  if (t.closing === "question") parts.push("Often closes with a question.");
  if (t.closing === "call-to-action") parts.push("Often ends on a direct call to action.");
  if (t.framing.length) parts.push(`Leans on ${joinList(t.framing.map((f) => FRAMING_LABEL[f]))}.`);
  const tone = `${t.formality[0]?.toUpperCase()}${t.formality.slice(1)} tone`;
  parts.push(`${tone}; ${DIRECTNESS_LABEL[t.directness]}.`);
  if (avoid.length) parts.push(`Never uses stock phrases like ${avoid.slice(0, 2).map((p) => `"${p}"`).join(" or ")}.`);
  return parts.join(" ");
}

/** Keep the longest prefix of whole sentences that fits in `max` characters. Empty when the first sentence does not fit. */
function capAtSentence(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  return end > 0 ? cut.slice(0, end + 1) : "";
}

/**
 * Learn a profile from scrubbed samples. Null when there are fewer than MIN_SAMPLES usable samples.
 * Callers pass samples already filtered by selectStyleSamples.
 */
export function buildStyleProfile(samples: StyleSample[], learnedAt = new Date().toISOString()): StyleProfile | null {
  const usable = samples.filter((s) => s.text.trim().length > 0);
  if (usable.length < MIN_SAMPLES) return null;
  const traits = analyzeTraits(usable);
  const avoid = avoidedPhrases(usable);
  const sourceCounts: Record<SampleSource, number> = { voice: 0, chat: 0, note: 0, import: 0 };
  for (const s of usable) sourceCounts[s.source] += 1;
  const byWeight = [...usable].sort((a, b) => SOURCE_WEIGHT[b.source] - SOURCE_WEIGHT[a.source]);
  const rawSamples = byWeight
    .slice(0, MAX_RAW)
    .map((s) => ({ source: s.source, text: capAtSentence(s.text, 280) }))
    .filter((s) => s.text.length > 0);
  return {
    sampleCount: usable.length,
    sourceCounts,
    traits,
    avoid,
    summary: summarize(traits, avoid),
    quotes: pickQuotes(byWeight),
    rawSamples,
    learnedAt,
  };
}

const SOURCES: readonly SampleSource[] = ["voice", "chat", "note", "import"];
const OPENINGS: readonly Opening[] = ["claim", "question", "first-person", "second-person", "conjunction", "command"];
const CLOSINGS: readonly Closing[] = ["question", "call-to-action", "statement"];
const FRAMINGS: readonly Framing[] = ["contrast", "drill", "checklist", "triad", "questions"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | null => (allowed.includes(v as T) ? (v as T) : null);

/** Validate a stored profile (jsonb). Null for anything that is not a complete, well-formed profile. */
export function parseStoredProfile(raw: unknown): StyleProfile | null {
  if (!isObj(raw) || !isObj(raw.traits) || typeof raw.summary !== "string") return null;
  const t = raw.traits;
  const cadence = oneOf(t.cadence, ["punchy", "measured", "flowing"] as const);
  const formality = oneOf(t.formality, ["casual", "neutral", "formal"] as const);
  const directness = oneOf(t.directness, ["direct", "balanced", "hedged"] as const);
  if (!cadence || !formality || !directness || typeof t.avgWords !== "number") return null;
  const counts = isObj(raw.sourceCounts) ? raw.sourceCounts : {};
  const sourceCounts = { voice: 0, chat: 0, note: 0, import: 0 } as Record<SampleSource, number>;
  for (const s of SOURCES) sourceCounts[s] = typeof counts[s] === "number" ? Math.max(0, counts[s]) : 0;
  const quotes = (Array.isArray(raw.quotes) ? raw.quotes : [])
    .filter(isObj)
    .map((q) => ({ text: typeof q.text === "string" ? q.text : "", source: oneOf(q.source, SOURCES) ?? "chat" }))
    .filter((q) => q.text.length > 0)
    .slice(0, MAX_QUOTES);
  const rawSamples = (Array.isArray(raw.rawSamples) ? raw.rawSamples : [])
    .filter(isObj)
    .map((s) => ({ text: typeof s.text === "string" ? s.text : "", source: oneOf(s.source, SOURCES) ?? "chat" }))
    .filter((s) => s.text.length > 0)
    .slice(0, MAX_RAW);
  return {
    sampleCount: typeof raw.sampleCount === "number" ? raw.sampleCount : 0,
    sourceCounts,
    traits: {
      avgWords: Math.max(0, Math.round(t.avgWords)),
      cadence,
      fragmentShare: typeof t.fragmentShare === "number" ? t.fragmentShare : 0,
      opening: oneOf(t.opening, OPENINGS),
      closing: oneOf(t.closing, CLOSINGS),
      framing: (Array.isArray(t.framing) ? t.framing : []).filter((f): f is Framing => FRAMINGS.includes(f as Framing)),
      formality,
      directness,
    },
    avoid: (Array.isArray(raw.avoid) ? raw.avoid : []).filter((a): a is string => typeof a === "string").slice(0, 5),
    summary: raw.summary,
    quotes,
    rawSamples,
    learnedAt: typeof raw.learnedAt === "string" ? raw.learnedAt : "",
  };
}

const q = (s: string) => `'${s}'`;

/**
 * The prompt block for the assistant. Empty when mirroring is off or nothing has been learned.
 * subtle: the summary, negative rules and one quote. natural: structure, framing and up to three quotes.
 */
export function buildMirroringBlock(o: { level: MirroringLevel; profile: StyleProfile | null }): string {
  const p = o.profile;
  if (o.level === "off" || !p || !p.summary) return "";
  const subtle = o.level === "subtle";
  const lines = ["CONVERSATIONAL CADENCE & VERBIAGE MIRRORING", `How this person talks: ${p.summary}`];
  if (!subtle && p.traits.framing.length) {
    lines.push(`Framing they use: ${joinList(p.traits.framing.map((f) => FRAMING_LABEL[f]))}.`);
  }
  const quotes = subtle ? p.quotes.slice(0, 1) : p.quotes.slice(0, MAX_QUOTES);
  if (quotes.length) {
    lines.push("Complete sentences they wrote, for rhythm only (never copy them):", ...quotes.map((x) => `- "${x.text}"`));
  }
  lines.push(
    "Rules: match their sentence length, openings and directness. Mirror structure and tone, not catchphrases.",
    subtle ? "Mirror lightly. Never force their structure into a reply." : "Use their framing only where it genuinely fits the moment.",
  );
  if (p.avoid.length) lines.push(`Never use these stock phrases: ${p.avoid.slice(0, 3).map(q).join(", ")}.`);
  lines.push("Never lose clarity when giving facts or numbers.");
  return lines.join("\n");
}
