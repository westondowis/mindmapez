// One instance per mesh. The render loop reads the outgoing speech envelope
// directly, so audio samples never trigger React renders or touch mic capture.
export function speechLevel(samples: Float32Array, start = 0, end = samples.length) {
  let power = 0;
  for (let i = start; i < end; i++) power += samples[i] * samples[i];
  const rms = Math.sqrt(power / Math.max(1, end - start));
  // Compress the dynamic range to keep quieter consonants visible.
  return Math.min(1, Math.sqrt(Math.max(0, rms - 0.004) * 7));
}

export class VoiceGlow {
  private playing = false;
  private read?: () => number;
  private nativeStart = 0;
  private words: number[] = [];
  private boundary = -Infinity;
  private lastFrame = -Infinity;
  private priorPulse = -Infinity;
  private lastPulse = -Infinity;
  private previous = 0;
  private energy = 0;
  private swell = 0;
  readonly frame = { intensity: 0, wave: 1, prior: 1 };

  setPlaying(on: boolean) {
    this.playing = on;
    if (!on) {
      this.words = [];
      this.boundary = this.priorPulse = this.lastPulse = -Infinity;
      this.previous = this.swell = 0;
    }
  }

  // Use actual boundary events where provided. Some mobile synthesis engines
  // only report sentence starts, so estimate word times until the first event.
  sentence(text: string, now = performance.now()) {
    this.nativeStart = now;
    this.boundary = -Infinity;
    let elapsed = 0;
    this.words = text
      .trim()
      .split(/\s+/)
      .map((word) => {
        const start = elapsed;
        elapsed += 170 + Math.min(260, word.length * 35) + (/[,;:]$/.test(word) ? 180 : 0);
        return start;
      });
  }

  word(now = performance.now()) {
    this.boundary = now;
  }

  private nativeLevel(now: number) {
    let start = this.boundary;
    if (start === -Infinity) {
      for (const t of this.words) {
        if (this.nativeStart + t > now) break;
        start = this.nativeStart + t;
      }
    }
    return Math.max(0, 1 - (now - start) / 205);
  }

  // A passive analyser on the remote track only. Do not connect it to the
  // destination: the gesture-unlocked <audio> remains the sole playback path.
  followRemote(ctx: AudioContext, stream: MediaStream) {
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      const samples = new Float32Array(analyser.fftSize);
      const source = ctx.createMediaStreamSource(stream);
      source.connect(analyser);
      const read = () => {
        analyser.getFloatTimeDomainData(samples);
        return speechLevel(samples);
      };
      this.read = read;
      return () => {
        if (this.read === read) this.read = undefined;
        source.disconnect();
        analyser.disconnect();
      };
    } catch {
      return () => {};
    }
  }

  // Decode a copy in parallel with playback. Routing an iOS audio element
  // through createMediaElementSource can break its established speaker route.
  followClip(audio: HTMLAudioElement, dataUrl: string, text: string) {
    let samples: Float32Array | undefined;
    let rate = 0;
    const read = () => {
      if (audio.paused || audio.muted || audio.ended) return 0;
      const t = audio.currentTime;
      if (!samples) return this.nativeLevel(this.nativeStart + t * 1000);
      const start = Math.floor(Math.max(0, t - 0.025) * rate);
      return speechLevel(samples, start, Math.min(samples.length, start + Math.ceil(rate * 0.05)));
    };
    this.sentence(text);
    this.read = read;
    void (async () => {
      try {
        const bytes = await (await fetch(dataUrl)).arrayBuffer();
        if (this.read !== read) return;
        const ctx = new OfflineAudioContext(1, 1, 16000);
        const decoded = await ctx.decodeAudioData(bytes);
        if (this.read === read) {
          samples = decoded.getChannelData(0);
          rate = decoded.sampleRate;
        }
      } catch {
        /* estimated word timing remains available */
      }
    })();
    return () => {
      if (this.read === read) this.read = undefined;
    };
  }

  // Onsets launch a soft wave. Separate attack/release times absorb frame-rate
  // changes and the fast oscillations within a voiced syllable.
  sample(now: number, reduced: boolean) {
    const dt = Math.min(100, Math.max(0, now - this.lastFrame));
    this.lastFrame = now;
    if (reduced) {
      this.frame.intensity = this.playing ? 0.32 : 0;
      this.frame.wave = this.frame.prior = 1;
      this.energy = this.frame.intensity;
      return this.frame;
    }
    const level = this.playing ? (this.read?.() ?? this.nativeLevel(now)) : 0;
    if (
      level > 0.15 &&
      now - this.lastPulse > 200 &&
      (this.previous < 0.15 || level - this.previous > 0.12 || now - this.lastPulse > 430)
    ) {
      this.priorPulse = this.lastPulse;
      this.lastPulse = now;
      this.swell = 1;
    }
    this.previous = level;
    this.swell *= Math.exp(-dt / 220);
    const target = this.playing ? 0.055 + 0.64 * level + 0.3 * this.swell : 0;
    const tau = target > this.energy ? 58 : this.playing ? 155 : 70;
    this.energy += (target - this.energy) * (1 - Math.exp(-dt / tau));
    if (this.energy < 0.002) this.energy = 0;
    this.frame.intensity = this.energy;
    // Let the preceding front finish while the next word starts.
    this.frame.wave = Math.min(1, (now - this.lastPulse) / 400);
    this.frame.prior = Math.min(1, (now - this.priorPulse) / 400);
    return this.frame;
  }
}
