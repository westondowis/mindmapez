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
