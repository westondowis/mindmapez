import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adaptivePause } from "./voice.ts";
import { VoiceSession, type Phase, type RealtimeEvents } from "./voice-session.ts";
import { realtimeProtocol } from "./voice-realtime.ts";
import { VoiceMic } from "./voice-mic.ts";
import { negotiate, realtimeConfig } from "./server/voice-provider.ts";
import { executeVoiceTool, pinBranch, voiceContext } from "./server/voice-data.ts";
import { openTestDb, addBranch, addMemory } from "./connectors/test-harness.ts";

function rig(continuous = true) {
  const log: string[] = [];
  const phases: Phase[] = [];
  let events!: RealtimeEvents;
  let protocol!: ReturnType<typeof realtimeProtocol>;
  const session = new VoiceSession(
    {
      connect(ev) {
        events = ev;
        protocol = realtimeProtocol(
          {
            send: (data) => log.push((data as { type: string }).type),
            input: (on) => log.push(on ? "unmute" : "mute"),
            flush: () => log.push("flush"),
            play: () => log.push("play"),
            tool: async (name) => {
              log.push(name);
              return { ok: true };
            },
          },
          ev,
        );
        return protocol;
      },
      release: () => log.push("release"),
      createRecognizer() {
        return { start: () => log.push("fallback"), stop() {}, abort() {} };
      },
      speak() {},
      cancelSpeech() {},
      process: async () => "",
    },
    {
      isContinuous: () => continuous,
      silenceMs: 1000,
      iosSingle: false,
      onPhase: (phase) => phases.push(phase),
      onReply: (text) => log.push(text),
      onLine: (text) => log.push(text),
    },
  );
  session.start();
  const receive = protocol.receive;
  function begin() {
    events.ready();
    receive({ type: "input_audio_buffer.speech_started" });
    receive({ type: "input_audio_buffer.speech_stopped" });
    receive({ type: "response.created", response: { id: "a", status: "in_progress" } });
  }
  return { log, phases, session, receive, events, begin };
}

describe("realtime session", () => {
  it("waits two seconds, cancels on continuation and never replies after stop", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = rig();
    h.events.ready();
    const speak = () => h.receive({ type: "input_audio_buffer.speech_started" });
    const pause = () => h.receive({ type: "input_audio_buffer.speech_stopped" });
    speak();
    pause();
    t.mock.timers.tick(1900);
    speak();
    t.mock.timers.tick(800);
    assert.deepEqual(h.log, []);
    pause();
    t.mock.timers.tick(1999);
    assert.equal(h.session.phase, "listening");
    t.mock.timers.tick(1);
    assert.deepEqual(h.log, ["response.create"]);
    assert.equal(h.session.phase, "thinking");
    speak();
    pause();
    h.session.stop();
    t.mock.timers.tick(2500);
    assert.equal(h.log.filter((value) => value === "response.create").length, 1);
  });

  it("cuts playback before cancel + clear and ignores late callbacks", () => {
    const h = rig();
    h.begin();
    h.receive({ type: "output_audio_buffer.started", response_id: "a" });
    h.receive({ type: "input_audio_buffer.speech_started" });
    assert.deepEqual(h.log.slice(-4), [
      "flush",
      "response.cancel",
      "output_audio_buffer.clear",
      "unmute",
    ]);
    assert.deepEqual(h.phases, [
      "connecting",
      "listening",
      "thinking",
      "speaking",
      "interrupted",
      "listening",
    ]);
    h.receive({ type: "response.output_audio_transcript.delta", delta: "stale", response_id: "a" });
    h.receive({ type: "output_audio_buffer.started", response_id: "a" });
    assert.ok(!h.log.includes("stale"));
    assert.equal(h.session.phase, "listening");
    h.session.stop();
    h.events.fail();
    assert.equal(h.session.phase, "idle");
    assert.ok(!h.log.includes("fallback"));
  });

  it("waits for audible completion and releases a single-turn mic", () => {
    const h = rig(false);
    h.begin();
    assert.ok(h.log.includes("mute"));
    h.receive({ type: "output_audio_buffer.started", response_id: "a" });
    h.receive({ type: "response.done", response: { id: "a", status: "completed", output: [] } });
    assert.equal(h.session.phase, "speaking");
    h.receive({ type: "output_audio_buffer.stopped", response_id: "a" });
    assert.equal(h.session.phase, "idle");
    assert.ok(h.log.includes("release"));
  });

  it("interrupts on background, resumes by tap and ignores the old channel", () => {
    const h = rig();
    h.begin();
    h.session.suspend();
    assert.equal(h.session.phase, "interrupted");
    h.session.tap();
    h.events.speaking();
    assert.equal(h.session.phase, "connecting");
    h.session.stop();
  });

  it("downgrades once on signaling failure but never retries denied permission", () => {
    for (const denied of [true, false]) {
      const h = rig();
      h.events.fail(denied);
      h.events.fail(denied);
      assert.equal(h.log.filter((s) => s === "fallback").length, denied ? 0 : 1);
      assert.equal(h.session.phase, denied ? "error" : "listening");
      h.session.stop();
    }
  });

  it("deduplicates function calls and suppresses stale follow-ups", async () => {
    for (const cancel of [false, true]) {
      const h = rig();
      h.begin();
      const item = { type: "function_call", name: "search_brain", call_id: "1", arguments: "{}" };
      h.receive({
        type: "response.done",
        response: { id: "a", status: "completed", output: [item, item] },
      });
      if (cancel) h.session.bargeIn();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(h.log.filter((s) => s === "search_brain").length, 1);
      assert.equal(h.log.includes("response.create"), !cancel);
      if (!cancel)
        assert.deepEqual(h.log.slice(-2), ["conversation.item.create", "response.create"]);
      h.session.stop();
    }
  });

  it("stopping during connection never commits an empty turn", () => {
    const h = rig(false);
    h.session.tap();
    assert.equal(h.session.phase, "idle");
    assert.ok(!h.log.includes("response.create"));
  });

  it("does not let an old input transcript replace the current turn", () => {
    const h = rig();
    h.events.ready();
    h.receive({ type: "input_audio_buffer.committed", item_id: "first" });
    h.receive({ type: "input_audio_buffer.speech_started", item_id: "next" });
    h.receive({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "first",
      transcript: "obsolete",
    });
    h.receive({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "next",
      transcript: "current",
    });
    assert.deepEqual(h.log, ["current"]);
    h.session.stop();
  });

  it("explicit push-to-talk commits without a VAD event and mutes outgoing audio", () => {
    const h = rig(false);
    h.events.ready();
    h.session.tap();
    assert.equal(h.session.phase, "thinking");
    assert.deepEqual(h.log.slice(-3), ["mute", "input_audio_buffer.commit", "response.create"]);
    h.session.stop();
  });

  it("allows longer pauses for hesitations and unfinished clauses", () => {
    assert.ok(
      adaptivePause("I think we should, um", false, true) > adaptivePause("Hello!", false, true),
    );
    assert.ok(adaptivePause("and", false, false) > adaptivePause("Ready?", false, false));
  });

  it("disposes a late microphone grant and closes the gesture-unlocked context", async () => {
    const log: string[] = [];
    let grant!: (stream: unknown) => void;
    const original = Object.getOwnPropertyDescriptor(globalThis, "window");
    const media = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    class FakeContext {
      resume() {
        log.push("resume");
        return Promise.resolve();
      }
      close() {
        log.push("close");
        return Promise.resolve();
      }
      createBuffer() {
        return {};
      }
      createBufferSource() {
        return {
          connect() {},
          start() {
            log.push("unlock");
          },
        };
      }
    }
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { AudioContext: FakeContext },
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: () =>
          new Promise((resolve) => {
            grant = resolve;
          }),
      },
    });
    try {
      const mic = new VoiceMic(() => {});
      const opening = mic.open();
      assert.equal(mic.open(), opening);
      mic.release();
      grant({
        getTracks: () => [
          {
            stop() {
              log.push("stop");
            },
          },
        ],
      });
      await assert.rejects(opening, { name: "AbortError" });
      assert.deepEqual(log, ["resume", "unlock", "close", "stop"]);
    } finally {
      if (original) Object.defineProperty(globalThis, "window", original);
      else Reflect.deleteProperty(globalThis, "window");
      if (media) Object.defineProperty(navigator, "mediaDevices", media);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });
});

it("uses authenticated, policy-filtered context, tools and review-only writes", async () => {
  const db = await openTestDb();
  try {
    await db.migrate();
    const sql = db.sql;
    const good = await addBranch(sql, "alice", "Golf", { sectorId: "frontal" });
    const denied = await addBranch(sql, "alice", "Secret");
    const child = await addBranch(sql, "alice", "Secret child", { parentId: denied });
    await addBranch(sql, "bob", "Secret other");
    await addMemory(sql, "alice", "Golf lesson", [good]);
    await addMemory(sql, "alice", "Secret shared", [good, child]);
    const hidden = await addMemory(sql, "alice", "Secret memory", [good]);
    await sql`update concepts set access_policy = 'deny' where id = ${denied}`;
    await sql`update memories set access_policy = 'unknown' where id = ${hidden}`;
    await pinBranch(sql, "alice", good, true);
    assert.deepEqual(await pinBranch(sql, "alice", child, true), []);
    const context = await voiceContext(sql, "alice", "frontal", good);
    assert.equal(context.active?.id, good);
    assert.equal(context.pinned[0].id, good);
    assert.equal(context.recent[0].title, "Golf lesson");
    assert.ok(!JSON.stringify(context).includes("Secret"));
    const run = (name: string, args: object) => executeVoiceTool(sql, "alice", { name, ...args });
    assert.deepEqual(await run("search_brain", { query: "Secret" }), {
      branches: [],
      memories: [],
    });
    assert.equal((await run("navigate_branch", { branch: good })).navigate?.id, good);
    assert.ok((await run("navigate_branch", { branch: child })).error);
    await assert.rejects(run("ingest_thought", { text: "test", userId: "bob" }));
    await run("ingest_thought", { text: "note" });
    assert.deepEqual(await sql`select user_id, raw from pending_reviews`, [
      { user_id: "alice", raw: "note" },
    ]);
    const config = realtimeConfig("female", context, "gpt-realtime");
    assert.equal(config.audio.output.voice, "marin");
    assert.equal(
      realtimeConfig("male", context, "gpt-realtime", false).audio.input.turn_detection,
      null,
    );
    assert.equal(config.audio.input.turn_detection?.type, "semantic_vad");
    assert.equal(config.audio.input.turn_detection?.create_response, false);
    assert.equal(await negotiate("v=0", config, ""), null);
    const request: typeof fetch = async (_, init) => {
      assert.ok(init?.body instanceof FormData);
      assert.ok(!String(init.body.get("session")).includes("Secret"));
      return new Response("v=0 answer");
    };
    assert.equal(await negotiate("v=0 offer", config, "fake", request), "v=0 answer");
    assert.equal(
      await negotiate(
        "v=0 offer",
        config,
        "fake",
        async () => new Response("detail", { status: 403 }),
      ),
      null,
    );
  } finally {
    await db.pg.close();
  }
});
