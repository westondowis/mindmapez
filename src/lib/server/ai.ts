import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { organizeLocal, parseOrganizeJson } from "@/lib/organize";
import { MAX_AUTO_TAGS, sanitizeGeneratedTags } from "@/lib/tag-intel";
import type { OrganizeResult } from "@/lib/types";
import { resolveLlmConfig, type LlmConfig } from "@/lib/llm/config";
import { buildRouter } from "@/lib/llm/router";
import type { LlmMessage } from "@/lib/llm/types";
import {
  chooseUpload,
  describeError,
  estimateBytes,
  parseDataUrl,
  pickTranscript,
  redactSecrets,
  routeFields,
  sniffContainer,
  sttRoute,
  STT_MAX_BYTES,
  STT_MAX_DATA_URL_CHARS,
  STT_MIN_BYTES,
  STT_TIMEOUT_MS,
  type SttFailure,
} from "@/lib/voice-stt";

export type { LlmConfig } from "@/lib/llm/config";
export type { LlmContentPart, LlmMessage } from "@/lib/llm/types";

/**
 * Chat provider from env (see resolveLlmConfig in @/lib/llm/config): Gemini for a gemini-*
 * model with a Gemini credential, otherwise any OpenAI-compatible endpoint. Null when none is configured.
 */
export function llmConfig(env: Record<string, string | undefined> = process.env): LlmConfig | null {
  return resolveLlmConfig(env);
}

export async function llmChat(
  messages: LlmMessage[],
  opts: { maxTokens?: number; temperature?: number; timeoutMs?: number } = {},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const cfg = llmConfig();
  if (!cfg) return { ok: false, error: "AI is not available in this environment" };
  try {
    return await buildRouter(cfg).route(cfg.model).generateText(messages, opts);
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

/** A transcription result, or the non-secret reason it failed (see SttFailure in @/lib/voice-stt). */
export type SpeechToTextResult = { ok: true; text: string } | { ok: false; failure: SttFailure };

/**
 * Speech to text for the voice recorder. Routing comes from sttRoute: LLM_API_KEY (OpenAI-compatible, at
 * LLM_BASE_URL) first, then XAI_API_KEY. The upload's container is taken from its bytes. Every failure says
 * why: the code, provider, host, model, key variable, HTTP status, MIME, container and size, and a redacted
 * provider message. Never throws. A request that succeeds with no words is { ok: true, text: "" }.
 */
export async function transcribeSpeechDetailed(
  dataUrl: string,
  env: Record<string, string | undefined> = process.env,
): Promise<SpeechToTextResult> {
  const route = sttRoute(env);
  const base = routeFields(route);
  if (route.provider === "none") return { ok: false, failure: { code: "no_key", ...base } };
  if (dataUrl.length > STT_MAX_DATA_URL_CHARS) {
    return { ok: false, failure: { code: "too_large", ...base, bytes: estimateBytes(dataUrl) } };
  }
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return { ok: false, failure: { code: "bad_url", ...base } };
  const bytes = Buffer.from(parsed.base64, "base64");
  const seen = { mime: parsed.mime.slice(0, 40), bytes: bytes.length };
  const upload = chooseUpload(parsed.mime, sniffContainer(bytes));
  if (!upload) return { ok: false, failure: { code: "bad_mime", ...base, ...seen } };
  const sized = { ...base, ...seen, container: upload.container };
  if (bytes.length < STT_MIN_BYTES) return { ok: false, failure: { code: "too_short", ...sized } };
  if (bytes.length > STT_MAX_BYTES) return { ok: false, failure: { code: "too_large", ...sized } };

  const apiKey = (env[route.keySource] ?? "").trim();
  const secrets = [apiKey];
  const form = new FormData();
  form.append("model", route.model);
  // `language` is an OpenAI-style field. The xAI branch has only ever sent model and file, so it keeps that shape.
  if (route.provider === "openai_compat") form.append("language", "en");
  form.append("file", new Blob([bytes], { type: upload.mime }), upload.filename);

  let res: Response;
  try {
    res = await fetch(`${route.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(STT_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, failure: { code: "network", ...sized, detail: redactSecrets(describeError(err), secrets) } };
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      ok: false,
      failure: { code: "http", ...sized, status: res.status, detail: redactSecrets(body.slice(0, 400), secrets) },
    };
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { ok: false, failure: { code: "bad_response", ...sized, status: res.status, detail: "body was not JSON" } };
  }
  const text = pickTranscript(json);
  if (text === null) {
    const shape = redactSecrets(JSON.stringify(json).slice(0, 400), secrets);
    return { ok: false, failure: { code: "bad_response", ...sized, status: res.status, detail: `no transcript in ${shape}` } };
  }
  return { ok: true, text };
}

/**
 * Text only, for the memory path (transcribeAudio). Only the OpenAI-compatible LLM_API_KEY route, never XAI.
 * Returns null on any failure.
 */
export async function transcribeSpeechText(
  dataUrl: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  if (!env.LLM_API_KEY?.trim()) return null;
  const r = await transcribeSpeechDetailed(dataUrl, env);
  return r.ok && r.text ? r.text : null;
}

/**
 * One spoken thought recorded on the phone (MediaRecorder). Returns the text, or the reason it could not be
 * transcribed, which the client writes to Diagnostics. The input is bounded so an oversized body is refused
 * as too_large, not silently cut short.
 */
export const transcribeSpeech = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .inputValidator((d: { dataUrl: string }) => ({
    dataUrl: String(d?.dataUrl ?? "").slice(0, STT_MAX_DATA_URL_CHARS + 1),
  }))
  .handler(async ({ data }): Promise<SpeechToTextResult> => transcribeSpeechDetailed(data.dataUrl));
