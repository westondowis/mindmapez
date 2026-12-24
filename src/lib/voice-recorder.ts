import type { Recognizer, RecognizerEvents } from "./voice-session.ts";
import type { VoiceMic } from "./voice-mic.ts";
import { segmentOutcome } from "./voice-stt.ts";

export const CHUNK_END_SILENCE_MS = 650;
export const IDLE_WINDOW_MS = 9000;
const FRAME_MS = 40;

/**
 * WebKit (iPhone, iPad, Safari on a Mac) records MP4 best; Chromium and Tesla's browser record WebM/Opus.
 * Tesla's UA says "X11; Linux" and "QtCarBrowser Safari", so it is not mistaken for Safari here.
 */
export function prefersMp4(ua: string): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && /Safari/i.test(ua) && !/Chrome|Chromium/i.test(ua);
}

/** MIME types to try for MediaRecorder, best first for this user agent. */
export function recorderMimeOrder(ua: string): string[] {
  return prefersMp4(ua)
    ? ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"]
    : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
}

/** The first supported type, or undefined: the caller then uses the browser's default recorder. */
export function pickRecorderMimeType(isSupported: (t: string) => boolean, ua: string): string | undefined {
  return recorderMimeOrder(ua).find((t) => isSupported(t));
}

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Rotate immediately when a phrase ends. Transcribe in capture order while the
// next recorder is already listening, including during slow network requests.
export function recorderRecognizer(
  mic: VoiceMic,
  ev: RecognizerEvents,
  transcribe: (data: string, signal: AbortSignal) => Promise<string | null>,
): Recognizer | null {
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
  const request = new AbortController();
  let dead = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let current: MediaRecorder | undefined;
  let finish: (() => void) | undefined;
  let queue = Promise.resolve();
  let pending = 0;
  let speaking = false;
  let segment = 0;
  const results: { text: string; final: boolean }[] = [];

  const abort = () => {
    dead = true;
    request.abort();
    clearInterval(timer);
    if (current && current.state !== "inactive") current.stop();
  };
  const start = async () => {
    const { ctx, stream, analyser } = await mic.open();
    if (dead) return;
    const ua = navigator.userAgent || "";
    const mimeType = pickRecorderMimeType((t) => !!MediaRecorder.isTypeSupported?.(t), ua);
    const samples = new Float32Array(analyser.fftSize);
    let floor = 0.006;
    let flat = 0;

    // One MediaRecorder per segment. `reason` says why this segment began, so the log explains each "engine ready".
    const rotate = (reason: string) => {
      if (dead) return;
      const n = ++segment;
      const parts: Blob[] = [];
      const rec = (current = new MediaRecorder(stream, mimeType ? { mimeType } : undefined));
      rec.ondataavailable = (e) => {
        if (!dead && e.data.size) parts.push(e.data);
      };
      rec.onerror = () => {
        if (!dead) ev.onError("audio-capture");
      };
      const stopped = new Promise<void>((resolve) => {
        rec.onstop = () => resolve();
      });
      rec.start(250);
      ev.onLog?.(`segment ${n} start (${reason}) type=${rec.mimeType || mimeType || "default"}`);
      ev.onReady?.();
      const startTime = performance.now();
      let last = 0;
      let voiced = 0;
      const end = (manual: boolean) => {
        clearInterval(timer);
        finish = undefined;
        if (rec.state === "inactive") return ev.onError("audio-capture");
        rec.stop();
        const heard = speaking;
        if (!heard) ev.onLog?.(`segment ${n} ended without speech`);
        if (heard) {
          pending++;
          speaking = false;
          queue = queue
            .then(async () => {
              await stopped;
              if (dead) return;
              const blob = new Blob(parts, {
                type: rec.mimeType || mimeType || (prefersMp4(ua) ? "audio/mp4" : "audio/webm"),
              });
              ev.onLog?.(`segment ${n} recorded bytes=${blob.size} chunks=${parts.length} type=${blob.type || "none"}`);
              const url = await dataUrl(blob);
              if (dead) return;
              const outcome = segmentOutcome(await transcribe(url, request.signal));
              if (dead) return;
              pending--;
              // A failed request is an error. A successful one with no words is silence, not an error.
              if (outcome.kind === "failed") return ev.onError("transcription");
              if (outcome.kind === "silent") {
                ev.onLog?.(`segment ${n} transcript empty: nothing to send`);
                ev.onActivity?.(speaking || pending > 0);
                return;
              }
              results.push({ text: outcome.text, final: true });
              ev.onActivity?.(speaking || pending > 0);
              ev.onResult([...results]);
            })
            .catch(() => {
              if (!dead) ev.onError("transcription");
            });
        }
        if (manual || (!ev.continuous?.() && !pending && !results.length)) {
          void queue.then(() => {
            if (!dead) ev.onEnd();
          });
        } else {
          try {
            rotate(heard ? "after speech" : "after silence");
          } catch {
            ev.onError("audio-capture");
          }
        }
      };
      finish = () => end(true);
      timer = setInterval(() => {
        if (dead) return;
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const x of samples) sum += x * x;
        const rms = Math.sqrt(sum / samples.length);
        const now = performance.now();
        flat = rms === 0 ? flat + FRAME_MS : 0;
        if (flat >= 3500 && (ctx.state !== "running" || stream.getAudioTracks()[0]?.muted)) {
          ev.onError("audio-capture");
          return;
        }
        const overReply = !speaking && !!ev.isPlaying?.();
        const threshold = overReply ? Math.max(0.055, floor * 3) : Math.max(0.012, floor * 2.5);
        if (rms > threshold) {
          voiced += FRAME_MS;
          last = now;
          if (!speaking && voiced >= 80) {
            speaking = true;
            ev.onActivity?.(true);
          }
        } else {
          if (!speaking) voiced = 0;
          if (!overReply) floor = floor * 0.95 + rms * 0.05;
        }
        if (
          (speaking && now - last >= CHUNK_END_SILENCE_MS) ||
          now - startTime >= (speaking ? 30000 : IDLE_WINDOW_MS)
        )
          end(false);
      }, FRAME_MS);
    };
    rotate("first");
  };
  return {
    start: () => {
      void start().catch((err) => {
        if (!dead) ev.onError(err?.name === "NotAllowedError" ? "not-allowed" : "audio-capture");
      });
    },
    waitsForReady: true,
    engine: "recorder",
    // Recorder capture (iPhone, Tesla) starts its next utterance by itself after a reply: no tap needed.
    resumes: true,
    nextTurn: () => {
      results.length = 0;
    },
    stop: () => finish?.(),
    abort,
  };
}
