/** One session owns both transports. Only the current generation may transition. */
import { BARGE_MIN_WORDS, wordCount } from "./voice.ts";

export type Phase =
  "idle" | "connecting" | "interrupted" | "listening" | "thinking" | "speaking" | "error";

/** Shown when speech was sent or finished but no words came back: the state is kept and recoverable, never a silent reset. */
export const NO_SPEECH_MESSAGE = "I didn't catch that. Tap to try again.";

/** Shown when a capture ends with nothing heard and the session goes idle: never a silent reset. */
export const EMPTY_CAPTURE_NOTICE = "Didn't catch that — tap to try again.";

/** Shown when the browser's speech service is unreachable and capture moves to the server recorder without a tap. */
export const RECORDER_SWITCH_NOTICE = "Switched to Recorder — tap once to talk.";

/**
 * Shown when the browser's speech service is unreachable and no server speech key is set, so there is no recorder
 * to fall back to. It is said once, with the keyboard as the manual fallback. It never schedules another attempt.
 */
export const NO_STT_KEY_NOTICE =
  "This browser's speech service can't be reached, and no speech key is set on this server. Type with your keyboard's dictation instead.";

export type RecognizerEvents = {
  onResult: (results: { text: string; final: boolean }[]) => void;
  onEnd: () => void;
  onReady?: () => void;
  isPlaying?: () => boolean;
  continuous?: () => boolean;
  onError: (code?: string) => void;
  /** Recorder-based capture (iPhone): true when speech starts, false when that chunk's speech is over. While true the pause timer is held. */
  onActivity?: (active: boolean) => void;
  /** A line for Diagnostics: per-segment starts, sizes and transcript outcomes. Never secret. */
  onLog?: (line: string) => void;
};

export type Recognizer = {
  start(): void;
  stop(): void;
  abort(): void;
  /** Keep the capture alive across a reply and forget the completed turn's results. */
  nextTurn?: () => void;
  waitsForReady?: boolean;
  /** True when the engine starts its next utterance by itself after a reply (recorder capture). Browser engines on iOS need a tap. */
  resumes?: boolean;
  /** Which engine this is. A browser engine that cannot reach its speech service fails over to the recorder. */
  engine?: "browser" | "recorder";
};

export type RealtimeEvents = {
  ready(): void;
  speech(): void;
  thinking(): void;
  speaking(): void;
  line(text: string): void;
  reply(text: string): void;
  done(): void;
  fail(denied?: boolean): void;
  continuous(): boolean;
  isSpeaking(): boolean;
};
export type RealtimePort = { interrupt(): void; commit(): boolean; close(): void };

export type SessionPorts = {
  connect?: (events: RealtimeEvents) => RealtimePort | null;
  release?: () => void;
  /** Fresh instance every time; ended recognizers are never reused (iOS refuses to restart them). */
  createRecognizer: (opts: { continuous: boolean }, ev: RecognizerEvents) => Recognizer | null;
  speak: (
    text: string,
    cb: { onStart: () => void; onEnd: () => void; onError: () => void },
  ) => void;
  cancelSpeech: () => void;
  /** Turns a transcript into the reply to speak (routing, review queue, assistant). */
  process: (transcript: string) => Promise<string>;
};

export type SessionOptions = {
  /** Quiet time after speech before a desktop thought is sent. */
  silenceMs: number;
  /** Diagnostic trace of every step (taps, phase changes, engine events). Shown in the voice panel. */
  onLog?: (line: string) => void;
  isHeld?: () => boolean;
  pauseFor?: (text: string, interim: boolean) => number;
  onEngine?: (mode: "realtime" | "fallback") => void;
  /**
   * Enables hold-and-continue: a recognizer that ends by itself (browsers end them after a short
   * pause) never sends the thought; a fresh one starts after this many ms and the thought is sent
   * only after `silenceMs` of real quiet. Leave undefined for the old end-means-send behaviour.
   */
  restartMs?: number;
  /** Cool-down after a recognizer is aborted before the next one may start (browsers fail a start that races an abort). */
  gapMs?: number;
  /** Audio-route settle before the next capture opens after the assistant's voice ends (iOS: about 220 ms). */
  settleMs?: number;
  /** Restarts allowed in a row with nothing heard before the session gives up and idles. */
  maxIdleRestarts?: number;
  /** Decides whether text heard while the assistant speaks is the user (true) or the speaker's own echo (false). */
  isUserSpeech?: (heard: string, spoken: string) => boolean;
  /** Fired when the user talks over the assistant. */
  onBargeIn?: () => void;
  /** iOS WebKit: single-utterance recognizers (each is restarted by the session, so the thought is never cut). */
  iosSingle: boolean;
  /**
   * False disables the live recognizer during speech. The recorder engine must not listen while the assistant
   * speaks, so the panel passes a function that reads the engine at that moment. Default: on.
   */
  voiceBargeIn?: boolean | (() => boolean);
  /**
   * The browser's speech service failed on this device (network or service-not-allowed). Return true when the
   * server recorder can take over: the session then fails over instead of showing the dead-end message.
   */
  onBrowserSpeechFailed?: () => boolean;
  /** Words heard over the assistant before it is an interruption (default 2). */
  bargeMinWords?: number;
  isContinuous: () => boolean;
  onPhase: (p: Phase) => void;
  onLine?: (text: string) => void;
  onReply?: (text: string) => void;
  onSpeaking?: (on: boolean) => void;
};

export class VoiceSession {
  phase: Phase = "idle";
  private gen = 0;
  private rtc: RealtimePort | null = null;
  private recording = false;
  private sendOnEnd = false;
  private turn = 0;
  private active = false;
  private rec: Recognizer | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private coolTimer: ReturnType<typeof setTimeout> | null = null;
  private cooling = false;
  private pendingOpen: (() => void) | null = null;
  private final = "";
  private interim = "";
  /** Text kept from recognizers that ended earlier in the same thought. */
  private carry = "";
  private idleRestarts = 0;
  private openedAt = 0;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private duplex = false;
  /** True when this turn was opened without a tap (continuous mode); a blocked mic then falls back to idle, not an error. */
  private autoOpened = false;
  private spoken = "";
  /** Speech was heard in this turn (a recorder chunk or a non-empty result). Silence after it is a failure to report, not a reset. */
  private heardSpeech = false;
  /** The engine of the current capture starts its next utterance by itself (see Recognizer.resumes). */
  private engineResumes = false;
  /** The cool-down in progress is the audio-route settle after the assistant's voice (not a barge-in or abort gap). */
  private settling = false;

  private ports: SessionPorts;
  private opts: SessionOptions;

  constructor(ports: SessionPorts, opts: SessionOptions) {
    this.ports = ports;
    this.opts = opts;
  }

  private setPhase(p: Phase) {
    if (this.phase === p) return;
    this.opts.onLog?.(`phase ${this.phase} -> ${p}`);
    this.phase = p;
    if (p === "error" || (p === "idle" && !this.active)) this.ports.release?.();
    this.opts.onPhase(p);
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private clearRestart() {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private teardownRecognizer() {
    this.clearTimer();
    clearTimeout(this.readyTimer);
    this.clearRestart();
    this.pendingOpen = null;
    const rec = this.rec;
    this.rec = null;
    // A torn-down recognizer is not recording, so the flag must not outlive it into the error or retry state.
    this.recording = false;
    if (!rec) return;
    try {
      rec.abort();
    } catch {
      /* already ended */
    }
    this.cooldown(this.opts.gapMs ?? 0);
  }

  /** Hold the next recognizer back for `ms` (a start racing an abort, or an audio route still settling, fails). */
  private cooldown(ms: number, settle = false) {
    if (ms <= 0) return;
    this.cooling = true;
    this.settling = settle;
    if (this.coolTimer) clearTimeout(this.coolTimer);
    this.coolTimer = setTimeout(() => {
      this.coolTimer = null;
      this.cooling = false;
      this.settling = false;
      const open = this.pendingOpen;
      this.pendingOpen = null;
      open?.();
    }, ms);
  }

  /** Run `open` now, or as soon as the previous recognizer's cool-down is over. */
  private whenReady(open: () => void) {
    if (!this.cooling) return open();
    this.pendingOpen = open;
  }

  private holding() {
    return this.opts.restartMs !== undefined && this.active;
  }

  /** Speech was heard (or a single-turn capture ran for a while) yet no words came back: report it, never reset silently. */
  private needsRecovery() {
    return this.heardSpeech || (!this.opts.isContinuous() && Date.now() - this.openedAt > 1500);
  }

  private text() {
    return `${this.final} ${this.interim}`.trim();
  }

  private delay() {
    return this.opts.pauseFor?.(this.text(), !!this.interim) ?? this.opts.silenceMs;
  }

  private connect(gen: number) {
    if (!this.ports.connect) return false;
    const live = () => gen === this.gen && this.active;
    const events: RealtimeEvents = {
      ready: () => {
        if (!live()) return;
        this.opts.onEngine?.("realtime");
        this.setPhase("listening");
      },
      line: (t) => {
        if (live()) this.opts.onLine?.(t);
      },
      reply: (t) => {
        if (live()) this.opts.onReply?.(t);
      },
      thinking: () => {
        if (!live()) return;
        this.opts.onSpeaking?.(false);
        this.setPhase("thinking");
      },
      speaking: () => {
        if (!live()) return;
        this.setPhase("speaking");
        this.opts.onSpeaking?.(true);
      },
      speech: () => {
        if (live()) this.bargeIn();
      },
      continuous: this.opts.isContinuous,
      isSpeaking: () => live() && this.phase === "speaking",
      done: () => {
        if (!live()) return;
        this.opts.onSpeaking?.(false);
        if (!this.opts.isContinuous()) this.stop();
        else this.setPhase("listening");
      },
      fail: (denied) => {
        if (!live()) return;
        const next = ++this.gen;
        this.rtc?.close();
        this.rtc = null;
        this.opts.onSpeaking?.(false);
        if (denied) {
          this.opts.onReply?.("Microphone blocked. Allow access and tap to retry.");
          this.setPhase("error");
          return;
        }
        this.opts.onReply?.(
          "Realtime unavailable. Using standard voice. Please repeat your last thought.",
        );
        this.fallback(next);
      },
    };
    this.rtc = this.ports.connect(events);
    if (!this.rtc) return false;
    this.setPhase("connecting");
    return true;
  }

  /** Begin one listening turn. Call synchronously from a tap on iOS (auto = continuous re-open without a tap). */
  start(auto = false) {
    this.opts.onLog?.(`start auto=${auto} phase=${this.phase}`);
    if (this.rtc || this.phase === "thinking" || this.phase === "speaking") {
      this.opts.onLog?.(`start ignored: rtc=${!!this.rtc} phase=${this.phase}`);
      return;
    }
    if (this.phase === "error") {
      this.turn++;
      this.ports.cancelSpeech();
    }
    this.teardownRecognizer();
    const gen = ++this.gen;
    this.final = "";
    this.interim = "";
    this.carry = "";
    this.idleRestarts = 0;
    this.autoOpened = auto;
    this.active = true;
    if (!auto && this.connect(gen)) return;
    this.fallback(gen);
  }

  private fallback(gen: number) {
    this.opts.onEngine?.("fallback");
    this.recording = false;
    this.sendOnEnd = false;
    this.duplex = false;
    this.heardSpeech = false;
    // A barge-in or continuous re-open keeps showing "Listening" through its short cool-down.
    // The audio-route settle after a reply does not: the mic is not open yet, so show "Connecting".
    if (this.cooling) this.setPhase(this.autoOpened && !this.settling ? "listening" : "connecting");
    this.whenReady(() => this.openRecognizer(gen));
  }

  /** Create and start one recognizer for the current thought (also used to continue it after an end). */
  private openRecognizer(gen: number) {
    if (gen !== this.gen || !this.active) return;
    const current = () => gen === this.gen && this.rec === rec && this.active;
    const live = () => current() && this.phase === "listening";
    const ready = () => {
      if (!current()) return;
      clearTimeout(this.readyTimer);
      this.openedAt = Date.now();
      this.opts.onLog?.("engine ready");
      if (this.phase === "connecting") this.setPhase("listening");
    };
    const rec = this.ports.createRecognizer(
      { continuous: !this.opts.iosSingle },
      {
        onReady: ready,
        onLog: (line) => this.opts.onLog?.(line),
        isPlaying: () => this.phase === "speaking",
        continuous: this.opts.isContinuous,
        onResult: (results) => {
          if (!current()) return;
          ready();
          if (this.duplex && !live()) {
            const heard = results
              .map((r) => r.text)
              .join(" ")
              .trim();
            if (
              !heard ||
              (this.phase === "speaking" && !this.opts.isUserSpeech?.(heard, this.spoken))
            )
              return;
            this.resumeInput();
          }
          if (!live()) return;
          const finals = results.filter((r) => r.final).map((r) => r.text);
          this.final = [this.carry, ...finals].join(" ").trim();
          this.interim = results
            .filter((r) => !r.final)
            .map((r) => r.text)
            .join(" ")
            .trim();
          const t = this.text();
          if (t) this.idleRestarts = 0;
          if (t) this.heardSpeech = true;
          this.opts.onLine?.(t);
          // Only a full silence window of quiet ends the thought; partials just re-arm the timer.
          this.clearTimer();
          if (t && !this.recording && !this.opts.isHeld?.())
            this.timer = setTimeout(() => gen === this.gen && this.commit(), this.delay());
        },
        onEnd: () => {
          this.opts.onLog?.(`engine ended current=${current()}`);
          if (current()) this.ended(gen);
        },
        onActivity: (active) => {
          if (!current()) return;
          if (active && this.duplex) this.resumeInput();
          if (!live()) return;
          this.recording = active;
          if (active) this.heardSpeech = true;
          if (active) this.clearTimer(); // still talking: never send a half-spoken thought
        },
        onError: (code) => {
          this.opts.onLog?.(`engine error ${code ?? "unknown"} current=${current()}`);
          if (!current()) return;
          // The browser's speech service is unreachable on this device. With a server recorder, capture moves to it
          // without a tap. With no speech key, keep what was heard and say so once: a retry would reach the same service.
          if (rec?.engine === "browser" && (code === "network" || code === "service-not-allowed")) {
            if (this.opts.onBrowserSpeechFailed?.()) return this.failOverToRecorder();
            if (this.text()) return this.commit();
            return this.captureFailure(NO_STT_KEY_NOTICE);
          }
          if (code === "not-allowed" || code === "service-not-allowed") {
            if (this.autoOpened && !rec?.waitsForReady) return this.toIdle();
            this.captureFailure(
              code === "service-not-allowed"
                ? "Speech recognition is unavailable. Check dictation permissions or use server transcription."
                : "Microphone access was blocked. Allow it in Settings and tap again.",
            );
            return;
          }
          if (code === "transcription" || code === "audio-capture") {
            this.captureFailure(
              code === "transcription"
                ? "Could not transcribe the recording. Check the speech provider and tap to retry."
                : "Could not capture audio. Check your microphone and tap to retry.",
            );
            return;
          }
          // Benign endings (nothing heard, aborted by a racing start) continue the thought when holding.
          if ((code === "no-speech" || code === "aborted") && this.holding())
            return this.ended(gen);
          if (this.text()) this.commit();
          else if (rec?.waitsForReady)
            this.captureFailure(
              code === "network"
                ? "The browser's speech service couldn't be reached. Check your connection and tap to retry."
                : "Dictation stopped (" + (code || "unknown error") + "). Tap to retry.",
            );
          else this.idleWithNotice();
        },
      },
    );
    if (!rec) {
      this.opts.onReply?.(
        "Voice input is unavailable. Try Chrome or Safari with microphone access.",
      );
      this.setPhase("error");
      return;
    }
    this.rec = rec;
    this.engineResumes = !!rec.resumes;
    // iOS ends the browser recognizer after each utterance and cannot keep one open across turns.
    this.duplex = !!rec.nextTurn && this.opts.isContinuous() && !this.opts.iosSingle;
    this.openedAt = Date.now();
    if (this.phase !== "thinking" && this.phase !== "speaking") {
      this.setPhase(rec.waitsForReady ? "connecting" : "listening");
    }
    if (rec.waitsForReady) {
      this.readyTimer = setTimeout(() => {
        if (current())
          this.captureFailure("Microphone did not start. Check permissions and tap to retry.");
      }, 30000);
    }
    try {
      this.opts.onLog?.("engine start()");
      rec.start();
    } catch {
      if (this.opts.isContinuous() && rec.waitsForReady) this.ended(gen);
      else if (this.text()) this.commit();
      else if (this.opts.isContinuous()) this.ended(gen);
      else this.captureFailure("Dictation could not start. Tap to retry.");
    }
  }

  private captureFailure(message: string) {
    this.active = false;
    this.gen++;
    this.turn++;
    this.teardownRecognizer();
    this.ports.cancelSpeech();
    this.opts.onSpeaking?.(false);
    this.opts.onReply?.(message);
    this.setPhase("error");
  }

  private resumeInput() {
    if (this.phase !== "speaking" && this.phase !== "thinking") return;
    this.turn++;
    this.opts.onBargeIn?.();
    this.setPhase("interrupted");
    this.ports.cancelSpeech();
    this.opts.onSpeaking?.(false);
    this.setPhase("listening");
  }

  /**
   * The browser ended its recognizer (it does after a short pause, or after one utterance on iOS).
   * While holding, that is NOT the end of the thought: keep the text, start a fresh recognizer, and let
   * the silence timer (armed at the last words) decide when to send.
   */
  private ended(gen: number) {
    clearTimeout(this.readyTimer);
    const t = this.text();
    // A normal dictation timeout is not a failed start. Bound only rapid failures.
    if (Date.now() - this.openedAt > 1500) this.idleRestarts = 0;
    const keepGoing =
      !this.sendOnEnd &&
      this.holding() &&
      (t !== "" ||
        (this.opts.isContinuous() && this.idleRestarts < (this.opts.maxIdleRestarts ?? 6)));
    if (!keepGoing) {
      this.clearTimer();
      if (t) this.commit();
      else if (this.sendOnEnd || this.heardSpeech) this.captureFailure(NO_SPEECH_MESSAGE);
      else if (this.opts.isContinuous() && this.rec?.waitsForReady && !this.sendOnEnd)
        this.captureFailure(
          "This browser stopped dictation repeatedly. Check speech recognition access, or type with your keyboard's dictation.",
        );
      else this.idleWithNotice();
      return;
    }
    if (!t) this.idleRestarts++;
    // A held thought whose pause timer was cleared (speech heard but nothing transcribed) must still be sent.
    if (t && !this.timer && !this.opts.isHeld?.())
      this.timer = setTimeout(
        () => gen === this.gen && this.phase === "listening" && this.commit(),
        this.delay(),
      );
    this.carry = t;
    this.final = t;
    this.interim = "";
    const rec = this.rec;
    this.rec = null;
    try {
      rec?.abort();
    } catch {
      /* already ended */
    }
    this.clearRestart();
    const delay = this.opts.restartMs ?? 100;
    this.restartTimer = setTimeout(
      () => {
        this.restartTimer = null;
        if (gen !== this.gen || !this.active) return;
        this.whenReady(() => this.openRecognizer(gen));
      },
      rec?.waitsForReady ? Math.min(2000, delay * 2 ** Math.max(0, this.idleRestarts - 1)) : delay,
    );
  }

  /** Idle, with a visible notice that the capture came back empty. Never a silent reset. */
  private idleWithNotice() {
    this.opts.onReply?.(EMPTY_CAPTURE_NOTICE);
    this.toIdle();
  }

  /** The browser's speech service is unreachable on this device: capture continues on the server recorder. */
  private failOverToRecorder() {
    this.opts.onLog?.("browser speech unreachable: continuing on the server recorder");
    this.clearRestart();
    this.heardSpeech = false;
    this.idleRestarts = 0;
    this.teardownRecognizer();
    if (this.autoOpened) {
      // Re-opened without a tap: the recorder needs a gesture to take the microphone, so ask for one.
      this.opts.onReply?.(RECORDER_SWITCH_NOTICE);
      this.toIdle();
      return;
    }
    const gen = ++this.gen;
    this.setPhase("connecting");
    this.whenReady(() => this.openRecognizer(gen));
  }

  private toIdle() {
    this.active = false;
    this.gen++;
    this.teardownRecognizer();
    this.setPhase("idle");
  }

  /** Tap on the main button: stops a live capture (sending only real text) or starts one. */
  tap() {
    this.opts.onLog?.(`tap in phase=${this.phase} rtc=${!!this.rtc} recording=${this.recording}`);
    if (this.phase === "listening" && this.opts.isContinuous() && (this.duplex || this.rtc))
      return this.stop();
    if (this.rtc) {
      if (this.phase === "connecting") return this.stop();
      if (this.phase === "speaking" || this.phase === "thinking") this.bargeIn();
      else if (!this.rtc.commit()) this.stop();
      return;
    }
    if (this.phase === "connecting") return this.stop();
    if (this.phase === "speaking" || this.phase === "thinking") return this.bargeIn();
    if (this.phase === "listening" && this.recording) {
      this.sendOnEnd = true;
      this.rec?.stop();
      return;
    }
    if (this.phase === "listening") {
      if (this.text()) this.commit();
      else if (this.needsRecovery()) this.captureFailure(NO_SPEECH_MESSAGE);
      else this.toIdle(); // a deliberate tap-to-stop with nothing said is a stop, not an empty capture
      return;
    }
    this.start();
  }

  private commit() {
    const text = this.text();
    this.opts.onLog?.(`commit chars=${text.length}`);
    if (!text) return this.needsRecovery() ? this.captureFailure(NO_SPEECH_MESSAGE) : this.idleWithNotice();
    if (this.duplex && this.opts.isContinuous() && !this.sendOnEnd) {
      this.clearTimer();
      this.rec?.nextTurn?.();
      this.final = this.interim = this.carry = "";
      this.recording = false;
      this.sendOnEnd = false;
    } else {
      this.duplex = false;
      this.gen++;
      this.teardownRecognizer();
    }
    this.setPhase("thinking");
    const turn = ++this.turn;
    this.ports.process(text).then(
      (reply) => {
        this.opts.onLog?.(`reply: ${reply.slice(0, 60)}`);
        if (turn === this.turn) this.say(reply, turn, false);
      },
      (err: unknown) => {
        if (turn !== this.turn) return;
        const msg = "Something went wrong. Please try again.";
        const detail = err instanceof Error && err.message ? ` (${err.message.slice(0, 120)})` : "";
        this.opts.onReply?.(msg + detail);
        if (this.duplex) return this.captureFailure(msg + detail);
        this.setPhase("error");
        this.say(msg, turn, true);
      },
    );
  }

  private say(text: string, turn: number, isError: boolean) {
    if (!isError) this.opts.onReply?.(text);
    let finished = false;
    const done = () => {
      if (finished || turn !== this.turn) return;
      finished = true;
      if (!isError && this.duplex && this.active && this.opts.isContinuous()) {
        this.opts.onSpeaking?.(false);
        // "Listening" only while a recognizer really runs. A restart still pending is "connecting".
        // Anything else is the honest tap-to-reply state (idle), not a dead "Listening".
        if (this.rec) this.setPhase("listening");
        else if (this.restartTimer || this.pendingOpen) this.setPhase("connecting");
        else this.toIdle();
        return;
      }
      this.teardownRecognizer();
      this.opts.onSpeaking?.(false);
      // The audio route needs a moment after the assistant's voice before a new capture may open.
      if (!isError) this.cooldown(this.opts.settleMs ?? 0, true);
      // Continuous: the next turn opens by itself. iOS does so only with a resumable recorder; a browser engine needs a tap.
      if (!isError && this.active && this.opts.isContinuous() && (!this.opts.iosSingle || this.engineResumes)) {
        this.setPhase(this.opts.iosSingle ? "connecting" : "idle");
        // Other platforms re-open the mic by themselves. If the browser refuses, onError(not-allowed) drops to idle.
        this.start(true);
      } else {
        this.toIdle();
      }
    };
    if (!text.trim()) return done();
    if (!isError) {
      this.setPhase("speaking");
      this.spoken = text;
      if (!this.duplex) this.listenWhileSpeaking(turn);
    }
    this.ports.speak(text, {
      onStart: () => {
        if (turn === this.turn) this.opts.onSpeaking?.(true);
      },
      onEnd: done,
      onError: done,
    });
  }

  /** Keep the mic live while speaking so the user can interrupt by voice, on every platform. */
  private listenWhileSpeaking(turn: number) {
    if (!this.active || !this.opts.isContinuous() || !this.opts.isUserSpeech) return;
    // Recorder-based capture (iPhone) would transcribe the assistant's own voice: interrupt by tap instead.
    const bargeIn =
      typeof this.opts.voiceBargeIn === "function" ? this.opts.voiceBargeIn() : this.opts.voiceBargeIn;
    if (bargeIn === false) return;
    const open = () => turn === this.turn && this.phase === "speaking" && this.active;
    const launch = () => {
      if (!open()) return;
      const rec = this.ports.createRecognizer(
        { continuous: true },
        {
          onResult: (results) => {
            if (!open() || this.rec !== rec) return;
            const heard = results
              .map((r) => r.text)
              .join(" ")
              .trim();
            if (
              heard &&
              wordCount(heard) >= (this.opts.bargeMinWords ?? BARGE_MIN_WORDS) &&
              this.opts.isUserSpeech?.(heard, this.spoken)
            ) {
              this.opts.onBargeIn?.();
              this.bargeIn(heard); // the words that interrupted stay part of the new thought
            }
          },
          onEnd: () => {
            if (!open() || this.rec !== rec) return;
            this.rec = null;
            this.clearRestart();
            this.restartTimer = setTimeout(() => {
              this.restartTimer = null;
              this.whenReady(launch);
            }, this.opts.restartMs ?? 100);
          },
          onError: () => {},
        },
      );
      if (!rec) return;
      this.rec = rec;
      try {
        rec.start();
      } catch {
        this.rec = null; // barge-in by tap or energy still works
      }
    };
    this.whenReady(launch);
  }

  /** The user talked over the assistant: cut speech, drop the queue, listen (seeded with what they already said). */
  bargeIn(seed = "") {
    if (this.rtc) {
      if (this.phase !== "speaking" && this.phase !== "thinking") return;
      this.setPhase("interrupted");
      this.rtc.interrupt();
      this.opts.onSpeaking?.(false);
      if (this.rtc) this.setPhase("listening");
      return;
    }
    if (this.duplex) return this.resumeInput();
    if (this.phase !== "speaking") return;
    this.turn++;
    this.ports.cancelSpeech();
    this.opts.onSpeaking?.(false);
    this.setPhase("interrupted");
    this.start(true);
    if (seed) {
      this.carry = seed;
      this.final = seed;
      this.opts.onLine?.(seed);
      this.timer = setTimeout(() => this.phase === "listening" && this.commit(), this.delay());
    }
  }

  dispose() {
    this.stop();
    if (this.coolTimer) clearTimeout(this.coolTimer);
    this.coolTimer = null;
    this.cooling = false;
  }

  suspend() {
    if (this.phase === "idle" || this.phase === "interrupted") return;
    this.stop();
    this.setPhase("interrupted");
  }

  /** Close the session: stop everything and return to idle. */
  stop() {
    this.active = false;
    this.rtc?.close();
    this.rtc = null;
    this.turn++;
    this.gen++;
    this.teardownRecognizer();
    this.ports.cancelSpeech();
    this.opts.onSpeaking?.(false);
    this.setPhase("idle");
  }
}
