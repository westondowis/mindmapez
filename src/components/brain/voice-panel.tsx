import { ChevronDown, Mic, Volume2 } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setUiSfxTalking } from "@/lib/nether-audio";
import { askAssistant, setVoiceChoice, voiceIngest } from "@/lib/server/assistant";
import { listHubAgents, sendHubMessage } from "@/lib/server/hub";
import { parseModelTarget } from "@/lib/hub/voice-target";
import { synthesizeSpeech, transcribeSpeech } from "@/lib/server/ai";
import { recorderRecognizer } from "@/lib/voice-recorder";
import { createBrowserRecognizer, type SpeechRecognitionLike } from "@/lib/voice-browser";
import { getGraph } from "@/lib/server/memories";
import { listReviews, queueReview, recordVoiceTurn } from "@/lib/server/reviews";
import {
  RECOGNIZER_GAP_MS,
  RECOGNIZER_RESTART_MS,
  RECOGNIZER_SETTLE_MS,
  SILENT_WAV,
  VAD_SILENCE_MS,
  currentDictationEngine,
  isEchoOf,
  isIOSWebKit,
  adaptivePause,
  markBrowserSpeechUnavailable,
} from "@/lib/voice";
import { createTurnProcessor } from "@/lib/voice-ingest";
import type { VoiceGlow } from "@/lib/voice-glow";
import { VoiceMic } from "@/lib/voice-mic";
import { connectRealtime } from "@/lib/voice-realtime";
import { runVoiceTool, startRealtime, voiceCapabilities, voicePin } from "@/lib/server/voice";
import { VoiceSession, type Phase } from "@/lib/voice-session";
import {
  playServerAudio,
  setAudioSessionType as setAudioSession,
  primeSynth,
  speakNative,
  type VoiceChoice,
} from "@/lib/voice-synth";
import { describeError, describeSttFailure } from "@/lib/voice-stt";

declare global {
  interface Window {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  }
}

/**
 * One recorded thought, sent to the server for transcription. Every outcome is written to Diagnostics with its
 * non-secret reason, so a failure is never just "Could not transcribe". Returns the text, "" for silence, or
 * null for a failed request.
 */
async function transcribeSegment(
  dataUrl: string,
  signal: AbortSignal,
  log: (line: string) => void,
): Promise<string | null> {
  try {
    const r = await transcribeSpeech({ data: { dataUrl }, signal });
    if (r.ok) {
      log(`stt ok chars=${r.text.length}`);
      return r.text;
    }
    log(`stt failed ${describeSttFailure(r.failure)}`);
    // Too short to hold speech: nothing to transcribe, which is not a provider failure.
    return r.failure.code === "too_short" ? "" : null;
  } catch (err) {
    log(`stt threw ${describeError(err)}`);
    return null;
  }
}

const LABEL: Record<Phase, string> = {
  idle: "Tap to talk",
  connecting: "Connecting… Tap to stop",
  interrupted: "Tap to resume",
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking… Tap to interrupt",
  error: "Try again",
};

/** Counts VoicePanel mounts on this page load, so each diagnostics line says which mount wrote it. */
let panelMounts = 0;

export function VoicePanel({
  glow,
  sector,
  branch,
  onNavigate,
  onSpeaking,
  onActiveChange,
}: {
  glow: VoiceGlow;
  sector: string | null;
  branch: string | null;
  onNavigate: (id: string) => boolean;
  onSpeaking: (on: boolean) => void;
  /** True while voice mode is open or listening, thinking or speaking (ambient sound stays quiet). */
  onActiveChange?: (active: boolean) => void;
}) {
  const qc = useQueryClient();
  const [engine, setEngine] = useState<"realtime" | "fallback">("fallback");
  const capabilityQuery = useQuery({
    queryKey: ["voice-capabilities"],
    queryFn: () => voiceCapabilities(),
    staleTime: 60000,
    retry: 1,
  });
  const capabilities = capabilityQuery.data;
  const pin = useQuery({
    queryKey: ["voice-pin", branch],
    enabled: !!branch && !!capabilities?.realtime,
    queryFn: () => voicePin({ data: { id: branch! } }),
  });
  const pending =
    useQuery({ queryKey: ["reviews"], queryFn: () => listReviews() }).data?.length ?? 0;
  const [compactReply, setCompactReply] = useState(false);
  const [open, setOpen] = useState(false);
  const [voice, setVoice] = useState<VoiceChoice>(() => {
    try {
      return typeof window !== "undefined" && localStorage.getItem("mm-voice") === "male"
        ? "male"
        : "female";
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
          try {
            localStorage.removeItem("mm-voice-dirty");
          } catch {
            /* storage unavailable */
          }
          void qc.invalidateQueries({ queryKey: ["graph"] });
        }
      },
      () => {},
    );
  };
  const serverVoice = useQuery({
    queryKey: ["graph"],
    queryFn: () => getGraph(),
    staleTime: 60_000,
  }).data?.voiceChoice;
  const hold = useRef<number | null>(null);
  const listeningSince = useRef(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [line, setLine] = useState("");
  // Diagnostic trace shown in the panel. A fresh page load starts it empty.
  const [diag, setDiag] = useState<string[]>([]);
  // A remount starts an empty trace. The mount number on every line shows when that happened: "#2" lines
  // with no "#1" lines before them mean the panel was rebuilt and the earlier trace was lost.
  const [mountNo] = useState(() => ++panelMounts);
  const logDiag = useCallback(
    (entry: string) =>
      setDiag((d) => [
        ...d.slice(-59),
        `${new Date().toLocaleTimeString("en-US", { hour12: false })} #${mountNo} ${entry}`,
      ]),
    [mountNo],
  );
  useEffect(() => logDiag("panel mounted (page loaded)"), [logDiag]);
  const [reply, setReply] = useState("");
  const [continuous, setContinuous] = useState(true);
  const live = useRef({
    voice,
    continuous,
    open,
    onSpeaking,
    capabilities,
    sector,
    branch,
    onNavigate,
  });
  live.current = { voice, continuous, open, onSpeaking, capabilities, sector, branch, onNavigate };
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
  const interrupt = useRef<() => void>(() => {});
  const mic = useMemo(() => new VoiceMic(() => interrupt.current()), []);
  const recorderMode = useRef(false);
  const iosSingle = useMemo(() => isIOSWebKit(), []);
  const mobile =
    iosSingle || (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

  // Connected models for "ask <model> ..." routing; refreshed at most once a minute, failures mean no routing.
  const hubAgents = useRef<{ at: number; list: { id: string; displayName: string }[] }>({ at: 0, list: [] });
  const hubChats = useRef<Record<string, string>>({});

  const turns = useMemo(
    () =>
      createTurnProcessor({
        route: async (prompt) => {
          try {
            if (Date.now() - hubAgents.current.at > 60_000) {
              const agents = await listHubAgents();
              hubAgents.current = { at: Date.now(), list: agents.filter((a) => a.enabled && a.capabilities.includes("voice")) };
            }
            const target = parseModelTarget(prompt, hubAgents.current.list);
            if (!target) return null;
            const res = await sendHubMessage({
              data: { agentId: target.agent.id, chatId: hubChats.current[target.agent.id] ?? null, text: target.text, channel: "voice" },
            });
            if (!res.ok) return res.error;
            hubChats.current[target.agent.id] = res.chatId;
            return res.reply;
          } catch {
            return null;
          }
        },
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
        },
      }),
    [qc],
  );

  const session = useMemo(
    () =>
      new VoiceSession(
        {
          connect: (events) => {
            const { capabilities: config, sector, branch, voice } = live.current;
            if (
              !config?.realtime ||
              typeof RTCPeerConnection === "undefined" ||
              !navigator.mediaDevices?.getUserMedia
            )
              return null;
            return connectRealtime(
              {
                mic,
                audio: audioEl(),
                followRemote: (ctx, stream) => glow.followRemote(ctx, stream),
                offer: (sdp, signal) =>
                  startRealtime({
                    data: {
                      sdp,
                      choice: voice,
                      sector,
                      active: branch,
                      continuous: events.continuous(),
                    },
                    signal,
                  }),
                tool: async (name, args, signal) => {
                  if (!args || typeof args !== "object" || Array.isArray(args))
                    throw new Error("Invalid tool input");
                  // Server validates the exact schema and resolves the user for every call.
                  const result = await runVoiceTool({
                    data: { ...args, name } as Parameters<typeof runVoiceTool>[0]["data"],
                    signal,
                  });
                  if (signal.aborted) return;
                  if (result.queued) void qc.invalidateQueries({ queryKey: ["reviews"] });
                  if (result.navigate && !live.current.onNavigate(result.navigate.id))
                    return { error: "Refresh the graph and try again." };
                  return result;
                },
              },
              events,
            );
          },
          release: () => {
            mic.release();
            const audio = silentAudio.current;
            if (audio) {
              audio.pause();
              audio.srcObject = null;
              audio.removeAttribute("src");
              audio.load();
            }
          },
          createRecognizer: (o, ev) => {
            // The server recorder is primary on iPhone, iPad and Tesla, and wherever browser speech has failed
            // on this device. The browser engine is the default elsewhere.
            recorderMode.current = currentDictationEngine(!!live.current.capabilities?.recorder) === "recorder";
            if (recorderMode.current) {
              return recorderRecognizer(mic, ev, (dataUrl, signal) => transcribeSegment(dataUrl, signal, logDiag));
            }
            // Stop assistant audio before the audio session changes, so the route is free for the capture.
            speakToken.current++;
            stopSpeech.current();
            stopSpeech.current = () => {};
            // WebKit dictation cannot share its input with a live getUserMedia track: release it first.
            if (mic.inUse) mic.release();
            setAudioSession("play-and-record");
            return createBrowserRecognizer(
              window.SpeechRecognition || window.webkitSpeechRecognition,
              { continuous: o.continuous, ios: iosSingle },
              ev,
            );
          },
          process: turns.process,
          cancelSpeech: () => {
            speakToken.current++;
            stopSpeech.current();
            stopSpeech.current = () => {};
          },
          speak: (text, cb) => {
            let stopMeter: (() => void) | undefined;
            if (!recorderMode.current && !live.current.continuous) setAudioSession("playback");
            const finish = () => {
              stopMeter?.();
              if (live.current.open) setAudioSession("play-and-record");
              cb.onEnd();
            };
            const token = ++speakToken.current;
            const fallback = () => {
              if (token !== speakToken.current) return;
              stopMeter?.();
              stopSpeech.current = speakNative(text, live.current.voice, {
                onStart: cb.onStart,
                onSentence: (chunk) => glow.sentence(chunk),
                onWord: () => glow.word(),
                onEnd: finish,
                onError: cb.onEnd,
              });
            };
            // Server TTS through the one tap-unlocked <audio> element (the iPhone silent switch mutes speechSynthesis, not this).
            stopSpeech.current = () => {
              speakToken.current++;
            };
            if (!live.current.capabilities?.tts) return fallback();
            const request = new AbortController();
            stopSpeech.current = () => request.abort();
            void synthesizeSpeech({
              data: { text, choice: live.current.voice },
              signal: request.signal,
            }).then((res) => {
              if (token !== speakToken.current) return;
              if (!res.ok) return fallback();
              stopMeter = glow.followClip(audioEl(), res.dataUrl, text);
              const stop = playServerAudio(audioEl(), res.dataUrl, {
                onStart: cb.onStart,
                onEnd: finish,
                onError: fallback, // nothing was heard: speak natively instead
              });
              // A synchronous play() failure may already have installed native speech.
              if (audioEl().onplaying)
                stopSpeech.current = () => {
                  stopMeter?.();
                  stop();
                };
            }, fallback);
          },
        },
        {
          silenceMs: VAD_SILENCE_MS,
          isHeld: () => hold.current !== null,
          pauseFor: (text, interim) => adaptivePause(text, interim, recorderMode.current),
          onEngine: setEngine,
          // The browser speech service is unreachable here. Continue on the server recorder when it can run.
          onBrowserSpeechFailed: () => {
            if (!live.current.capabilities?.recorder) return false;
            markBrowserSpeechUnavailable();
            return true;
          },
          // Live barge-in runs only on the browser engine. The recorder must not listen while the assistant speaks.
          voiceBargeIn: () =>
            !iosSingle &&
            currentDictationEngine(!!live.current.capabilities?.recorder) !== "recorder" &&
            typeof window !== "undefined" &&
            !!(window.SpeechRecognition || window.webkitSpeechRecognition),
          restartMs: RECOGNIZER_RESTART_MS,
          gapMs: RECOGNIZER_GAP_MS,
          // The audio route settles after the assistant's voice on every platform before the next capture opens.
          settleMs: RECOGNIZER_SETTLE_MS,
          isUserSpeech: (heard, spoken) => !isEchoOf(heard, spoken),
          onBargeIn: () => {
            bargedIn.current = true;
          },
          iosSingle,
          onLog: logDiag,
          isContinuous: () => live.current.continuous,
          onPhase: (next) => {
            if (next === "listening") listeningSince.current = performance.now();
            setPhase(next);
          },
          onLine: setLine,
          onReply: setReply,
          onSpeaking: (on) => {
            glow.setPlaying(on);
            if (mobile) setCompactReply(on);
            live.current.onSpeaking(on);
          },
        },
      ),
    [turns, iosSingle, mobile, mic, qc, glow, logDiag],
  );
  interrupt.current = () => session.suspend();

  // The account's saved voice wins on a new device or after a reload (unless the user just picked one).
  useEffect(() => {
    if (!serverVoice || voiceTouched.current) return;
    let local: string | null = null;
    let dirty = false;
    try {
      local = localStorage.getItem("mm-voice");
      dirty = localStorage.getItem("mm-voice-dirty") === "1";
    } catch {
      /* storage unavailable */
    }
    // A pick the account never received (offline, failed call) is the user's latest choice: it wins and is re-sent.
    if (dirty && (local === "male" || local === "female")) {
      setVoice(local);
      if (local !== serverVoice) void persistVoice(local);
      else
        try {
          localStorage.removeItem("mm-voice-dirty");
        } catch {
          /* storage unavailable */
        }
      return;
    }
    setVoice(serverVoice);
    try {
      localStorage.setItem("mm-voice", serverVoice);
    } catch {
      /* storage unavailable */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverVoice]);

  // Clean teardown on unmount / app switch / sleep.
  useEffect(() => {
    const warm = () => void window.speechSynthesis?.getVoices();
    warm();
    window.speechSynthesis?.addEventListener?.("voiceschanged", warm);
    const suspend = () => {
      hold.current = null;
      if (live.current.open) session.suspend();
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") suspend();
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", suspend);
    window.addEventListener("mindmeld:pause-voice", suspend);
    return () => {
      window.speechSynthesis?.removeEventListener?.("voiceschanged", warm);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", suspend);
      window.removeEventListener("mindmeld:pause-voice", suspend);
      session.dispose();
      mic.release();
    };
  }, [session, mic]);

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
      if (p) void p.catch(() => {});
    } catch {
      // no HTMLAudioElement: nothing to unlock
    }
  }

  function talk() {
    if (["idle", "error", "interrupted"].includes(session.phase)) {
      window.dispatchEvent(new Event("mindmeld:start-voice"));
      setReply("");
      setLine("");
      primeFromGesture();
    }
    if (session.phase === "speaking") bargedIn.current = true;
    session.tap();
  }

  function openVoice() {
    if (live.current.open) return;
    live.current.open = true;
    setOpen(true);
    setLine("");
    setReply("");
    if (!mobile && !capabilityQuery.isPending) talk();
  }

  function closeVoice() {
    hold.current = null;
    live.current.open = false;
    setOpen(false);
    session.stop();
    bargedIn.current = false;
    // Anything recorded is queued for review, never dropped.
    if (turns.hasDraft()) void turns.flush().catch(() => {});
  }

  const toggleContinuous = (on: boolean) => {
    if (live.current.continuous === on) return;
    hold.current = null;
    // An unchecked box must immediately release hands-free capture. A new mode
    // always starts from a fresh gesture, never a previous turn's callback.
    if (live.current.open && session.phase !== "idle") session.stop();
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
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={openVoice}
          data-testid="voice-trigger"
          title="Alt+V to launch voice mode"
          className="flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border border-white/15 bg-black/60 px-3 py-1.5 text-xs text-white"
        >
          <Mic className="size-3.5" /> {capabilities?.realtime ? "AI Voice Mode" : "Voice Mode"}
        </button>
        {capabilities?.realtime && (
          <p className="min-w-24 max-w-52 flex-1 rounded bg-black/70 p-1 text-[10px] text-white/80">
            Sends audio and allowed context to OpenAI
          </p>
        )}

      </div>
    );
  }

  // Keep the brain visible on small screens. A tap can still interrupt the
  // reply or reveal the transcript and settings without stopping playback.
  if (compactReply && phase === "speaking") {
    return (
      <div className="flex max-w-full items-center rounded-full border border-cyan-200/30 bg-black/80 px-1 text-white backdrop-blur-md">
        <button
          type="button"
          onClick={talk}
          className="flex min-h-11 items-center gap-2 px-2 text-xs"
        >
          <Volume2 className="size-4 text-cyan-200" /> {LABEL.speaking}
        </button>
        <button
          type="button"
          aria-label="Show voice controls"
          onClick={() => setCompactReply(false)}
          className="grid size-11 place-items-center"
        >
          <ChevronDown className="size-4" />
        </button>
        <button
          type="button"
          onClick={closeVoice}
          className="size-11 text-white/70"
          aria-label="Close"
        >
          ✕
        </button>
      </div>
    );
  }

  // iPhone dictation records on the phone whenever the server can transcribe (header label "Recorder").
  const recorderEngine = currentDictationEngine(!!capabilities?.recorder) === "recorder";
  const busy =
    capabilityQuery.isPending || (phase === "thinking" && engine === "fallback" && !continuous);
  return (
    <div data-testid="voice-controls" className="min-w-0 w-full max-w-lg rounded-2xl border border-[#6a2ca8]/40 bg-black/80 p-3 text-white backdrop-blur-md">
      <div className="flex items-center justify-between">
        <p className="text-xs uppercase tracking-[0.14em] text-[#c9b6ff]">
          Voice ·{" "}
          {phase === "connecting" || capabilityQuery.isPending
            ? "Connecting"
            : (phase === "idle" ? capabilities?.realtime : engine === "realtime")
              ? "Realtime"
              : recorderMode.current || (phase === "idle" && recorderEngine)
                ? "Recorder"
                : "Browser"}
        </p>
        <button type="button" onClick={closeVoice} className="text-white/60" aria-label="Close">
          ✕
        </button>
      </div>
      <div className="mt-2 flex gap-1">
        {(["female", "male"] as const).map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => {
              if (voice === v) return;
              session.stop();
              voiceTouched.current = true;
              setVoice(v);
              void persistVoice(v);
            }}
            className={`rounded-full px-2.5 py-1 text-[11px] ${voice === v ? "bg-[#6a2ca8]" : "bg-white/10"}`}
          >
            {capabilities?.realtime
              ? v === "female"
                ? "Marin · warm"
                : "Cedar · grounded"
              : v === "female"
                ? "Calm female"
                : "Calm male"}
          </button>
        ))}
      </div>
      {branch && typeof pin.data === "boolean" && (
        <button
          type="button"
          className="mt-2 text-xs underline"
          onClick={() => {
            void voicePin({ data: { id: branch, pinned: !pin.data } })
              .then(() => pin.refetch())
              .catch(() => setReply("Could not update voice pin."));
          }}
        >
          {pin.data ? "Unpin branch" : "Pin branch"} for future voice sessions
        </button>
      )}
      <label className="mt-1 flex min-h-11 items-center gap-2 text-xs text-white/90">
        <input
          type="checkbox"
          className="size-5 accent-violet-500"
          checked={continuous}
          onChange={(e) => toggleContinuous(e.target.checked)}
        />
        Continuous conversation
      </label>
      <button
        type="button"
        onPointerDown={(event) => {
          delete event.currentTarget.dataset.started;
          if (
            continuous ||
            event.button !== 0 ||
            !event.isPrimary ||
            !["idle", "interrupted", "error"].includes(session.phase)
          )
            return;
          event.currentTarget.dataset.started = "true";
          event.currentTarget.setPointerCapture(event.pointerId);
          hold.current = event.pointerId;
          talk();
        }}
        onPointerUp={(event) => {
          if (hold.current !== event.pointerId) return;
          hold.current = null;
          if (session.phase === "listening" && performance.now() - listeningSince.current > 300)
            session.tap();
        }}
        onPointerCancel={(event) => {
          delete event.currentTarget.dataset.started;
          if (hold.current !== null) session.stop();
          hold.current = null;
        }}
        onClick={(event) => {
          if (event.detail === 0 || continuous || !event.currentTarget.dataset.started) talk();
          delete event.currentTarget.dataset.started;
        }}
        disabled={busy}
        className="mt-2 flex min-h-11 w-full touch-none select-none items-center justify-center gap-2 rounded-xl bg-[#6a2ca8] py-2 text-sm"
      >
        <Mic className="size-4" />{" "}
        {capabilityQuery.isPending
          ? "Checking voice…"
          : !continuous && phase === "idle"
            ? "Hold or tap to talk"
            : !continuous && phase === "listening"
              ? "Listening… Tap to send"
              : continuous && phase === "listening"
                ? "Listening… Tap to stop"
                : LABEL[phase]}
      </button>
      <p className="mt-1 hidden text-[10px] leading-tight text-white/45 sm:block">
        Alt+V to close · Alt+C toggles continuous
      </p>
      <p className="mt-1 text-[11px] text-white/70" role="status">
        {phase === "interrupted"
          ? "Microphone off. Tap to resume after the interruption."
          : phase === "connecting"
            ? "Wait for Listening before speaking."
            : phase === "idle"
              ? continuous
                ? "Tap to talk. The mic stays on until you stop or leave the app."
                : "Speak once, then release or tap to send."
              : phase === "error"
                ? "Microphone off."
                : continuous && !iosSingle
                  ? "Pause for about two seconds to finish. Speak over a reply to interrupt."
                  : continuous
                    ? "Pause to finish. Tap during a reply to interrupt."
                    : "Tap during a reply to interrupt."}
      </p>
      {pending > 0 ? (
        <Link
          to="/review"
          className="mt-2 block rounded-lg bg-[#fbbf24]/15 px-2.5 py-1.5 text-center text-[12px] font-medium text-[#fcd34d]"
        >
          Review {pending} pending note{pending === 1 ? "" : "s"} →
        </Link>
      ) : null}
      <details data-testid="voice-diagnostics" className="mt-3 text-[10px] text-white/55">
        <summary className="cursor-pointer select-none">Diagnostics ({diag.length})</summary>
        <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-white/5 p-2 font-mono leading-snug">
          {diag.length ? diag.join("\n") : "No events yet."}
        </pre>
        <button
          type="button"
          className="mt-1 rounded border border-white/20 px-2 py-0.5 text-white/75"
          onClick={() => void navigator.clipboard?.writeText(diag.join("\n")).catch(() => {})}
        >
          Copy log
        </button>
      </details>
      {line ? <p className="mt-2 text-[11px] text-white/60">You: {line}</p> : null}
      {reply ? (
        <p className="mt-1 flex items-start gap-1 text-[12px] leading-snug">
          <Volume2 className="mt-0.5 size-3.5 shrink-0 text-[#c9b6ff]" /> {reply}
        </p>
      ) : null}
    </div>
  );
}
