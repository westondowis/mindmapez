import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  EMPTY_CAPTURE_NOTICE,
  NO_STT_KEY_NOTICE,
  RECORDER_SWITCH_NOTICE,
  VoiceSession,
  type Phase,
  type Recognizer,
  type RecognizerEvents,
} from "./voice-session.ts";

const DEAD_END = "The browser's speech service couldn't be reached. Check your connection and tap to retry.";

/**
 * A session wired like the panel: the browser engine until the failover callback marks browser speech
 * unavailable, then the recorder engine for every later recognizer.
 */
function harness(o: {
  continuous?: boolean;
  ios?: boolean;
  /** Present: the session gets a failover callback that returns this. Absent: no failover at all. */
  failover?: boolean;
  restartMs?: number;
  settleMs?: number;
  nextTurn?: boolean;
  bargeIn?: boolean | (() => boolean);
} = {}) {
  const replies: string[] = [];
  const phases: Phase[] = [];
  const recs: { ev: RecognizerEvents; opts: { continuous: boolean }; engine: "browser" | "recorder" }[] = [];
  const failovers: number[] = [];
  let failedOver = false;
  let speak: { onStart(): void; onEnd(): void; onError(): void } | null = null;
  const session = new VoiceSession(
    {
      createRecognizer: (opts, ev) => {
        const engine: "browser" | "recorder" = failedOver ? "recorder" : "browser";
        recs.push({ ev, opts, engine });
        const rec: Recognizer = {
          engine,
          waitsForReady: true,
          start: () => {},
          stop: () => {},
          abort: () => {},
          ...(o.nextTurn ? { nextTurn: () => {} } : {}),
        };
        return rec;
      },
      speak: (_text, cb) => {
        speak = cb;
      },
      cancelSpeech: () => {},
      process: async () => "Hello there.",
    },
    {
      silenceMs: 2000,
      iosSingle: !!o.ios,
      isContinuous: () => !!o.continuous,
      onPhase: (p) => phases.push(p),
      onReply: (t) => replies.push(t),
      restartMs: o.restartMs,
      settleMs: o.settleMs,
      voiceBargeIn: o.bargeIn,
      isUserSpeech: () => true,
      onBrowserSpeechFailed:
        o.failover === undefined
          ? undefined
          : () => {
              failovers.push(1);
              if (o.failover) failedOver = true;
              return !!o.failover;
            },
    },
  );
  const flush = () => new Promise<void>((r) => setImmediate(r));
  return {
    session,
    replies,
    phases,
    recs,
    failovers,
    flush,
    last: () => recs[recs.length - 1]!.ev,
    speakCb: () => speak!,
  };
}

describe("browser speech failover to the server recorder", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("fails over on a network error without the dead-end message", () => {
    const h = harness({ failover: true });
    h.session.start();
    h.last().onError("network");
    assert.equal(h.failovers.length, 1);
    assert.equal(h.recs.length, 2, "the recorder opens right away after a tap");
    assert.equal(h.recs[1]!.engine, "recorder");
    assert.ok(!h.replies.includes(DEAD_END), "no dead-end message while the recorder can run");
  });

  it("fails over on service-not-allowed too", () => {
    const h = harness({ failover: true });
    h.session.start();
    h.last().onError("service-not-allowed");
    assert.equal(h.recs.length, 2);
    assert.equal(h.recs[1]!.engine, "recorder");
    assert.ok(!h.replies.some((t) => t.includes("Speech recognition is unavailable")));
  });

  it("with no speech key, shows the keyboard notice once and does not retry on its own", () => {
    const h = harness({ failover: false });
    h.session.start();
    h.last().onError("network");
    assert.equal(h.failovers.length, 1, "the session asked");
    assert.equal(h.recs.length, 1, "no recorder opens");
    assert.ok(h.replies.includes(NO_STT_KEY_NOTICE));
    assert.ok(!h.replies.includes(DEAD_END), "no tap-to-retry message for a service that cannot be reached");
    assert.equal(h.session.phase, "error");
    mock.timers.tick(10_000);
    assert.equal(h.recs.length, 1, "nothing reopens after the notice");
  });

  it("with no speech key, service-not-allowed gets the same notice", () => {
    const h = harness({ failover: false });
    h.session.start();
    h.last().onError("service-not-allowed");
    assert.equal(h.recs.length, 1);
    assert.ok(h.replies.includes(NO_STT_KEY_NOTICE));
    assert.equal(h.session.phase, "error");
  });

  it("a recorder's network error is reported, not failed over again", () => {
    const h = harness({ failover: true });
    h.session.start();
    h.last().onError("network");
    h.last().onError("network"); // the recorder reports a network error too
    assert.equal(h.failovers.length, 1, "only the browser engine can fail over");
    assert.ok(h.replies.includes(DEAD_END), "a recorder failure is reported, not switched again");
  });

  it("without a tap, asks for one tap instead of opening the microphone silently", () => {
    const h = harness({ failover: true, continuous: true });
    h.session.start(true);
    h.last().onError("network");
    assert.ok(h.replies.includes(RECORDER_SWITCH_NOTICE));
    assert.equal(h.session.phase, "idle");
    assert.equal(h.recs.length, 1, "no recorder opens without a gesture");
    h.session.start();
    assert.equal(h.recs.length, 2);
    assert.equal(h.recs[1]!.engine, "recorder", "the next tap records");
  });
});

describe("empty captures and the listening state", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("an empty capture ends with a visible notice, never a silent reset", () => {
    const h = harness();
    h.session.start();
    h.last().onEnd();
    assert.ok(h.replies.includes(EMPTY_CAPTURE_NOTICE));
    assert.equal(h.session.phase, "idle");
  });

  it("a deliberate tap to stop with nothing said stays quiet", () => {
    const h = harness();
    h.session.start();
    h.last().onReady?.();
    h.session.tap();
    assert.ok(!h.replies.includes(EMPTY_CAPTURE_NOTICE));
    assert.equal(h.session.phase, "idle");
  });

  it("shows Listening only while a recognizer runs after the reply", async () => {
    const h = harness({ continuous: true, restartMs: 100, nextTurn: true });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "hello brain", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speakCb().onStart();
    h.speakCb().onEnd();
    assert.equal(h.session.phase, "listening");
  });

  it("does not claim Listening when the recognizer ended during the reply and the restart is pending", async () => {
    const h = harness({ continuous: true, restartMs: 100, nextTurn: true });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "hello brain", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speakCb().onStart();
    h.last().onEnd(); // the browser ended while the assistant spoke
    h.speakCb().onEnd();
    assert.notEqual(h.session.phase, "listening", "no dead Listening indicator");
    assert.equal(h.session.phase, "connecting");
    mock.timers.tick(100);
    assert.equal(h.recs.length, 2, "the auto-resume opens the next capture");
  });
});

describe("TTS gating and the post-reply settle", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("opens no live recognizer while the assistant speaks, and waits 220 ms before the next capture", async () => {
    const h = harness({ continuous: true, settleMs: 220, bargeIn: () => false });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "hello brain", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speakCb().onStart();
    assert.equal(h.recs.length, 1, "no barge-in recognizer during the reply");
    h.speakCb().onEnd();
    mock.timers.tick(219);
    assert.equal(h.recs.length, 1, "the audio route settles first");
    mock.timers.tick(1);
    assert.equal(h.recs.length, 2, "the next turn opens at 220 ms");
  });
});

describe("a failed transcription clears the capture state", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("drops the recording flag when the segment fails, so the retry starts from a clean state", () => {
    const h = harness({ failover: false });
    h.session.start();
    h.last().onReady?.();
    h.last().onActivity?.(true);
    const recording = () => (h.session as unknown as { recording: boolean }).recording;
    assert.equal(recording(), true);
    h.last().onError("transcription");
    assert.equal(h.session.phase, "error");
    assert.equal(recording(), false, "an errored session is not recording");
  });
});
