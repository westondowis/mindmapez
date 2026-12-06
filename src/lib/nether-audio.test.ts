import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AMBIENT_SFX_KEY,
  THUNDER,
  brownNoise,
  UI_SFX,
  UI_SFX_LEVEL,
  createNetherAudio,
  createUiSfx,
  isMediaPlaying,
  planThunder,
  readAmbientSfx,
  thunderPeak,
  thunderSuppressed,
  writeAmbientSfx,
  type AudioContextLike,
} from "./nether-audio.ts";

type Call = [string, ...unknown[]];

class MockParam {
  value = 0;
  calls: Call[] = [];
  setValueAtTime(v: number, t: number) {
    this.calls.push(["set", v, t]);
  }
  linearRampToValueAtTime(v: number, t: number) {
    this.calls.push(["linear", v, t]);
  }
  exponentialRampToValueAtTime(v: number, t: number) {
    this.calls.push(["exp", v, t]);
  }
}

class MockNode {
  kind: string;
  outputs: unknown[] = [];
  disconnected = 0;
  constructor(kind: string) {
    this.kind = kind;
  }
  connect(dest: unknown) {
    this.outputs.push(dest);
    return dest;
  }
  disconnect() {
    this.disconnected += 1;
  }
}

class MockSource extends MockNode {
  started: number[] = [];
  stopped: (number | undefined)[] = [];
  onended: (() => void) | null = null;
  start(t?: number) {
    this.started.push(t ?? 0);
  }
  stop(t?: number) {
    this.stopped.push(t);
  }
}

class MockCtx implements AudioContextLike {
  state: string = "suspended";
  currentTime = 10;
  sampleRate = 8000;
  destination = new MockNode("destination");
  nodes: MockNode[] = [];
  buffers = 0;
  resumes = 0;
  suspends = 0;
  async resume() {
    this.resumes += 1;
    this.state = "running";
  }
  async suspend() {
    this.suspends += 1;
    this.state = "suspended";
  }
  createBuffer(_ch: number, length: number) {
    this.buffers += 1;
    const data = new Float32Array(length);
    return { getChannelData: () => data };
  }
  private add<T extends MockNode>(n: T): T {
    this.nodes.push(n);
    return n;
  }
  createBufferSource() {
    return this.add(Object.assign(new MockSource("noise"), { buffer: null as unknown, playbackRate: new MockParam() }));
  }
  createBiquadFilter() {
    return this.add(Object.assign(new MockNode("filter"), { type: "", frequency: new MockParam(), Q: new MockParam() }));
  }
  createOscillator() {
    return this.add(Object.assign(new MockSource("osc"), { type: "", frequency: new MockParam() }));
  }
  createGain() {
    return this.add(Object.assign(new MockNode("gain"), { gain: new MockParam() }));
  }
}

class MockTarget {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(type: string, fn: () => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: string) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  count() {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }
}

function makeDoc(opts: { hidden?: boolean; media?: { paused: boolean; ended: boolean }[] } = {}) {
  return {
    visibilityState: opts.hidden ? "hidden" : "visible",
    querySelectorAll: (sel: string) => {
      assert.equal(sel, "audio, video");
      return opts.media ?? [];
    },
  };
}

const fixed = (v: number) => () => v;
const tick = () => new Promise((r) => setTimeout(r, 0));

function setup(doc = makeDoc()) {
  const ctx = new MockCtx();
  const target = new MockTarget();
  let created = 0;
  const audio = createNetherAudio({
    createContext: () => {
      created += 1;
      return ctx;
    },
    target,
    doc,
    random: fixed(0.5),
  });
  return { ctx, target, audio, created: () => created };
}

async function unlocked(doc = makeDoc()) {
  const s = setup(doc);
  s.audio.arm();
  s.target.fire("pointerdown");
  await tick();
  return s;
}

describe("nether audio: autoplay gate", () => {
  test("no context exists and nothing plays before the first gesture", () => {
    const { audio, created } = setup();
    audio.arm();
    assert.equal(audio.play(1), false);
    assert.equal(created(), 0, "never created outside a gesture (avoids the autoplay warning)");
    assert.equal(audio.state, "none");
  });

  test("the first pointerdown creates and resumes one shared context and removes both listeners", async () => {
    const { audio, target, ctx, created } = setup();
    audio.arm();
    audio.arm();
    assert.equal(target.count(), 2, "pointerdown + keydown, attached once");
    target.fire("keydown");
    await tick();
    assert.equal(created(), 1);
    assert.equal(ctx.resumes, 1);
    assert.equal(audio.state, "running");
    assert.equal(target.count(), 0, "one-time listeners are gone");
    target.fire("pointerdown");
    assert.equal(created(), 1);
  });

  test("a context still suspended skips silently and re-arms for the next gesture", async () => {
    const s = await unlocked();
    s.ctx.state = "suspended";
    assert.equal(s.audio.play(0.5), false);
    assert.equal(s.ctx.nodes.length, 0);
    assert.equal(s.target.count(), 2);
  });

  test("missing Web Audio (or a throwing constructor) never throws", () => {
    const target = new MockTarget();
    const a = createNetherAudio({ createContext: () => null, target, doc: null });
    a.arm();
    target.fire("pointerdown");
    assert.equal(a.play(1), false);
    const b = createNetherAudio({
      createContext: () => {
        throw new Error("blocked");
      },
      target,
      doc: null,
    });
    b.arm();
    assert.doesNotThrow(() => target.fire("pointerdown"));
    assert.equal(b.play(1), false);
    const ssr = createNetherAudio({ createContext: () => null, target: null, doc: null });
    assert.doesNotThrow(() => ssr.arm());
  });
});

describe("nether audio: sound design", () => {
  test("peak gain scales 0.045 to 0.075 with intensity, clamped, default for bad input", () => {
    assert.equal(thunderPeak(0), 0.045);
    assert.equal(thunderPeak(1), 0.075);
    assert.ok(Math.abs(thunderPeak(0.5) - 0.06) < 1e-12);
    assert.equal(thunderPeak(5), 0.075);
    assert.equal(thunderPeak(-2), 0.045);
    assert.equal(thunderPeak(Number.NaN), thunderPeak(THUNDER.defaultIntensity));
    assert.equal(thunderPeak(undefined), thunderPeak(THUNDER.defaultIntensity));
  });

  test("plan: 120-350ms delay, 180ms attack, 2.2s decay, 95-145Hz cutoff", () => {
    const lo = planThunder(0, 1, fixed(0));
    const hi = planThunder(0, 1, fixed(0.999999));
    assert.ok(Math.abs(lo.delay - 0.12) < 1e-9 && Math.abs(hi.delay - 0.35) < 1e-5);
    assert.ok(Math.abs(lo.cutoff - 95) < 1e-9 && Math.abs(hi.cutoff - 145) < 1e-3);
    const p = planThunder(10, 0.5, fixed(0.5));
    assert.ok(Math.abs(p.start - (10 + p.delay)) < 1e-9);
    assert.ok(Math.abs(p.crest - p.start - 0.18) < 1e-9);
    assert.ok(Math.abs(p.end - p.crest - 2.2) < 1e-9);
  });

  test("brown noise is normalised, bounded and smooth (no harsh sample-to-sample jumps)", () => {
    let seed = 7;
    const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const n = brownNoise(8000 * 2.6, rng);
    assert.equal(n.length, 20800);
    let peak = 0;
    let maxStep = 0;
    for (let i = 0; i < n.length; i++) {
      peak = Math.max(peak, Math.abs(n[i]!));
      if (i) maxStep = Math.max(maxStep, Math.abs(n[i]! - n[i - 1]!));
    }
    assert.ok(Math.abs(peak - 0.95) < 1e-6);
    assert.ok(maxStep < 0.2, `step ${maxStep}`);
    assert.equal(brownNoise(0).length, 0);
  });

  test("builds noise -> 2 cascaded lowpass -> mix, sine sub at 20%, rolling LFO, enveloped master", async () => {
    const s = await unlocked();
    assert.equal(s.audio.play(1), true);
    const kinds = s.ctx.nodes.map((n) => n.kind);
    assert.deepEqual(kinds.filter((k) => k === "filter").length, 2);
    assert.equal(s.ctx.buffers, 1);
    const [noise, lp1, lp2] = s.ctx.nodes as unknown as [MockSource & { buffer: unknown }, MockNode & { type: string; frequency: MockParam; Q: MockParam }, MockNode & { type: string; frequency: MockParam; Q: MockParam }];
    assert.ok(noise.buffer, "noise has the shared buffer");
    assert.equal(noise.outputs[0], lp1);
    assert.equal(lp1.outputs[0], lp2);
    for (const lp of [lp1, lp2]) {
      assert.equal(lp.type, "lowpass");
      assert.equal(lp.frequency.calls[0]![1], 120, "cutoff 95-145 (random 0.5)");
      assert.equal(lp.Q.calls[0]![1], 0.9);
    }
    const oscs = s.ctx.nodes.filter((n) => n.kind === "osc") as unknown as (MockSource & { type: string; frequency: MockParam })[];
    const sub = oscs[0]!;
    assert.equal(sub.type, "sine");
    assert.equal(sub.frequency.calls[0]![1], 58);
    assert.deepEqual(sub.frequency.calls[1]!.slice(0, 2), ["exp", 34]);
    const gains = s.ctx.nodes.filter((n) => n.kind === "gain") as unknown as (MockNode & { gain: MockParam })[];
    const subGain = gains.find((g) => sub.outputs.includes(g))!;
    assert.equal(subGain.gain.calls[0]![1], 0.2);
    const master = gains.find((g) => g.outputs.includes(s.ctx.destination))!;
    const env = master.gain.calls;
    const plan = planThunder(10, 1, fixed(0.5));
    assert.deepEqual(env[2], ["linear", 0.075, plan.crest]);
    assert.deepEqual(env[3], ["exp", THUNDER.floor, plan.end]);
    assert.ok(Math.abs((env[1]![2] as number) - 10 - 0.235) < 1e-9, "starts after the speed-of-light delay");
    // The LFO modulates the roll gain's AudioParam.
    const lfoGain = gains.find((g) => g.outputs.some((o) => o instanceof MockParam))!;
    assert.equal(lfoGain.gain.calls[0]![1], THUNDER.rollDepth);
    for (const src of [noise, ...oscs]) {
      assert.ok(Math.abs(src.started[0]! - plan.start) < 1e-9);
      assert.ok(Math.abs((src.stopped[0] as number) - (plan.end + 0.05)) < 1e-9);
    }
  });

  test("onended disconnects every node and frees the voice", async () => {
    const s = await unlocked();
    s.audio.play(0.4);
    assert.equal(s.audio.voices, 1);
    const noise = s.ctx.nodes[0] as MockSource;
    noise.onended?.();
    noise.onended?.();
    assert.equal(s.audio.voices, 0);
    for (const n of s.ctx.nodes) assert.equal(n.disconnected, 1, `${n.kind} disconnected once`);
    for (const n of s.ctx.nodes) if (n instanceof MockSource) assert.equal(n.onended, null);
  });

  test("overlap is capped and the noise buffer is generated once per context", async () => {
    const s = await unlocked();
    assert.equal(s.audio.play(1), true);
    assert.equal(s.audio.play(1), true);
    assert.equal(s.audio.play(1), false, `max ${THUNDER.maxVoices} voices`);
    assert.equal(s.ctx.buffers, 1);
  });
});

describe("nether audio: suppression", () => {
  test("rules: muted, voice, hidden or media each suppress", () => {
    const quiet = { muted: false, voiceActive: false, hidden: false, mediaPlaying: false };
    assert.equal(thunderSuppressed(quiet), false);
    for (const k of Object.keys(quiet) as (keyof typeof quiet)[]) assert.equal(thunderSuppressed({ ...quiet, [k]: true }), true, k);
  });

  test("media counts only when an element is playing (not paused, not ended)", () => {
    assert.equal(isMediaPlaying(null), false);
    assert.equal(isMediaPlaying(makeDoc({ media: [{ paused: true, ended: false }, { paused: false, ended: true }] })), false);
    assert.equal(isMediaPlaying(makeDoc({ media: [{ paused: true, ended: false }, { paused: false, ended: false }] })), true);
  });

  test("play skips while voice is active, muted, hidden or media plays", async () => {
    const s = await unlocked();
    s.audio.setGate({ voiceActive: true });
    assert.equal(s.audio.play(1), false);
    s.audio.setGate({ voiceActive: false, muted: true });
    assert.equal(s.audio.play(1), false);
    s.audio.setGate({ muted: false });
    assert.equal(s.audio.play(1), true);
    assert.equal((await unlocked(makeDoc({ hidden: true }))).audio.play(1), false);
    assert.equal((await unlocked(makeDoc({ media: [{ paused: false, ended: false }] }))).audio.play(1), false);
  });

  test("hold suspends the context and release resumes it", async () => {
    const s = await unlocked();
    s.audio.hold(true);
    await tick();
    assert.equal(s.ctx.suspends, 1);
    assert.equal(s.audio.play(1), false);
    s.audio.hold(false);
    await tick();
    assert.equal(s.ctx.state, "running");
    assert.equal(s.audio.play(1), true);
  });
});

describe("nether audio: mute persistence", () => {
  const store = () => {
    const m = new Map<string, string>();
    return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
  };

  test("defaults to on and round-trips under mm-ambient-sfx", () => {
    const s = store();
    assert.equal(readAmbientSfx(s), true);
    writeAmbientSfx(false, s);
    assert.equal(s.m.get(AMBIENT_SFX_KEY), "off");
    assert.equal(readAmbientSfx(s), false);
    writeAmbientSfx(true, s);
    assert.equal(s.m.get("mm-ambient-sfx"), "on");
    assert.equal(readAmbientSfx(s), true);
  });

  test("SSR and throwing storage are safe (reads as on, writes are dropped)", () => {
    assert.equal(readAmbientSfx(null), true);
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    assert.equal(readAmbientSfx(broken), true);
    assert.doesNotThrow(() => writeAmbientSfx(false, broken));
    assert.doesNotThrow(() => writeAmbientSfx(false, null));
    // In node there is no window, so the default storage resolves to null.
    assert.equal(readAmbientSfx(), true);
  });
});

describe("UI sound effects", () => {
  function setup(opts: { muted?: boolean; talking?: boolean; locked?: boolean } = {}) {
    const sources: MockSource[] = [];
    const gains: MockNode[] = [];
    const gainValues: number[] = [];
    let t = 1000;
    let resumed = 0;
    const ctx = {
      state: "suspended",
      currentTime: 5,
      sampleRate: 48000,
      destination: { kind: "dest" },
      resume: async () => {
        resumed += 1;
      },
      suspend: async () => {},
      createBuffer: () => ({ getChannelData: () => new Float32Array(1) }),
      createBufferSource: () => {
        const s = Object.assign(new MockSource("src"), { buffer: null, playbackRate: new MockParam() });
        sources.push(s);
        return s;
      },
      createBiquadFilter: () => new MockNode("f"),
      createOscillator: () => new MockNode("o"),
      createGain: () => {
        const g = Object.assign(new MockNode("gain"), { gain: new MockParam() });
        g.gain.setValueAtTime = (v: number) => void gainValues.push(v);
        gains.push(g);
        return g;
      },
      decodeAudioData: async (b: ArrayBuffer) => ({ bytes: b.byteLength }),
    };
    const fetched: string[] = [];
    const flags = { muted: !!opts.muted, talking: !!opts.talking };
    const sfx = createUiSfx({
      getContext: () => (opts.locked ? null : (ctx as unknown as AudioContextLike)),
      fetchBytes: async (url) => {
        fetched.push(url);
        return new ArrayBuffer(8);
      },
      isMuted: () => flags.muted,
      isTalking: () => flags.talking,
      now: () => t,
    });
    return { sfx, sources, gainValues, fetched, flags, advance: (ms: number) => (t += ms), resumed: () => resumed };
  }

  test("preload decodes the three assets once from their encoded URLs", async () => {
    const h = setup();
    await h.sfx.preload();
    await h.sfx.preload();
    assert.equal(h.sfx.decoded, 3);
    assert.deepEqual(h.fetched.sort(), [UI_SFX.hover.url, UI_SFX.saved.url, UI_SFX.warp.url].sort());
  });

  test("plays decoded buffers at the configured gains and resumes a suspended context", async () => {
    const h = setup();
    await h.sfx.preload();
    assert.equal(h.sfx.play("warp"), true);
    assert.equal(h.sfx.play("saved"), true);
    assert.deepEqual(h.gainValues, [UI_SFX_LEVEL, UI_SFX_LEVEL]);
    assert.equal(h.sources.length, 2);
    assert.equal(h.resumed(), 2);
  });

  test("hover has a 120 ms cooldown; other cues do not", async () => {
    const h = setup();
    await h.sfx.preload();
    assert.equal(h.sfx.play("hover"), true);
    h.advance(60);
    assert.equal(h.sfx.play("hover"), false);
    h.advance(70);
    assert.equal(h.sfx.play("hover"), true);
    assert.equal(h.sfx.play("warp"), true);
    assert.equal(h.sfx.play("warp"), true);
    assert.deepEqual(h.gainValues.slice(0, 2), [UI_SFX_LEVEL, UI_SFX_LEVEL]);
    assert.equal(new Set(Object.values(UI_SFX).map((c) => (typeof c === "number" ? 1 : c.gain))).size, 1, "no per-cue gain offsets");
  });

  test("skips when locked, muted, still decoding, or while the assistant is talking", async () => {
    assert.equal(setup({ locked: true }).sfx.play("warp"), false);
    const h = setup();
    assert.equal(h.sfx.play("warp"), false); // not decoded yet; starts loading
    await h.sfx.preload();
    h.flags.muted = true;
    assert.equal(h.sfx.play("warp"), false);
    h.flags.muted = false;
    h.flags.talking = true;
    assert.equal(h.sfx.play("saved"), false);
    h.flags.talking = false;
    assert.equal(h.sfx.play("saved"), true);
  });

  test("a failed fetch leaves the cue silent and retryable", async () => {
    let fail = true;
    const ctx = { state: "running", currentTime: 0, decodeAudioData: async () => ({}) };
    const sfx = createUiSfx({
      getContext: () => ctx as unknown as AudioContextLike,
      fetchBytes: async () => {
        if (fail) throw new Error("404");
        return new ArrayBuffer(1);
      },
      isMuted: () => false,
      isTalking: () => false,
      now: () => 0,
    });
    await sfx.preload();
    assert.equal(sfx.decoded, 0);
    fail = false;
    await sfx.preload();
    assert.equal(sfx.decoded, 3);
  });
});
