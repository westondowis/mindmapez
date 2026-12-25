/**
 * Speech-to-text helpers shared by the recorder (client), the transcription route (server) and their tests.
 * Pure and dependency-free, so `node --test` loads it directly and the client can format failures.
 */
import { OPENAI_BASE_URL } from "./llm/config.ts";

/** Smallest upload worth sending: below this there is no audible audio to transcribe. */
export const STT_MIN_BYTES = 800;
/** Largest decoded upload the route accepts. */
export const STT_MAX_BYTES = 6_000_000;
/** Largest data URL the route accepts, in characters (base64 is about 4/3 of the bytes). */
export const STT_MAX_DATA_URL_CHARS = 9_000_000;
/** How long one transcription request may take before it fails as a network error. */
export const STT_TIMEOUT_MS = 20_000;

/**
 * xAI's speech-to-text endpoint: `POST {base}/stt`, multipart, Bearer auth. The path is not
 * `/v1/audio/transcriptions`, which api.x.ai answered with 404. The host is the one the xAI key is issued for and
 * the app already uses (XAI_BASE_URL). Sources: a third-party STT page that quotes `POST /v1/stt`, Bearer auth,
 * `file` as the last field, and `wss://api.x.ai/v1/stt` for streaming. The first production request confirms it.
 */
export const XAI_STT_BASE_URL = "https://api.x.ai/v1";
/** xAI's transcription model. `whisper-1` is an OpenAI model name and is not valid on xAI. */
export const XAI_STT_MODEL = "grok-voice-transcribe-2.0";

export type SttProvider = "none" | "openai_compat" | "xai";
export type SttAudio = "mp4" | "webm" | "ogg" | "wav" | "mpeg";
export type SttContainer = SttAudio | "unknown";

export type SttRoute =
  | { provider: "none" }
  | {
      provider: "openai_compat" | "xai";
      /** The full URL the request is POSTed to. */
      endpoint: string;
      host: string;
      model: string;
      keySource: "LLM_API_KEY" | "XAI_API_KEY";
    };

/**
 * Which provider transcribes. LLM_API_KEY wins when set: an OpenAI-compatible endpoint at LLM_BASE_URL
 * (model LLM_STT_MODEL, default whisper-1). Otherwise XAI_API_KEY: xAI's /stt endpoint with
 * grok-voice-transcribe-2.0. The model is fixed for xAI, so a stray whisper-1 cannot reach it.
 */
export function sttRoute(env: Record<string, string | undefined>): SttRoute {
  const llmKey = env.LLM_API_KEY?.trim();
  if (llmKey) {
    const baseUrl = (env.LLM_BASE_URL?.trim() || OPENAI_BASE_URL).replace(/\/+$/, "");
    return {
      provider: "openai_compat",
      endpoint: `${baseUrl}/audio/transcriptions`,
      host: hostOf(baseUrl),
      model: env.LLM_STT_MODEL?.trim() || "whisper-1",
      keySource: "LLM_API_KEY",
    };
  }
  if (env.XAI_API_KEY?.trim()) {
    return {
      provider: "xai",
      endpoint: `${XAI_STT_BASE_URL}/stt`,
      host: hostOf(XAI_STT_BASE_URL),
      model: XAI_STT_MODEL,
      keySource: "XAI_API_KEY",
    };
  }
  return { provider: "none" };
}

/** Host name only (never the path or any userinfo), for diagnostics. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || "invalid-url";
  } catch {
    return "invalid-url";
  }
}

/**
 * The real container, read from the first bytes. iOS and Chromium both say what they recorded in the data URL,
 * but the bytes are what the provider parses, so the route trusts them when they are recognisable.
 */
export function sniffContainer(bytes: Uint8Array): SttContainer {
  const ascii = (from: number, to: number) =>
    bytes.length >= to ? String.fromCharCode(...bytes.subarray(from, to)) : "";
  const at4 = ascii(4, 8);
  if (at4 === "ftyp" || at4 === "moov" || at4 === "mdat") return "mp4";
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "wav";
  // Only ID3-tagged MP3 is named. A bare MPEG frame sync also matches raw AAC, so that stays "unknown".
  if (ascii(0, 3) === "ID3") return "mpeg";
  return "unknown";
}

/** The container a MIME type names, or "unknown" when the route does not accept it. */
export function containerForMime(mime: string): SttContainer {
  const m = mime.toLowerCase();
  if (m.startsWith("audio/mp4") || m.startsWith("audio/m4a") || m.startsWith("audio/x-m4a")) return "mp4";
  if (m.startsWith("audio/webm")) return "webm";
  if (m.startsWith("audio/ogg")) return "ogg";
  if (m.startsWith("audio/wav") || m.startsWith("audio/x-wav")) return "wav";
  if (m.startsWith("audio/mpeg")) return "mpeg";
  return "unknown";
}

const MIME_OF: Record<SttAudio, string> = { mp4: "audio/mp4", webm: "audio/webm", ogg: "audio/ogg", wav: "audio/wav", mpeg: "audio/mpeg" };
const EXT_OF: Record<SttAudio, string> = { mp4: "mp4", webm: "webm", ogg: "ogg", wav: "wav", mpeg: "mp3" };

export type SttUpload = {
  mime: string;
  filename: string;
  container: SttAudio;
  /** True when the bytes disagree with the MIME type the client sent; the bytes win. */
  mismatch: boolean;
};

/** What to upload, or null when the declared MIME type is not one the route accepts. */
export function chooseUpload(headerMime: string, sniffed: SttContainer): SttUpload | null {
  const declared = containerForMime(headerMime);
  if (declared === "unknown") return null;
  const container: SttAudio = sniffed === "unknown" ? declared : sniffed;
  return {
    mime: MIME_OF[container],
    filename: `speech.${EXT_OF[container]}`,
    container,
    mismatch: sniffed !== "unknown" && sniffed !== declared,
  };
}

/** Splits a data URL into its MIME type and base64 payload; null when it is not one. */
export function parseDataUrl(dataUrl: string): { mime: string; base64: string } | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const mime = /^data:([^;,]+)/.exec(dataUrl.slice(0, comma))?.[1]?.trim().toLowerCase();
  if (!mime) return null;
  return { mime, base64: dataUrl.slice(comma + 1) };
}

/** Decoded size of a base64 payload, without decoding it. */
export function estimateBytes(base64OrDataUrl: string): number {
  const comma = base64OrDataUrl.indexOf(",");
  const b64 = comma >= 0 && base64OrDataUrl.startsWith("data:") ? base64OrDataUrl.slice(comma + 1) : base64OrDataUrl;
  return Math.floor((b64.replace(/=+$/, "").length * 3) / 4);
}

/** Base64 to bytes, using only `atob` so it runs in the browser and in Node. Throws on invalid base64. */
export function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** The transcript from either an OpenAI-style `{ text }` body or an xAI-style `{ result: { text } }` body. Null when neither is a string. */
export function pickTranscript(json: unknown): string | null {
  if (!json || typeof json !== "object") return null;
  const o = json as { text?: unknown; result?: { text?: unknown } };
  const text = typeof o.text === "string" ? o.text : typeof o.result?.text === "string" ? o.result.text : null;
  return text === null ? null : text.trim();
}

export type SegmentOutcome = { kind: "text"; text: string } | { kind: "silent" } | { kind: "failed" };

/**
 * What a finished recorded segment means. A failed request (null) is an error. A successful request with no words
 * is silence, which is not an error: background noise or a breath must not end the session.
 */
export function segmentOutcome(transcript: string | null | undefined): SegmentOutcome {
  if (transcript === null || transcript === undefined) return { kind: "failed" };
  const text = transcript.trim();
  return text ? { kind: "text", text } : { kind: "silent" };
}

/** Removes bearer tokens, key-shaped strings and any known secret, then trims to a short single line. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join("[redacted]");
  return out
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b(?:sk|xai|gsk)[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

/** A thrown error as one redacted line: its name and message. */
export function describeError(err: unknown): string {
  if (err instanceof Error) return redactSecrets(`${err.name}: ${err.message}`);
  return redactSecrets(String(err));
}

export type SttFailureCode =
  | "no_key"
  | "bad_url"
  | "bad_mime"
  | "too_short"
  | "too_large"
  | "network"
  | "http"
  | "bad_response";

/** Everything needed to diagnose a failed transcription, and nothing secret: no key, no audio, no full URL. */
export type SttFailure = {
  code: SttFailureCode;
  provider: SttProvider;
  host?: string;
  model?: string;
  keySource?: string;
  status?: number;
  mime?: string;
  container?: string;
  bytes?: number;
  /** Redacted provider message, already trimmed. */
  detail?: string;
};

/** The route fields of a failure: which provider, host and model were used, and which key variable selected it. */
export function routeFields(route: SttRoute): Pick<SttFailure, "provider" | "host" | "model" | "keySource"> {
  if (route.provider === "none") return { provider: "none" };
  return { provider: route.provider, host: route.host, model: route.model, keySource: route.keySource };
}

/** One diagnostics line for a failure, for example: `code=http status=404 provider=xai host=api.x.ai model=...`. */
export function describeSttFailure(f: SttFailure): string {
  const parts = [`code=${f.code}`, `provider=${f.provider}`];
  if (f.host) parts.push(`host=${f.host}`);
  if (f.model) parts.push(`model=${f.model}`);
  if (f.keySource) parts.push(`key=${f.keySource}`);
  if (f.status !== undefined) parts.push(`status=${f.status}`);
  if (f.mime) parts.push(`mime=${f.mime}`);
  if (f.container) parts.push(`container=${f.container}`);
  if (f.bytes !== undefined) parts.push(`bytes=${f.bytes}`);
  if (f.detail) parts.push(`detail="${redactSecrets(f.detail)}"`);
  return parts.join(" ");
}

export type SpeechToTextResult = { ok: true; text: string } | { ok: false; failure: SttFailure };

/** The fetch the route uses. Injected so tests can check the exact request without a network. */
export type SttFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The multipart body for a route. `model` and `language` come first and `file` is last: xAI documents that the
 * file must be the last field, and OpenAI-style servers read the same order.
 */
export function buildSttForm(model: string, upload: SttUpload, bytes: Uint8Array<ArrayBuffer>): FormData {
  const form = new FormData();
  form.append("model", model);
  form.append("language", "en");
  form.append("file", new Blob([bytes], { type: upload.mime }), upload.filename);
  return form;
}

/**
 * One transcription request: route the provider from env, validate the upload, POST it, and read the transcript.
 * Never throws. Every failure names its code, route and non-secret detail, and carries no key or audio.
 */
export async function runSpeechToText(input: {
  dataUrl: string;
  env: Record<string, string | undefined>;
  fetchImpl: SttFetch;
}): Promise<SpeechToTextResult> {
  const { dataUrl, env, fetchImpl } = input;
  const route = sttRoute(env);
  const base = routeFields(route);
  if (route.provider === "none") return { ok: false, failure: { code: "no_key", ...base } };
  if (dataUrl.length > STT_MAX_DATA_URL_CHARS) {
    return { ok: false, failure: { code: "too_large", ...base, bytes: estimateBytes(dataUrl) } };
  }
  const parsed = parseDataUrl(dataUrl);
  if (!parsed) return { ok: false, failure: { code: "bad_url", ...base } };
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = decodeBase64(parsed.base64);
  } catch {
    return { ok: false, failure: { code: "bad_url", ...base } };
  }
  const seen = { mime: parsed.mime.slice(0, 40), bytes: bytes.length };
  const upload = chooseUpload(parsed.mime, sniffContainer(bytes));
  if (!upload) return { ok: false, failure: { code: "bad_mime", ...base, ...seen } };
  const sized = { ...base, ...seen, container: upload.container };
  if (bytes.length < STT_MIN_BYTES) return { ok: false, failure: { code: "too_short", ...sized } };
  if (bytes.length > STT_MAX_BYTES) return { ok: false, failure: { code: "too_large", ...sized } };

  const apiKey = (env[route.keySource] ?? "").trim();
  const secrets = [apiKey];
  const form = buildSttForm(route.model, upload, bytes);

  let res: Response;
  try {
    res = await fetchImpl(route.endpoint, {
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
