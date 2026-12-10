/**
 * Procedural distant thunder for the brain overview's nether lightning. Zero assets:
 * low-passed brown noise plus a faint sub-bass sine sweep, under a delayed, rolling
 * envelope with slight amplitude modulation, so each strike is a dull rumble far away
 * rather than a clap.
 *
 * Autoplay: no AudioContext exists until the first pointerdown/keydown on the page
 * (creating one earlier makes browsers log an autoplay warning). Until it is running,
 * every call silently does nothing. Playback is also skipped while voice mode is open,
 * while any audio/video element plays, while the tab is hidden, or when the user muted
 * ambient sound ("mm-ambient-sfx" in localStorage).
 */

export const AMBIENT_SFX_KEY = "mm-ambient-sfx";

export const THUNDER = {
  /** Length of the shared brown-noise buffer, seconds. */
  noiseSeconds: 2.6,
  minDelay: 0.12,
  maxDelay: 0.35,
  attack: 0.18,
  decay: 2.2,
  minPeak: 0.045,
  maxPeak: 0.075,
  minCutoff: 95,
  maxCutoff: 145,
  q: 0.9,
  subStartHz: 58,
  subEndHz: 34,
  /** Sub-bass share of the mix (the noise gets the rest). */
  subMix: 0.2,
  minRollHz: 1.1,
  maxRollHz: 2.3,
  /** Depth of the rolling amplitude modulation around the base gain. */
  rollDepth: 0.22,
  /** Strength used when a strike reports none. */
  defaultIntensity: 0.7,
  /** At most this many rumbles overlap (a burst of 3 strikes stays a soft roll). */
  maxVoices: 2,
  /** Near-silence the exponential ramps start from and end at (they cannot touch 0). */
  floor: 0.0001,
} as const;

export type Rng = () => number;

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void };

function safeStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

/** Ambient SFX on/off. Defaults to on; unreadable storage (SSR, privacy mode) also reads as on. */
export function readAmbientSfx(storage: StorageLike | null = safeStorage()): boolean {
  if (!storage) return true;
  try {
    const v = storage.getItem(AMBIENT_SFX_KEY);
    return !(v === "off" || v === "0" || v === "false");
  } catch {
    return true;
  }
}

/** Persist the toggle; a storage that refuses writes keeps the in-memory choice only. */
export function writeAmbientSfx(on: boolean, storage: StorageLike | null = safeStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(AMBIENT_SFX_KEY, on ? "on" : "off");
  } catch {
    // Quota or privacy mode: the toggle still applies for this visit.
  }
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** Peak master gain for a strike: 0.045 at intensity 0, 0.075 at 1 (clamped; bad input uses the default). */
export function thunderPeak(intensity?: number): number {
  const i = typeof intensity === "number" && Number.isFinite(intensity) ? clamp01(intensity) : THUNDER.defaultIntensity;
  return THUNDER.minPeak + (THUNDER.maxPeak - THUNDER.minPeak) * i;
}

export type ThunderGate = { muted: boolean; voiceActive: boolean; hidden: boolean; mediaPlaying: boolean };

export function thunderSuppressed(g: ThunderGate): boolean {
  return g.muted || g.voiceActive || g.hidden || g.mediaPlaying;
}

type MediaLike = { paused: boolean; ended: boolean };
type DocLike = { visibilityState?: string; querySelectorAll(selector: string): ArrayLike<unknown> };

/** True while any <audio>/<video> on the page is actually playing. */
export function isMediaPlaying(doc: DocLike | null): boolean {
  if (!doc) return false;
  const list = doc.querySelectorAll("audio, video");
  for (let i = 0; i < list.length; i++) {
    const el = list[i] as MediaLike;
    if (!el.paused && !el.ended) return true;
  }
  return false;
}

/** Integrated (brown) white noise, normalised to a 0.95 peak so the gain stage alone sets loudness. */
export function brownNoise(length: number, random: Rng = Math.random): Float32Array {
  const out = new Float32Array(Math.max(0, Math.floor(length)));
  let last = 0;
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const white = random() * 2 - 1;
    last = (last + 0.02 * white) / 1.02;
    out[i] = last;
    peak = Math.max(peak, Math.abs(last));
  }
  if (peak > 0) {
    const k = 0.95 / peak;
    for (let i = 0; i < out.length; i++) out[i] = out[i]! * k;
  }
  return out;
}

export type ThunderPlan = {
  delay: number;
  cutoff: number;
  peak: number;
  rollHz: number;
  rate: number;
  /** Start of the attack, end of the attack, end of the decay (context seconds). */
  start: number;
  crest: number;
  end: number;
};

/** All the random choices for one rumble, starting from context time `now`. */
export function planThunder(now: number, intensity: number | undefined, random: Rng = Math.random): ThunderPlan {
  const between = (a: number, b: number) => a + (b - a) * random();
  const delay = between(THUNDER.minDelay, THUNDER.maxDelay);
  const start = now + delay;
  const crest = start + THUNDER.attack;
  return {
    delay,
    cutoff: between(THUNDER.minCutoff, THUNDER.maxCutoff),
    peak: thunderPeak(intensity),
    rollHz: between(THUNDER.minRollHz, THUNDER.maxRollHz),
    rate: between(0.9, 1.1),
    start,
    crest,
    end: crest + THUNDER.decay,
  };
}

/* Minimal Web Audio surface (the real AudioContext satisfies it; tests pass a mock). */
export interface ParamLike {
  value: number;
  setValueAtTime(value: number, time: number): unknown;
  linearRampToValueAtTime(value: number, time: number): unknown;
  exponentialRampToValueAtTime(value: number, time: number): unknown;
}
export interface NodeLike {
  connect(destination: never): unknown;
  disconnect(): void;
}
export interface GainLike extends NodeLike {
  gain: ParamLike;
}
export interface FilterLike extends NodeLike {
  type: string;
  frequency: ParamLike;
  Q: ParamLike;
}
export interface SourceLike extends NodeLike {
  start(when?: number): void;
  stop(when?: number): void;
  onended: (() => void) | null;
}
export interface BufferSourceLike extends SourceLike {
  buffer: unknown;
  playbackRate: ParamLike;
}
export interface OscillatorLike extends SourceLike {
  type: string;
  frequency: ParamLike;
}
export interface BufferLike {
  getChannelData(channel: number): Float32Array;
}
export interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly destination: unknown;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  createBuffer(channels: number, length: number, sampleRate: number): BufferLike;
  createBufferSource(): BufferSourceLike;
  createBiquadFilter(): FilterLike;
  createOscillator(): OscillatorLike;
  createGain(): GainLike;
}

type ListenerTarget = {
  addEventListener(type: string, fn: () => void, opts?: AddEventListenerOptions): void;
  removeEventListener(type: string, fn: () => void, opts?: EventListenerOptions): void;
};

export type NetherAudioEnv = {
  /** Make the context (only ever called from inside a user gesture). Null when Web Audio is missing. */
  createContext: () => AudioContextLike | null;
  /** Where the one-time unlock listeners go (window); null during SSR. */
  target: ListenerTarget | null;
  doc: DocLike | null;
  random?: Rng;
  /** Runs once the shared context exists (inside a user gesture): preload UI SFX, set the audio session. */
  onUnlock?: () => void;
};

export type NetherAudio = {
  /** Attach the one-time pointerdown/keydown unlock listeners (idempotent). */
  arm: () => void;
  /** Create/resume the shared context; call only from a user gesture. */
  unlock: () => void;
  /** Voice mode and the mute toggle feed this; hidden tab and playing media are read live. */
  setGate: (gate: Partial<Pick<ThunderGate, "muted" | "voiceActive">>) => void;
  /** Suspend the context (muted, voice mode, or the view closed) or let it run again. */
  hold: (on: boolean) => void;
  /** Schedule one rumble; false when skipped (locked, suppressed, or too many overlapping). */
  play: (intensity?: number) => boolean;
  readonly state: string;
  readonly voices: number;
  /** The shared context once a gesture created it; null before that. */
  readonly context: AudioContextLike | null;
};

const GESTURES = ["pointerdown", "keydown"] as const;

export function createNetherAudio(env: NetherAudioEnv): NetherAudio {
  const random = env.random ?? Math.random;
  let ctx: AudioContextLike | null = null;
  let noise: { ctx: AudioContextLike; buffer: BufferLike } | null = null;
  let armed = false;
  let held = false;
  let voices = 0;
  const gate = { muted: false, voiceActive: false };

  const quiet = (p: Promise<void> | undefined) => {
    // Resume/suspend can reject (no gesture yet, closed context); playback just stays skipped.
    p?.catch(() => {});
  };

  const disarm = () => {
    if (!armed || !env.target) return;
    for (const g of GESTURES) env.target.removeEventListener(g, onGesture, { capture: true });
    armed = false;
  };

  function unlock() {
    if (!ctx) {
      try {
        ctx = env.createContext();
      } catch {
        ctx = null;
      }
    }
    if (!ctx) return;
    disarm();
    if (!held && ctx.state === "suspended") quiet(ctx.resume());
    try {
      env.onUnlock?.();
    } catch {
      // A failing preload never breaks unlock.
    }
  }

  function onGesture() {
    unlock();
  }

  function arm() {
    if (armed || !env.target) return;
    if (ctx && ctx.state === "running") return;
    for (const g of GESTURES) env.target.addEventListener(g, onGesture, { capture: true, passive: true });
    armed = true;
  }

  function noiseBuffer(c: AudioContextLike): BufferLike {
    if (noise && noise.ctx === c) return noise.buffer;
    const length = Math.ceil(c.sampleRate * THUNDER.noiseSeconds);
    const buffer = c.createBuffer(1, length, c.sampleRate);
    buffer.getChannelData(0).set(brownNoise(length, random));
    noise = { ctx: c, buffer };
    return buffer;
  }

  function play(intensity?: number): boolean {
    const c = ctx;
    if (!c) return false;
    if (c.state !== "running") {
      // Re-suspended by the browser (e.g. iOS after a call): wait for the next gesture.
      if (!held && c.state === "suspended") arm();
      return false;
    }
    if (held) return false;
    const suppressed = thunderSuppressed({
      muted: gate.muted,
      voiceActive: gate.voiceActive,
      hidden: env.doc?.visibilityState === "hidden",
      mediaPlaying: isMediaPlaying(env.doc),
    });
    if (suppressed || voices >= THUNDER.maxVoices) return false;

    const plan = planThunder(c.currentTime, intensity, random);
    const F = THUNDER.floor;

    const src = c.createBufferSource();
    src.buffer = noiseBuffer(c);
    src.playbackRate.setValueAtTime(plan.rate, c.currentTime);
    const lp1 = c.createBiquadFilter();
    const lp2 = c.createBiquadFilter();
    for (const lp of [lp1, lp2]) {
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(plan.cutoff, c.currentTime);
      lp.Q.setValueAtTime(THUNDER.q, c.currentTime);
    }
    const noiseGain = c.createGain();
    noiseGain.gain.setValueAtTime(1 - THUNDER.subMix, c.currentTime);

    const sub = c.createOscillator();
    sub.type = "sine";
    sub.frequency.setValueAtTime(THUNDER.subStartHz, plan.start);
    sub.frequency.exponentialRampToValueAtTime(THUNDER.subEndHz, plan.end);
    const subGain = c.createGain();
    subGain.gain.setValueAtTime(THUNDER.subMix, c.currentTime);

    // Rolling: a slow sine wobbles the mix gain around its base.
    const roll = c.createGain();
    roll.gain.setValueAtTime(1 - THUNDER.rollDepth, c.currentTime);
    const lfo = c.createOscillator();
    lfo.type = "sine";
    lfo.frequency.setValueAtTime(plan.rollHz, c.currentTime);
    const lfoGain = c.createGain();
    lfoGain.gain.setValueAtTime(THUNDER.rollDepth, c.currentTime);

    const master = c.createGain();
    master.gain.setValueAtTime(F, c.currentTime);
    master.gain.setValueAtTime(F, plan.start);
    master.gain.linearRampToValueAtTime(plan.peak, plan.crest);
    master.gain.exponentialRampToValueAtTime(F, plan.end);

    src.connect(lp1 as never);
    lp1.connect(lp2 as never);
    lp2.connect(noiseGain as never);
    noiseGain.connect(roll as never);
    sub.connect(subGain as never);
    subGain.connect(roll as never);
    lfo.connect(lfoGain as never);
    lfoGain.connect(roll.gain as never);
    roll.connect(master as never);
    master.connect(c.destination as never);

    const nodes: NodeLike[] = [src, lp1, lp2, noiseGain, sub, subGain, lfo, lfoGain, roll, master];
    const sources: SourceLike[] = [src, sub, lfo];
    let done = false;
    voices += 1;
    src.onended = () => {
      if (done) return;
      done = true;
      voices = Math.max(0, voices - 1);
      for (const s of sources) {
        s.onended = null;
        try {
          s.stop();
        } catch {
          // Already stopped.
        }
      }
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {
          // Already disconnected.
        }
      }
    };
    const stopAt = plan.end + 0.05;
    for (const s of sources) {
      s.start(plan.start);
      s.stop(stopAt);
    }
    return true;
  }

  return {
    arm,
    unlock,
    setGate(next) {
      if (typeof next.muted === "boolean") gate.muted = next.muted;
      if (typeof next.voiceActive === "boolean") gate.voiceActive = next.voiceActive;
    },
    hold(on) {
      held = on;
      if (!ctx) return;
      if (on && ctx.state === "running") quiet(ctx.suspend());
      if (!on && ctx.state === "suspended") quiet(ctx.resume());
    },
    play,
    get state() {
      return ctx?.state ?? "none";
    },
    get voices() {
      return voices;
    },
    get context() {
      return ctx;
    },
  };
}

/* ------------------------------------------------------------------ */
/* UI sound effects: three MP3s decoded once into AudioBuffers.        */
/* ------------------------------------------------------------------ */

/**
 * The ONE runtime volume for every UI cue. The three files are mastered to the same loudness
 * (-14.8 LUFS integrated, peak <= -1.8 dBFS; see sfx-src/normalize.sh), so cues carry no gain of their own:
 * change this number to move all of them together.
 */
export const UI_SFX_LEVEL = 0.35;

export const UI_SFX = {
  hover: { url: "/sfx/UI%20Mouse%20Interaction.mp3", gain: 1 },
  warp: { url: "/sfx/Through%20blackhole.mp3", gain: 1 },
  saved: { url: "/sfx/Saved%20Memory1.mp3", gain: 1 },
  /** Rapid pointer sweeps across sector pills must not stack hover cues. */
  hoverCooldownMs: 120,
} as const;

export type UiSfxName = "hover" | "warp" | "saved";

/** The decoding/playing surface the real AudioContext provides on top of {@link AudioContextLike}. */
export interface UiAudioContext extends AudioContextLike {
  decodeAudioData(data: ArrayBuffer): Promise<unknown>;
}

export type UiSfxEnv = {
  /** The shared context, or null until a user gesture created it. */
  getContext: () => AudioContextLike | null;
  fetchBytes: (url: string) => Promise<ArrayBuffer>;
  /** True when the user muted ambient sound. */
  isMuted: () => boolean;
  /** True while voice-mode TTS (or any other media) is audible: UI cues skip rather than talk over it. */
  isTalking: () => boolean;
  now: () => number;
};

export type UiSfx = {
  /** Fetch + decode all three buffers (idempotent; needs the context to exist). */
  preload: () => Promise<void>;
  /** Play one cue; false when skipped (locked, muted, talking, not decoded yet, or cooling down). */
  play: (name: UiSfxName) => boolean;
  readonly decoded: number;
};

export function createUiSfx(env: UiSfxEnv): UiSfx {
  const buffers = new Map<UiSfxName, unknown>();
  const loading = new Map<UiSfxName, Promise<void>>();
  let lastHover = -Infinity;
  const names: UiSfxName[] = ["hover", "warp", "saved"];

  function load(name: UiSfxName): Promise<void> {
    const have = loading.get(name);
    if (have) return have;
    const c = env.getContext() as UiAudioContext | null;
    if (!c || typeof c.decodeAudioData !== "function") return Promise.resolve();
    const task = env
      .fetchBytes(UI_SFX[name].url)
      .then((bytes) => c.decodeAudioData(bytes))
      .then((buf) => {
        buffers.set(name, buf);
      })
      .catch(() => {
        // Missing asset or undecodable file: the cue stays silent; retry on the next preload.
        loading.delete(name);
      });
    loading.set(name, task);
    return task;
  }

  function play(name: UiSfxName): boolean {
    const c = env.getContext();
    if (!c) return false; // no gesture yet: never create a context early
    if (env.isMuted() || env.isTalking()) return false;
    if (name === "hover") {
      const t = env.now();
      if (t - lastHover < UI_SFX.hoverCooldownMs) return false;
      lastHover = t;
    }
    const buf = buffers.get(name);
    if (!buf) {
      void load(name);
      return false;
    }
    if (c.state === "suspended") c.resume().catch(() => {});
    const src = c.createBufferSource();
    src.buffer = buf;
    const g = c.createGain();
    g.gain.setValueAtTime(UI_SFX_LEVEL * UI_SFX[name].gain, c.currentTime);
    src.connect(g as never);
    g.connect(c.destination as never);
    src.onended = () => {
      src.disconnect();
      g.disconnect();
    };
    src.start(c.currentTime);
    return true;
  }

  return {
    preload: async () => {
      await Promise.all(names.map(load));
    },
    play,
    get decoded() {
      return buffers.size;
    },
  };
}

function browserContext(): AudioContextLike | null {
  if (typeof window === "undefined") return null;
  const g = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  const Ctor = typeof g.AudioContext === "function" ? g.AudioContext : g.webkitAudioContext;
  return Ctor ? (new Ctor() as unknown as AudioContextLike) : null;
}

let ttsSpeaking = false;

const uiSfx = createUiSfx({
  getContext: () => shared.context,
  fetchBytes: async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`sfx ${res.status}`);
    return res.arrayBuffer();
  },
  isMuted: () => !readAmbientSfx(),
  isTalking: () =>
    ttsSpeaking || isMediaPlaying(typeof document !== "undefined" ? document : null),
  now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
});

const shared = createNetherAudio({
  createContext: browserContext,
  target: typeof window !== "undefined" ? window : null,
  doc: typeof document !== "undefined" ? document : null,
  onUnlock: () => {
    try {
      const nav = navigator as Navigator & { audioSession?: { type: string } };
      // Never override a live voice session: "playback" silences mic capture on iOS.
      if (nav.audioSession && nav.audioSession.type !== "play-and-record") {
        nav.audioSession.type = "playback";
      }
    } catch {
      // Unsupported or locked down: the default session still plays on desktop.
    }
    void uiSfx.preload();
  },
});

// Arm the gesture unlock on every route so UI cues work outside the brain view too.
// Nothing is created until the first pointerdown/keydown.
if (typeof window !== "undefined") shared.arm();

/** Attach the one-time gesture unlock (call when the brain view mounts). */
export function armAmbientAudio(): void {
  shared.arm();
}

/** Voice mode / mute state that should silence the thunder. */
export function setThunderGate(gate: Partial<Pick<ThunderGate, "muted" | "voiceActive">>): void {
  shared.setGate(gate);
}

/** Suspend (true) or release (false) the shared audio context. */
export function holdAmbientAudio(on: boolean): void {
  shared.hold(on);
}

/** One dull, distant rumble for a lightning strike (intensity 0..1). Silently skipped when not allowed. */
export function playDistantThunder(intensity?: number): boolean {
  return shared.play(intensity);
}

/** Tell the UI cues that voice-mode TTS is audible, so they skip instead of talking over it. */
export function setUiSfxTalking(on: boolean): void {
  ttsSpeaking = on;
}

/** Sector pill / lobe hover or first touch (120 ms cooldown). */
export function playSectorHoverSfx(): boolean {
  return uiSfx.play("hover");
}

/** Entering a sector or branch, or flying back up through the black hole. */
export function playPortalWarpSfx(): boolean {
  return uiSfx.play("warp");
}

/** A memory was saved or approved onto a branch. */
export function playMemorySavedSfx(): boolean {
  return uiSfx.play("saved");
}
