import { Mic, Volume2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { playMemorySavedSfx, setUiSfxTalking } from "@/lib/nether-audio";
import { askAssistant, setVoiceChoice, voiceIngest } from "@/lib/server/assistant";
import { synthesizeSpeech, transcribeSpeech } from "@/lib/server/ai";
import { recorderRecognizer, releaseMic, warmMic } from "@/lib/voice-recorder";
import { getGraph } from "@/lib/server/memories";
import { listReviews, queueReview, recordVoiceTurn } from "@/lib/server/reviews";
import { RECOGNIZER_GAP_MS, RECOGNIZER_RESTART_MS, SILENT_WAV, VAD_SILENCE_MS, isEchoOf, isIOSWebKit, preferRecognitionOnly } from "@/lib/voice";
import { createTurnProcessor } from "@/lib/voice-ingest";
import { startEnergyMonitor } from "@/lib/voice-energy";
import { VoiceSession, type Phase, type Recognizer, type RecognizerEvents } from "@/lib/voice-session";
import { playServerAudio, primeSynth, speakNative, type VoiceChoice } from "@/lib/voice-synth";

type SpeechResultList = ArrayLike<{ 0: { transcript: string }; isFinal: boolean }>;
type SpeechRecognitionLike = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort?: () => void;
  onresult: ((e: { results: SpeechResultList }) => void) | null;
  onerror: ((e?: { error?: string }) => void) | null;
  onend: (() => void) | null;
};
declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  }
}

/** Platform adapter: wraps the browser recognizer behind the session's Recognizer port. */
function browserRecognizer(opts: { continuous: boolean }, ev: RecognizerEvents): Recognizer | null {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return null;
  const r = new SR();
  r.lang = "en-US";
  r.continuous = opts.continuous; // desktop streams; iOS runs single-utterance sessions
  r.interimResults = true;
  r.onresult = (e) => ev.onResult(Array.from(e.results, (x) => ({ text: x[0]?.transcript ?? "", final: !!x.isFinal })));
  r.onend = () => ev.onEnd();
  r.onerror = (e) => ev.onError(e?.error);
  return {
    start: () => r.start(),
    stop: () => { try { r.stop(); } catch { /* already stopped */ } },
    abort: () => {
      r.onresult = r.onend = r.onerror = null; // a disposed instance can never call back
      try { r.abort?.(); } catch { /* already ended */ }
      try { r.stop(); } catch { /* already ended */ }
    },
  };
}

/** Safari Audio Session API (iOS 16.4+): "playback" ignores the silent switch and follows the active route. */
function setAudioSession(type: "playback" | "play-and-record" | "auto") {
  try {
    const as = (navigator as unknown as { audioSession?: { type: string } }).audioSession;
    if (as && as.type !== type) as.type = type;
  } catch {
    // unsupported: default routing
  }
}

const LABEL: Record<Phase, string> = {
  idle: "Talk to the brain",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
  error: "Try again",
};

export function VoicePanel({
  onSpeaking,
  onActiveChange,
}: {
  onSpeaking: (on: boolean) => void;
  /** True while voice mode is open or listening, thinking or speaking (ambient sound stays quiet). */
  onActiveChange?: (active: boolean) => void;
}) {
  const qc = useQueryClient();
  const pending = useQuery({ queryKey: ["reviews"], queryFn: () => listReviews() }).data?.length ?? 0;
  const [open, setOpen] = useState(false);
  const [voice, setVoice] = useState<VoiceChoice>(() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem("mm-voice") === "male" ? "male" : "female";
    } catch {
      return "female";
    }
  });
  const voiceTouched = useRef(false);
  /** Saves the pick on this device immediately and on the account; a failed account save is retried until it lands. */
  const persistVoice = (v: VoiceChoice) => {
    try {
      localStorage.setItem("mm-voice", v);
      localStorage.setItem("mm-voice-dirty", "1");
    } catch {
      // storage unavailable: the account copy below still persists it
    }
    return setVoiceChoice({ data: { choice: v } }).then(
      (res) => {
        if (res.ok) {
          try { localStorage.removeItem("mm-voice-dirty"); } catch { /* storage unavailable */ }
          void qc.invalidateQueries({ queryKey: ["graph"] });
        }
      },
      () => {},
    );
  };
  const serverVoice = useQuery({ queryKey: ["graph"], queryFn: () => getGraph(), staleTime: 60_000 }).data?.voiceChoice;
  const [phase, setPhase] = useState<Phase>("idle");
  const [line, setLine] = useState("");
  const [reply, setReply] = useState("");
  const [continuous, setContinuous] = useState(true);
  const live = useRef({ voice, continuous, open, onSpeaking });
  live.current = { voice, continuous, open, onSpeaking };
  useEffect(() => {
    setUiSfxTalking(phase === "speaking");
    return () => setUiSfxTalking(false);
  }, [phase]);
  const voiceActive = open || phase === "listening" || phase === "thinking" || phase === "speaking";
  const reportActive = useRef(onActiveChange);
  reportActive.current = onActiveChange;
  useEffect(() => {
    reportActive.current?.(voiceActive);
  }, [voiceActive]);
  useEffect(() => () => reportActive.current?.(false), []);
  const bargedIn = useRef(false);
  const silentAudio = useRef<HTMLAudioElement | null>(null);
  const speakToken = useRef(0);
  /** The single persistent <audio> element: unlocked inside the first tap, reused for every reply. */
  const audioEl = (): HTMLAudioElement => {
    if (!silentAudio.current) {
      const a = new Audio();
      a.setAttribute("playsinline", "");
      a.preload = "auto";
      silentAudio.current = a;
    }
    return silentAudio.current;
  };
  const stopSpeech = useRef<() => void>(() => {});
  const stopEnergy = useRef<(() => void) | null>(null);
  /** iPhone/iPad: the mic is held open and each utterance is recorded + transcribed on the server (SpeechRecognition cannot restart without a tap). */
  const useRecorder = useMemo(() => (typeof window === "undefined" ? false : isIOSWebKit()), []);
  const iosSingle = useMemo(() => (typeof window === "undefined" ? false : useRecorder || preferRecognitionOnly()), [useRecorder]);

  const turns = useMemo(
    () =>
      createTurnProcessor({
        ingest: (raw) => voiceIngest({ data: { transcript: raw } }),
        queue: (payload) => queueReview({ data: payload }),
        ask: (prompt) => askAssistant({ data: { prompt, voice: true } }),
        record: (bargeIn, keywords) => recordVoiceTurn({ data: { bargeIn, keywords } }),
        consumeBargeIn: () => {
          const b = bargedIn.current;
          bargedIn.current = false;
          return b;
        },
        onQueued: () => {
          void qc.invalidateQueries({ queryKey: ["reviews"] });
          // Let the spoken confirmation land first; if it is still talking, try once more.
          window.setTimeout(() => {
            if (!playMemorySavedSfx()) window.setTimeout(() => void playMemorySavedSfx(), 2200);
          }, 700);
        },
      }),
    [qc],
  );

  const session = useMemo(
    () =>
      new VoiceSession(
        {
          createRecognizer: (o, ev) =>
            useRecorder
              ? recorderRecognizer(ev, (dataUrl) => transcribeSpeech({ data: { dataUrl } }).then((r) => (r.ok ? r.text : null)).catch(() => null))
              : browserRecognizer(o, ev),
          process: turns.process,
          cancelSpeech: () => {
            stopSpeech.current();
            stopSpeech.current = () => {};
          },
          speak: (text, cb) => {
            // Recognition is already fully stopped here, so iOS can leave the call route.
            setAudioSession("playback");
            const finish = () => {
              if (live.current.open) setAudioSession("play-and-record");
              cb.onEnd();
            };
            const token = ++speakToken.current;
            const fallback = () => {
              if (token !== speakToken.current) return;
              stopSpeech.current = speakNative(text, live.current.voice, { onStart: cb.onStart, onEnd: finish, onError: cb.onEnd });
            };
            // Server TTS through the one tap-unlocked <audio> element (the iPhone silent switch mutes speechSynthesis, not this).
            stopSpeech.current = () => { speakToken.current++; };
            void synthesizeSpeech({ data: { text, choice: live.current.voice } }).then(
              (res) => {
                if (token !== speakToken.current) return;
                if (!res.ok) return fallback();
                stopSpeech.current = playServerAudio(audioEl(), res.dataUrl, {
                  onStart: cb.onStart,
                  onEnd: finish,
                  onError: fallback, // nothing was heard: speak natively instead
                });
              },
              fallback,
            );
          },
        },
        {
          // Recorder mode already spent ~1 s (chunk pause) + transcription before the timer starts: total pause stays 3.5 s.
          silenceMs: useRecorder ? 1800 : VAD_SILENCE_MS,
          voiceBargeIn: !useRecorder,
          restartMs: RECOGNIZER_RESTART_MS,
          gapMs: RECOGNIZER_GAP_MS,
          isUserSpeech: (heard, spoken) => !isEchoOf(heard, spoken),
          onBargeIn: () => { bargedIn.current = true; },
          iosSingle,
          isContinuous: () => live.current.continuous,
          onPhase: setPhase,
          onLine: setLine,
          onReply: setReply,
          onSpeaking: (on) => live.current.onSpeaking(on),
        },
      ),
    [turns, iosSingle, useRecorder],
  );

  // The account's saved voice wins on a new device or after a reload (unless the user just picked one).
  useEffect(() => {
    if (!serverVoice || voiceTouched.current) return;
    let local: string | null = null;
    let dirty = false;
    try {
      local = localStorage.getItem("mm-voice");
      dirty = localStorage.getItem("mm-voice-dirty") === "1";
    } catch { /* storage unavailable */ }
    // A pick the account never received (offline, failed call) is the user's latest choice: it wins and is re-sent.
    if (dirty && (local === "male" || local === "female")) {
      setVoice(local);
      if (local !== serverVoice) void persistVoice(local);
      else try { localStorage.removeItem("mm-voice-dirty"); } catch { /* storage unavailable */ }
      return;
    }
    setVoice(serverVoice);
    try { localStorage.setItem("mm-voice", serverVoice); } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverVoice]);

  // Clean teardown on unmount / app switch / sleep.
  useEffect(() => {
    const warm = () => void window.speechSynthesis?.getVoices();
    warm();
    window.speechSynthesis?.addEventListener?.("voiceschanged", warm);
    const suspend = () => { if (live.current.open) session.stop(); };
    const onVis = () => { if (document.visibilityState === "hidden") suspend(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", suspend);
    return () => {
      window.speechSynthesis?.removeEventListener?.("voiceschanged", warm);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", suspend);
      session.stop();
      stopEnergy.current?.();
      releaseMic();
    };
  }, [session]);

  /** Everything iOS needs inside the tap itself: audio session, silent audio, speech unlock. */
  function primeFromGesture() {
    setAudioSession("play-and-record");
    primeSynth();
    try {
      // Play the silent clip on the SAME element replies will use, inside the tap, so iOS keeps it unlocked.
      const a = audioEl();
      a.muted = false;
      a.volume = 1;
      a.src = SILENT_WAV;
      const p = a.play();
      if (p) void p.then(() => a.pause()).catch(() => {});
    } catch {
      // no HTMLAudioElement: nothing to unlock
    }
  }

  function talk() {
    primeFromGesture();
    if (useRecorder) void warmMic().catch(() => {}); // (re)opens the mic inside this tap
    // A tap while the assistant speaks is a barge-in.
    if (session.phase === "speaking") bargedIn.current = true;
    if (session.phase === "speaking") session.bargeIn();
    else session.tap();
  }

  function openVoice() {
    if (live.current.open) return;
    live.current.open = true;
    setOpen(true);
    primeFromGesture();
    if (useRecorder) void warmMic().catch(() => {}); // the mic stays open for the whole voice session
    session.start(); // microphone opens in the same tap; the assistant never speaks first
    if (!iosSingle) {
      void startEnergyMonitor({
        isSpeaking: () => session.phase === "speaking",
        onBarge: () => {
          bargedIn.current = true;
          session.bargeIn();
        },
      }).then(
        (stop) => (live.current.open ? (stopEnergy.current = stop) : stop()),
        () => {}, // no mic energy: barge-in by tap still works
      );
    }
  }

  function closeVoice() {
    live.current.open = false;
    setOpen(false);
    session.stop();
    releaseMic();
    stopEnergy.current?.();
    stopEnergy.current = null;
    // Anything recorded is queued for review, never dropped.
    if (turns.hasDraft()) void turns.flush().then(setReply).catch(() => {});
  }

  const toggleContinuous = (on: boolean) => {
    live.current.continuous = on;
    setContinuous(on);
  };

  // Alt+V / Alt+C (never Ctrl+V or Ctrl+R, which the browser owns).
  const keys = useRef({ openVoice, closeVoice, toggleContinuous });
  keys.current = { openVoice, closeVoice, toggleContinuous };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
      if (e.code === "KeyV") {
        e.preventDefault();
        if (live.current.open) keys.current.closeVoice();
        else keys.current.openVoice();
      } else if (e.code === "KeyC") {
        e.preventDefault();
        keys.current.toggleContinuous(!live.current.continuous);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!open) {
    return (
      <div className="pointer-events-auto absolute left-3 top-10 z-40">
        <button
          type="button"
          onClick={openVoice}
          className="flex items-center gap-1.5 rounded-full border border-white/15 bg-black/60 px-3 py-1.5 text-xs text-white"
        >
          <Mic className="size-3.5" /> Voice
        </button>
        <p className="mt-1 hidden text-[10px] leading-tight text-white/45 sm:block">
          Alt+V to launch voice mode
          <br />
          Alt+C for continuous conversation
        </p>
      </div>
    );
  }

  const busy = phase === "thinking";
  return (
    <div className="pointer-events-auto absolute left-3 top-10 z-40 w-[min(100%-1.5rem,18rem)] rounded-2xl border border-[#6a2ca8]/40 bg-black/80 p-3 text-white backdrop-blur-md">
      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-[0.14em] text-[#c9b6ff]">Voice</p>
        <button type="button" onClick={closeVoice} className="text-white/60" aria-label="Close">✕</button>
      </div>
      <div className="mt-2 flex gap-1">
        {(["female", "male"] as const).map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => {
              voiceTouched.current = true;
              setVoice(v);
              void persistVoice(v);
            }}
            className={`rounded-full px-2.5 py-1 text-[11px] ${voice === v ? "bg-[#6a2ca8]" : "bg-white/10"}`}
          >
            {v === "female" ? "Calm female" : "Calm male"}
          </button>
        ))}
      </div>
      <label className="mt-2 flex items-center gap-2 text-[11px] text-white/80">
        <input type="checkbox" checked={continuous} onChange={(e) => toggleContinuous(e.target.checked)} />
        Continuous conversation
      </label>
      <button
        type="button"
        onClick={talk}
        disabled={busy}
        className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-[#6a2ca8] py-2 text-sm"
      >
        <Mic className="size-4" /> {continuous && iosSingle && phase === "idle" ? "Tap to continue" : LABEL[phase]}
      </button>
      <p className="mt-1 hidden text-[10px] leading-tight text-white/45 sm:block">Alt+V to close · Alt+C toggles continuous</p>
      {pending > 0 ? (
        <Link to="/review" className="mt-2 block rounded-lg bg-[#fbbf24]/15 px-2.5 py-1.5 text-center text-[12px] font-medium text-[#fcd34d]">
          Review {pending} pending note{pending === 1 ? "" : "s"} →
        </Link>
      ) : null}
      {line ? <p className="mt-2 text-[11px] text-white/60">You: {line}</p> : null}
      {reply ? (
        <p className="mt-1 flex items-start gap-1 text-[12px] leading-snug">
          <Volume2 className="mt-0.5 size-3.5 shrink-0 text-[#c9b6ff]" /> {reply}
        </p>
      ) : null}
    </div>
  );
}
