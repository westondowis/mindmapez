/**
 * iPhone microphone adapter. iOS Safari ignores a SpeechRecognition.start() that is not inside a tap, which is
 * why continuous mode showed "Listening" but heard nothing after the first reply. This adapter instead keeps ONE
 * microphone stream open for the whole voice session (opened inside the first tap), detects speech/silence with an
 * AnalyserNode, records each utterance with MediaRecorder and sends it to the server for transcription. It plugs
 * into VoiceSession through the same Recognizer port, so hold-and-continue and the 3.5 s pause work unchanged.
 */
import type { Recognizer, RecognizerEvents } from "./voice-session.ts";

type Mic = { stream: MediaStream; ctx: AudioContext; analyser: AnalyserNode };

/** Quiet time after the last voiced frame that ends one recorded chunk (the session adds the rest of the 3.5 s). */
export const CHUNK_END_SILENCE_MS = 1000;
/** A window with no speech at all ends after this long; the session starts a fresh one (no tap needed). */
export const IDLE_WINDOW_MS = 9000;
const MAX_CHUNK_MS = 30_000;
const MIN_VOICED_MS = 260;
const FRAME_MS = 40;
/** Hallucinations speech models produce for near-silence. */
const PHANTOM = /^(?:thank you\.?|thanks for watching\.?|thanks\.?|you\.?|bye\.?|\.+)$/i;

let mic: Mic | null = null;
let micPromise: Promise<Mic> | null = null;

const live = (m: Mic | null) => !!m && m.stream.getAudioTracks().some((t) => t.readyState === "live");

/** Open (or reuse) the shared microphone. Call it synchronously inside a tap so iOS grants it. */
export function warmMic(): Promise<Mic> {
  if (mic && live(mic)) {
    void mic.ctx.resume().catch(() => {});
    return Promise.resolve(mic);
  }
  if (micPromise) return micPromise;
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  void ctx.resume().catch(() => {});
  micPromise = navigator.mediaDevices
    .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    .then((stream) => {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      mic = { stream, ctx, analyser };
      micPromise = null;
      return mic;
    })
    .catch((err) => {
      micPromise = null;
      void ctx.close().catch(() => {});
      throw err;
    });
  return micPromise;
}

/** Release the microphone (voice session closed). */
export function releaseMic() {
  const m = mic;
  mic = null;
  micPromise = null;
  if (!m) return;
  m.stream.getTracks().forEach((t) => t.stop());
  void m.ctx.close().catch(() => {});
}

function pickMime(): string | undefined {
  const MR = (window as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  if (!MR) return undefined;
  return ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg"].find((t) => MR.isTypeSupported?.(t));
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * Recognizer port backed by the shared mic. Each instance records one chunk of speech: it ends after
 * CHUNK_END_SILENCE_MS of quiet (result then end) or after IDLE_WINDOW_MS with nothing heard (end only).
 * `transcribe` turns the recording into text (server call).
 */
export function recorderRecognizer(ev: RecognizerEvents, transcribe: (dataUrl: string) => Promise<string | null>): Recognizer | null {
  if (typeof window === "undefined" || !navigator.mediaDevices?.getUserMedia || !(window as unknown as { MediaRecorder?: unknown }).MediaRecorder) return null;
  let stopped = false;
  let dead = false; // set only when the session disposes this instance
  let timer: ReturnType<typeof setInterval> | null = null;
  let recorder: MediaRecorder | null = null;

  const halt = () => {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    const r = recorder;
    recorder = null;
    if (r && r.state !== "inactive") {
      r.ondataavailable = null;
      r.onstop = null;
      try { r.stop(); } catch { /* already stopped */ }
    }
  };

  const begin = (m: Mic) => {
    if (stopped) return;
    void m.ctx.resume().catch(() => {});
    const mimeType = pickMime();
    const chunks: BlobPart[] = [];
    try {
      recorder = new MediaRecorder(m.stream, mimeType ? { mimeType } : undefined);
    } catch {
      ev.onError("audio-capture");
      return;
    }
    const rec = recorder;
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const buf = new Float32Array(m.analyser.fftSize);
    const startedAt = performance.now();
    let lastVoice = 0;
    let voicedMs = 0;
    let heard = false;
    let floor = 0.006;
    let flat = 0;
    let finishing = false;

    const finish = (send: boolean) => {
      if (finishing || stopped) return;
      finishing = true;
      if (timer) clearInterval(timer);
      timer = null;
      const done = async () => {
        if (stopped) return;
        let text: string | null = null;
        if (send && voicedMs >= MIN_VOICED_MS && chunks.length) {
          try {
            const blob = new Blob(chunks, { type: rec.mimeType || mimeType || "audio/mp4" });
            text = await transcribe(await blobToDataUrl(blob));
          } catch {
            text = null;
          }
        }
        if (stopped) return;
        ev.onActivity?.(false);
        const clean = text?.replace(/\s+/g, " ").trim() ?? "";
        if (clean && !(PHANTOM.test(clean) && voicedMs < 1500)) ev.onResult([{ text: clean, final: true }]);
        ev.onEnd();
      };
      rec.onstop = () => void done();
      try {
        if (rec.state !== "inactive") rec.stop();
        else void done();
      } catch {
        void done();
      }
    };

    try {
      rec.start(250);
    } catch {
      ev.onError("audio-capture");
      return;
    }

    timer = setInterval(() => {
      if (stopped || finishing) return;
      m.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!;
      const rms = Math.sqrt(sum / buf.length);
      const now = performance.now();
      // Exactly-zero audio for a second means iOS muted the capture track (e.g. after playback): rebuild the mic.
      flat = rms === 0 ? flat + 1 : 0;
      if (flat * FRAME_MS >= 1200) {
        halt();
        releaseMic();
        warmMic().then((nm) => { if (dead) return; stopped = false; begin(nm); }, () => { if (!dead) ev.onError("not-allowed"); });
        return;
      }
      const threshold = Math.max(0.016, floor * 3);
      if (rms > threshold) {
        lastVoice = now;
        voicedMs += FRAME_MS;
        if (!heard && voicedMs >= 120) {
          heard = true;
          ev.onActivity?.(true); // keeps the session's pause timer from sending a half-spoken thought
        }
      } else {
        floor = floor * 0.95 + rms * 0.05;
      }
      if (heard && now - lastVoice >= CHUNK_END_SILENCE_MS) finish(true);
      else if (!heard && now - startedAt >= IDLE_WINDOW_MS) finish(false);
      else if (now - startedAt >= MAX_CHUNK_MS) finish(heard);
    }, FRAME_MS);
  };

  return {
    start: () => {
      warmMic().then(begin, () => { if (!stopped) ev.onError("not-allowed"); });
    },
    stop: () => { dead = true; halt(); },
    abort: () => { dead = true; halt(); },
  };
}
