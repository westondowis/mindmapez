import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { VoiceSession, type Recognizer, type RecognizerEvents } from "./voice-session.ts";
import { VAD_SILENCE_MS, RECOGNIZER_RESTART_MS, isEchoOf } from "./voice.ts";

function ios() {
  const recs: { ev: RecognizerEvents }[] = [];
  const log: string[] = [];
  let speakCb: { onStart: () => void; onEnd: () => void; onError: () => void } | null = null;
  const session = new VoiceSession(
    {
      createRecognizer: (_o, ev) => {
        recs.push({ ev });
        return { start: () => {}, stop: () => {}, abort: () => {} } as Recognizer;
      },
      speak: (_t, cb) => { speakCb = cb; },
      cancelSpeech: () => log.push("cancelSpeech"),
      process: async () => "Got it, keep going.",
    },
    {
      silenceMs: VAD_SILENCE_MS,
      restartMs: RECOGNIZER_RESTART_MS,
      iosSingle: true,
      isContinuous: () => true,
      isUserSpeech: (heard, spoken) => !isEchoOf(heard, spoken),
      onBargeIn: () => log.push("barge"),
      onPhase: () => {},
    },
  );
  return { session, recs, log, speak: () => speakCb!, last: () => recs[recs.length - 1]!.ev, flush: () => new Promise<void>((r) => setImmediate(r)) };
}

describe("iOS continuous listening", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout"] }));
  afterEach(() => mock.timers.reset());

  it("a recognizer that ends mid-thought is replaced after 120 ms and the text is carried", () => {
    const h = ios();
    h.session.start();
    h.last().onResult([{ text: "I was thinking about", final: true }]);
    h.last().onEnd();
    assert.equal(h.recs.length, 1);
    mock.timers.tick(RECOGNIZER_RESTART_MS);
    assert.equal(h.recs.length, 2, "fresh recognizer");
    h.last().onResult([{ text: "the quarterly numbers", final: true }]);
    assert.equal(h.session.phase, "listening");
  });

  it("3.5 s of quiet sends the thought, 3 s does not", async () => {
    const h = ios();
    h.session.start();
    h.last().onResult([{ text: "here is my idea", final: true }]);
    mock.timers.tick(3000);
    assert.equal(h.session.phase, "listening");
    mock.timers.tick(500);
    await h.flush();
    assert.equal(h.session.phase, "speaking", "committed and replying");
  });

  it("after the reply finishes, iOS waits for a tap instead of claiming it is listening", async () => {
    const h = ios();
    h.session.start();
    h.last().onResult([{ text: "store this thought", final: true }]);
    mock.timers.tick(VAD_SILENCE_MS);
    await h.flush();
    assert.equal(h.session.phase, "speaking");
    mock.timers.tick(300);
    assert.ok(h.recs.length >= 2, "a listener runs while the assistant speaks, iOS included");
    h.speak().onEnd();
    mock.timers.tick(300);
    assert.equal(h.session.phase, "idle");
  });

  it("one stray word does not interrupt; two words do and are kept", async () => {
    const h = ios();
    h.session.start();
    h.last().onResult([{ text: "first thought here", final: true }]);
    mock.timers.tick(VAD_SILENCE_MS);
    await h.flush();
    mock.timers.tick(300);
    h.last().onResult([{ text: "wait", final: false }]);
    assert.equal(h.session.phase, "speaking");
    h.last().onResult([{ text: "wait actually", final: false }]);
    assert.equal(h.session.phase, "listening");
    assert.deepEqual(h.log.filter((x) => x === "barge" || x === "cancelSpeech"), ["barge", "cancelSpeech"]);
  });
});

describe("mobile capture lifecycle", () => {
  function mobile(continuous = true) {
    let rec!: RecognizerEvents;
    let resolve!: (text: string) => void;
    let complete!: () => void;
    const log: string[] = [];
    const session = new VoiceSession({
      createRecognizer: (_, events) => {
        rec = events;
        return {
          waitsForReady: true, start: () => log.push("open"), stop() {},
          nextTurn: () => log.push("reset"), abort: () => log.push("abort"),
        };
      },
      process: text => new Promise<string>(done => { log.push(text); resolve = done; }),
      cancelSpeech: () => log.push("cancel"),
      speak: (text, events) => { log.push(text); complete = events.onEnd; },
      release: () => log.push("release"),
    }, {
      silenceMs: 2000, restartMs: 120, iosSingle: true, isContinuous: () => continuous,
      isUserSpeech: () => true, onPhase() {},
    });
    session.start();
    return { session, log, events: () => rec, reply: async (text: string) => { resolve(text); await Promise.resolve(); }, finish: () => complete() };
  }

  // Skipped: iOS continuous is tap-per-reply now, so no live capture runs through thinking/playback.
  it.skip("keeps capture through thinking and playback and preserves the interrupting words", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = mobile();
    const r = h.events();
    assert.equal(h.session.phase, "connecting");
    r.onReady?.();
    assert.equal(h.session.phase, "listening");
    const dictate = (text: string) => {
      r.onActivity?.(false);
      r.onResult([{ text, final: true }]);
      t.mock.timers.tick(2000);
    };
    dictate("first");
    r.onActivity?.(true);
    await h.reply("obsolete");
    assert.ok(!h.log.includes("obsolete"));
    dictate("continuation");
    await h.reply("hello");
    assert.equal(h.session.phase, "speaking");
    r.onActivity?.(true);
    assert.equal(h.log.at(-1), "cancel");
    assert.equal(h.session.phase, "listening");
    h.finish();
    dictate("wait one second");
    await h.reply("okay");
    h.finish();
    assert.equal(h.session.phase, "listening");
    assert.equal(h.log.filter(x => x === "open").length, 1);
    assert.ok(h.log.includes("wait one second"));
    assert.ok(!h.log.includes("release"));
    h.session.stop();
    assert.equal(h.log.at(-1), "release");
  });

  it("does not exhaust the startup retry budget on ordinary silence", t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const h = mobile();
    for (let i = 0; i < 12; ++i) {
      h.events().onReady?.();
      t.mock.timers.tick(9000);
      h.events().onEnd();
      t.mock.timers.tick(120);
    }
    h.events().onReady?.();
    assert.equal(h.session.phase, "listening");
    h.session.stop();
  });

  it("reports a startup failure instead of silently returning to idle", t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = mobile();
    for (let i = 0; i < 7; ++i) {
      h.events().onEnd();
      t.mock.timers.tick(2500);
    }
    assert.equal(h.session.phase, "error");
    assert.ok(h.log.includes("release"));
  });

  it("with continuous off, releases after one reply and ignores late audio", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = mobile(false);
    h.events().onReady?.();
    h.events().onResult([{ text: "once", final: true }]);
    t.mock.timers.tick(2000);
    await h.reply("done");
    h.finish();
    h.events().onActivity?.(true);
    assert.equal(h.session.phase, "idle");
    assert.equal(h.log.at(-1), "release");
  });
});

/** Recorder engine (MediaRecorder + server transcription): starts its next capture by itself after a reply. */
function recorderIOS(opts: { continuous: boolean; settleMs?: number }) {
  const recs: { ev: RecognizerEvents }[] = [];
  const replies: string[] = [];
  const processed: string[] = [];
  let speakCb: { onStart: () => void; onEnd: () => void; onError: () => void } | null = null;
  const session = new VoiceSession(
    {
      createRecognizer: (_o, ev) => {
        recs.push({ ev });
        return {
          waitsForReady: true,
          resumes: true,
          start: () => {},
          stop: () => ev.onEnd(), // a manual stop finishes the capture
          abort: () => {},
          nextTurn: () => {},
        } as Recognizer;
      },
      speak: (_t, cb) => { speakCb = cb; },
      cancelSpeech: () => {},
      process: async (t) => { processed.push(t); return "Got it. Do you want to save it?"; },
    },
    {
      silenceMs: 2000,
      iosSingle: true,
      settleMs: opts.settleMs,
      isContinuous: () => opts.continuous,
      onPhase: () => {},
      onReply: (t) => replies.push(t),
    },
  );
  return {
    session,
    recs,
    replies,
    processed,
    last: () => recs[recs.length - 1]!.ev,
    speak: () => speakCb!,
    flush: () => new Promise<void>((r) => setImmediate(r)),
  };
}

/** Browser engine on iPhone with no server key: one utterance per recognizer, a fresh one every turn. */
function browserIOS(opts: { continuous: boolean; settleMs?: number }) {
  const recs: { ev: RecognizerEvents }[] = [];
  const replies: string[] = [];
  let speakCb: { onStart: () => void; onEnd: () => void; onError: () => void } | null = null;
  const session = new VoiceSession(
    {
      createRecognizer: (_o, ev) => {
        recs.push({ ev });
        return { waitsForReady: true, start() {}, stop() {}, abort() {}, nextTurn() {} } as Recognizer;
      },
      speak: (_t, cb) => { speakCb = cb; },
      cancelSpeech: () => {},
      process: async () => "Got it. Do you want to save it?",
    },
    {
      silenceMs: 2000,
      iosSingle: true,
      settleMs: opts.settleMs,
      isContinuous: () => opts.continuous,
      onPhase: () => {},
      onReply: (t) => replies.push(t),
    },
  );
  return {
    session,
    recs,
    replies,
    last: () => recs[recs.length - 1]!.ev,
    speak: () => speakCb!,
    flush: () => new Promise<void>((r) => setImmediate(r)),
  };
}

/** Model of WebKit's SpeechRecognition on iOS: it reports "listening" but emits no results when the mic is contended, continuous, or reused. */
function fakeWebKitSpeech(ios: boolean, liveTracks: () => number) {
  const made: { continuous: boolean; starts: number }[] = [];
  class FakeWebKit {
    lang = "";
    continuous = false;
    interimResults = false;
    starts = 0;
    onstart: (() => void) | null = null;
    onresult: ((e: { results: unknown }) => void) | null = null;
    onerror: ((e?: { error?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() {
      made.push(this);
    }
    start() {
      this.starts++;
      this.onstart?.();
      const deaf = this.starts > 1 || (ios && this.continuous) || liveTracks() > 0;
      if (deaf) return;
      setImmediate(() =>
        this.onresult?.({ results: [Object.assign([{ transcript: "hello there" }], { isFinal: true })] }),
      );
    }
    stop() {
      this.onend?.();
    }
    abort() {}
  }
  return { SR: FakeWebKit as unknown as new () => unknown, made };
}

describe("iOS WebKit: recorder primary", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"] }));
  afterEach(() => mock.timers.reset());

  it("iPhone with a server key records on the phone; the browser engine is only the fallback", async () => {
    const { dictationEngine } = await import("./voice.ts");
    assert.equal(dictationEngine({ ios: true, serverRecorder: true }), "recorder");
    assert.equal(dictationEngine({ ios: true, serverRecorder: false }), "browser");
    assert.equal(dictationEngine({ ios: false, serverRecorder: true }), "browser");
  });

  it("continuous on iPhone: after a reply the recorder listens again by itself, once the audio route settles", async () => {
    const h = recorderIOS({ continuous: true, settleMs: 220 });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "store this thought", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speak().onEnd();
    assert.equal(h.session.phase, "connecting", "the next turn is opening, not idle");
    assert.equal(h.recs.length, 1, "no recorder before the route settles");
    mock.timers.tick(219);
    assert.equal(h.recs.length, 1);
    mock.timers.tick(1);
    assert.equal(h.recs.length, 2, "a fresh recorder starts without a tap");
    h.last().onReady?.();
    assert.equal(h.session.phase, "listening");
  });

  it("iPhone single turn: the tap after a reply opens a fresh recorder and the answer is submitted", async () => {
    const h = recorderIOS({ continuous: false });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "I need to file the docs", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speak().onEnd();
    assert.equal(h.session.phase, "idle");
    h.session.tap();
    assert.equal(h.recs.length, 2, "turn 2 gets its own recorder");
    h.last().onReady?.();
    h.last().onResult([{ text: "Yes", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    assert.deepEqual(h.processed, ["I need to file the docs", "Yes"]);
  });

  it("iPhone tap-to-send with speech captured but no transcript shows a recoverable message, never a silent reset", async () => {
    const h = recorderIOS({ continuous: false });
    h.session.start();
    h.last().onReady?.();
    h.last().onActivity?.(true);
    h.session.tap();
    await h.flush();
    assert.equal(h.session.phase, "error");
    assert.match(h.replies.at(-1) ?? "", /didn.t catch/i);
  });

  it("iPhone browser fallback: tap-to-send after 1.6 s with zero transcript is a recoverable error, not a silent reset", async () => {
    const h = browserIOS({ continuous: false });
    h.session.start();
    h.last().onReady?.();
    mock.timers.tick(1600);
    h.session.tap();
    assert.equal(h.session.phase, "error");
    assert.match(h.replies.at(-1) ?? "", /didn.t catch/i);
  });

  it("iPhone browser fallback, continuous checked, tap with nothing said just stops", () => {
    const h = browserIOS({ continuous: true });
    h.session.start();
    h.last().onReady?.();
    mock.timers.tick(1600);
    h.session.tap();
    assert.equal(h.session.phase, "idle");
    assert.deepEqual(h.replies, []);
  });

  it("iPhone browser fallback: turn 2 waits for the audio route to settle before the recognizer starts", async () => {
    const h = browserIOS({ continuous: false, settleMs: 220 });
    h.session.start();
    h.last().onReady?.();
    h.last().onResult([{ text: "I need to file the docs", final: true }]);
    mock.timers.tick(2000);
    await h.flush();
    h.speak().onEnd();
    assert.equal(h.session.phase, "idle");
    h.session.tap();
    assert.equal(h.recs.length, 1, "no recognizer while the route settles");
    mock.timers.tick(219);
    assert.equal(h.recs.length, 1);
    mock.timers.tick(1);
    assert.equal(h.recs.length, 2);
  });

  it("iPhone browser fallback never runs continuous, even when continuous is checked", async () => {
    const { createBrowserRecognizer } = await import("./voice-browser.ts");
    const { SR, made } = fakeWebKitSpeech(true, () => 0);
    const rec = createBrowserRecognizer(
      SR as never,
      { continuous: true, ios: true },
      { onResult() {}, onEnd() {}, onError() {}, continuous: () => true },
    );
    rec?.start();
    assert.equal(made[0]!.continuous, false);
  });

  it("a live microphone track blocks WebKit dictation until the adapter releases it first", async () => {
    const { createBrowserRecognizer } = await import("./voice-browser.ts");
    let tracks = 1;
    const { SR } = fakeWebKitSpeech(true, () => tracks);
    const heard: string[] = [];
    const ev = {
      onResult: (r: { text: string }[]) => heard.push(...r.map((x) => x.text)),
      onEnd() {},
      onError() {},
    };
    createBrowserRecognizer(SR as never, { continuous: false, ios: true }, ev)?.start();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(heard, [], "contention: zero results");
    createBrowserRecognizer(
      SR as never,
      { continuous: false, ios: true, beforeStart: () => { tracks = 0; } },
      ev,
    )?.start();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(heard, ["hello there"]);
  });

  it("every browser turn gets a fresh WebKit instance; a reused one hears nothing on turn 2", async () => {
    const { createBrowserRecognizer } = await import("./voice-browser.ts");
    const { SR, made } = fakeWebKitSpeech(true, () => 0);
    const ev = { onResult() {}, onEnd() {}, onError() {} };
    createBrowserRecognizer(SR as never, { continuous: false, ios: true }, ev)?.start();
    createBrowserRecognizer(SR as never, { continuous: false, ios: true }, ev)?.start();
    assert.equal(made.length, 2, "one instance per turn");
    assert.deepEqual(made.map((m) => m.starts), [1, 1]);
  });
});
