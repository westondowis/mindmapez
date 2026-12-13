import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { organizeLocal, parseOrganizeJson } from "@/lib/organize";
import { MAX_AUTO_TAGS, sanitizeGeneratedTags } from "@/lib/tag-intel";
import type { OrganizeResult } from "@/lib/types";

export type LlmConfig = { apiKey: string; baseUrl: string; model: string };

/**
 * Provider-agnostic chat config (any OpenAI-compatible endpoint).
 * LLM_API_KEY selects a provider (default OpenAI); otherwise XAI_API_KEY keeps the xAI default.
 * LLM_BASE_URL and LLM_MODEL override either. Returns null when no key is configured.
 */
export function llmConfig(env: Record<string, string | undefined> = process.env): LlmConfig | null {
  const llmKey = env.LLM_API_KEY?.trim();
  const apiKey = llmKey || env.XAI_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (env.LLM_BASE_URL?.trim() || (llmKey ? "https://api.openai.com/v1" : "https://api.x.ai/v1")).replace(/\/+$/, "");
  const model = env.LLM_MODEL?.trim() || (llmKey ? "gpt-4o-mini" : "grok-4.5");
  return { apiKey, baseUrl, model };
}

/** OpenAI-compatible content parts; images go in as data URLs (vision models only). */
export type LlmContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail?: "auto" | "low" | "high" } };
export type LlmMessage = { role: "system" | "user" | "assistant"; content: string | LlmContentPart[] };

export async function llmChat(
  messages: LlmMessage[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const cfg = llmConfig();
  if (!cfg) return { ok: false, error: "AI is not available in this environment" };
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: opts.maxTokens ?? 700,
        temperature: opts.temperature ?? 0.4,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 25_000),
    });
    if (!res.ok) {
      return { ok: false, error: `LLM API error ${res.status}` };
    }
    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
    };
    return { ok: true, text: body.choices?.[0]?.message?.content ?? "" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "AI request failed" };
  }
}

/** @deprecated Use llmChat. Kept so older imports keep working. */
export const grokChat = llmChat;

export async function organizeMemory(
  raw: string,
  existingTitle?: string,
): Promise<OrganizeResult> {
  const fallback = organizeLocal(raw, existingTitle);
  const result = await llmChat(
    [
      {
        role: "system",
        content:
          "You organize a personal memory into structured JSON for a second-brain graph. Return ONLY JSON with keys: title, summary, tags (string[]), emotion (one of Excited, Inspired, Confident, Frustrated, Happy, Concerned, Motivated, Curious, Grateful, Calm, Proud, Anxious), importance (1-5), impact (low|medium|high|life_changing), kind (breakthrough|learning|success|problem|idea|archived), concepts (array of {name, kind} where kind is category|subcategory|topic|theme|person|place|emotion|lesson|pattern). Prefer durable concept names like Golf, Real Estate, Confidence. Keep title under 80 chars. Summary 1-2 sentences.",
      },
      { role: "user", content: raw.length > 12000 ? `${raw.slice(0, 12000)}\n\n[Imported document continues; total ${raw.length.toLocaleString()} characters.]` : raw },
    ],
    { maxTokens: 700, temperature: 0.2 },
  );
  if (!result.ok) return fallback;
  return parseOrganizeJson(result.text, fallback);
}

export async function suggestTags(raw: string, existing: string[] = []): Promise<string[]> {
  const fallback = organizeLocal(raw).tags;
  const result = await llmChat(
    [
      {
        role: "system",
        content:
          'You tag a personal memory for a second-brain graph. Return ONLY JSON {"tags": string[]} with AT MOST 4 tags, most important first. Each tag is a concrete noun or short noun phrase the text is really about (Golf, Seller Financing, Negotiation). Never use filler, verbs, adjectives, pronouns or contractions. Fewer is better than weak.',
      },
      {
        role: "user",
        content: `${existing.length ? `Existing tags to keep if still relevant: ${existing.join(", ")}\n\n` : ""}${raw.slice(0, 3500)}`,
      },
    ],
    { maxTokens: 300, temperature: 0.2 },
  );
  if (!result.ok) return fallback;
  try {
    const match = result.text.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match?.[0] ?? "{}") as { tags?: unknown };
    if (!Array.isArray(parsed.tags)) return fallback;
    const tags = sanitizeGeneratedTags(parsed.tags.map(String), MAX_AUTO_TAGS, raw);
    return tags.length ? tags : fallback;
  } catch {
    return fallback;
  }
}

export async function transcribeAudio(dataUrl: string): Promise<string | null> {
  if (process.env.LLM_API_KEY?.trim()) return transcribeSpeechText(dataUrl);
  const apiKey = process.env.XAI_API_KEY;
  if (!apiKey) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const header = dataUrl.slice(0, comma);
  const b64 = dataUrl.slice(comma + 1);
  const mime = /data:([^;]+)/.exec(header)?.[1] ?? "audio/webm";
  if (!/^audio\/(mp4|webm|ogg|wav|mpeg|x-m4a)$/i.test(mime) || b64.length > 8_000_000) return null;
  const bytes = Buffer.from(b64, "base64");
  if (!bytes.length || bytes.length > 6_000_000) return null;

  const form = new FormData();
  form.append("model", "whisper-1");
  form.append(
    "file",
    new Blob([bytes], { type: mime }),
    mime.includes("mp4") ? "audio.mp4" : "audio.webm",
  );

  try {
    const res = await fetch("https://api.x.ai/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { text?: string };
    return json.text?.trim() || null;
  } catch {
    return null;
  }
}


/** Longest reply sent to server TTS; voice replies are a couple of sentences, so this is a safety cap. */
export const TTS_MAX_CHARS = 1200;
/** OpenAI-compatible speech voices: calm male and calm female. */
export const TTS_VOICE: Record<"male" | "female", string> = { male: "onyx", female: "nova" };

export type SpeechResult = { ok: true; dataUrl: string } | { ok: false; reason: "no_key" | "empty" | "failed" };

/**
 * Text to speech through the configured LLM provider (OpenAI-compatible POST {LLM_BASE_URL}/audio/speech,
 * key LLM_API_KEY, model LLM_TTS_MODEL or tts-1). Returns an mp3 data URL so the client can play it through
 * one persistent, tap-unlocked <audio> element, which, unlike speechSynthesis, is not muted by the iPhone
 * hardware silent switch when the audio session is "playback". XAI is not used. Never throws: the client
 * falls back to on-device speech on any non-ok result.
 */
export async function synthesizeSpeechText(
  text: string,
  choice: "male" | "female",
  env: Record<string, string | undefined> = process.env,
): Promise<SpeechResult> {
  const apiKey = env.LLM_API_KEY?.trim();
  if (!apiKey) return { ok: false, reason: "no_key" };
  const clean = text.replace(/^\s*(?:[-•]|\d+[.)])\s+/gm, "").replace(/[*_#`>]+/g, "").replace(/\s+/g, " ").trim().slice(0, TTS_MAX_CHARS);
  if (!clean) return { ok: false, reason: "empty" };
  const baseUrl = (env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  try {
    const res = await fetch(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: env.LLM_TTS_MODEL?.trim() || "tts-1",
        input: clean,
        voice: TTS_VOICE[choice === "male" ? "male" : "female"],
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { ok: false, reason: "failed" };
    const bytes = Buffer.from(await res.arrayBuffer());
    if (!bytes.length || bytes.length > 4_000_000) return { ok: false, reason: "failed" };
    return { ok: true, dataUrl: `data:audio/mp3;base64,${bytes.toString("base64")}` };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

export const synthesizeSpeech = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((d: { text: string; choice: "male" | "female" }) => ({
    text: String(d?.text ?? "").slice(0, TTS_MAX_CHARS * 2),
    choice: d?.choice === "male" ? ("male" as const) : ("female" as const),
  }))
  .handler(async ({ data }): Promise<SpeechResult> => synthesizeSpeechText(data.text, data.choice));

/**
 * Speech to text through the configured LLM provider (OpenAI-compatible POST {LLM_BASE_URL}/audio/transcriptions,
 * key LLM_API_KEY, model LLM_STT_MODEL or whisper-1). XAI is not used. Never throws; null on any failure.
 */
export async function transcribeSpeechText(
  dataUrl: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const apiKey = env.LLM_API_KEY?.trim();
  if (!apiKey) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const mime = /data:([^;,]+)/.exec(dataUrl.slice(0, comma))?.[1] ?? "audio/mp4";
  if (!/^audio\/(mp4|webm|ogg|wav|mpeg)$/i.test(mime)) return null;
  const bytes = Buffer.from(dataUrl.slice(comma + 1), "base64");
  if (bytes.length < 800 || bytes.length > 6_000_000) return null;
  const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : mime.includes("wav") ? "wav" : "webm";
  const baseUrl = (env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "");
  const form = new FormData();
  form.append("model", env.LLM_STT_MODEL?.trim() || "whisper-1");
  form.append("language", "en");
  form.append("file", new Blob([bytes], { type: mime }), `speech.${ext}`);
  try {
    const res = await fetch(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { text?: string };
    return json.text?.trim() || null;
  } catch {
    return null;
  }
}

/** One spoken thought recorded on the phone (MediaRecorder), returned as text. */
export const transcribeSpeech = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((d: { dataUrl: string }) => ({ dataUrl: String(d?.dataUrl ?? "").slice(0, 9_000_000) }))
  .handler(async ({ data }): Promise<{ ok: true; text: string } | { ok: false }> => {
    const text = await transcribeAudio(data.dataUrl);
    return text ? { ok: true, text } : { ok: false };
  });
