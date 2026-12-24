/**
 * Speech-to-text helpers shared by the recorder (client), the transcription route (server) and their tests.
 * Pure and dependency-free, so `node --test` loads it directly and the client can format failures.
 */
import { OPENAI_BASE_URL, XAI_BASE_URL } from "./llm/config.ts";

/** Smallest upload worth sending: below this there is no audible audio to transcribe. */
export const STT_MIN_BYTES = 800;
/** Largest decoded upload the route accepts. */
export const STT_MAX_BYTES = 6_000_000;
/** Largest data URL the route accepts, in characters (base64 is about 4/3 of the bytes). */
export const STT_MAX_DATA_URL_CHARS = 9_000_000;
/** How long one transcription request may take before it fails as a network error. */
export const STT_TIMEOUT_MS = 20_000;

export type SttProvider = "none" | "openai_compat" | "xai";
export type SttAudio = "mp4" | "webm" | "ogg" | "wav" | "mpeg";
export type SttContainer = SttAudio | "unknown";

export type SttRoute =
  | { provider: "none" }
  | {
      provider: "openai_compat" | "xai";
      baseUrl: string;
      host: string;
      model: string;
      keySource: "LLM_API_KEY" | "XAI_API_KEY";
    };

/**
 * Which provider transcribes. Same precedence as the chat and memory paths: LLM_API_KEY (any OpenAI-compatible
 * endpoint at LLM_BASE_URL, model LLM_STT_MODEL or whisper-1), otherwise XAI_API_KEY (api.x.ai, model
 * XAI_STT_MODEL or whisper-1). Model names are not verified against xAI's docs: the diagnostics show the one in use.
 */
export function sttRoute(env: Record<string, string | undefined>): SttRoute {
  const llmKey = env.LLM_API_KEY?.trim();
  if (llmKey) {
    const baseUrl = (env.LLM_BASE_URL?.trim() || OPENAI_BASE_URL).replace(/\/+$/, "");
    return {
      provider: "openai_compat",
      baseUrl,
      host: hostOf(baseUrl),
      model: env.LLM_STT_MODEL?.trim() || "whisper-1",
      keySource: "LLM_API_KEY",
    };
  }
  if (env.XAI_API_KEY?.trim()) {
    return {
      provider: "xai",
      baseUrl: XAI_BASE_URL,
      host: hostOf(XAI_BASE_URL),
      model: env.XAI_STT_MODEL?.trim() || "whisper-1",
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

/** One diagnostics line for a failure, for example: `code=http status=400 provider=openai_compat host=... model=...`. */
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
