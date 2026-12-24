import type { Recognizer, RecognizerEvents } from "./voice-session.ts";

export type SpeechResultList = ArrayLike<{ 0: { transcript: string }; isFinal: boolean }>;

export type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort?: () => void;
  onstart: (() => void) | null;
  onresult: ((e: { results: SpeechResultList }) => void) | null;
  onerror: ((e?: { error?: string }) => void) | null;
  onend: (() => void) | null;
};

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

/**
 * Adapter for the browser's SpeechRecognition (WebKit on iPhone, Chrome, Android).
 * One instance per turn, never reused. On iOS it always runs one utterance at a time (continuous = false).
 * `beforeStart` runs right before start(): WebKit hears nothing while a getUserMedia track is still live.
 */
export function createBrowserRecognizer(
  SR: SpeechRecognitionCtor | null | undefined,
  opts: { continuous: boolean; ios: boolean; beforeStart?: () => void },
  ev: RecognizerEvents,
): Recognizer | null {
  if (!SR) return null;
  let r: SpeechRecognitionLike;
  try {
    r = new SR();
  } catch {
    return null;
  }
  r.lang = "en-US";
  // iOS WebKit cannot keep a persistent session open: the session restarts it, one utterance at a time.
  r.continuous = !opts.ios && (opts.continuous || !!ev.continuous?.());
  r.interimResults = true;
  let offset = 0;
  let count = 0;
  r.onstart = () => ev.onReady?.();
  r.onresult = (e) => {
    count = e.results.length;
    const results = Array.from(e.results, (x) => ({
      text: x[0]?.transcript ?? "",
      final: !!x.isFinal,
    }));
    const heard = results.slice(offset);
    if (heard.length) ev.onResult(heard);
  };
  r.onend = () => ev.onEnd();
  r.onerror = (e) => ev.onError(e?.error);
  return {
    engine: "browser",
    waitsForReady: true,
    nextTurn: () => {
      offset = count;
    },
    start: () => {
      opts.beforeStart?.();
      r.start();
    },
    stop: () => {
      try {
        r.stop();
      } catch {
        /* already stopped */
      }
    },
    abort: () => {
      r.onstart = r.onresult = r.onend = r.onerror = null; // a disposed instance can never call back
      try {
        r.abort?.();
      } catch {
        /* already ended */
      }
      try {
        r.stop();
      } catch {
        /* already ended */
      }
    },
  };
}
