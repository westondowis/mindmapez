import { setAudioSessionType } from "./voice-synth.ts";

export const microphoneConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};
export type Mic = { stream: MediaStream; ctx: AudioContext; analyser: AnalyserNode };

// A permission prompt can resolve *after* stop, even after a second start.
export class VoiceMic {
  private pending?: Promise<Mic>;
  private context?: AudioContext;
  private stream?: MediaStream;
  private epoch = 0;
  private recovery?: ReturnType<typeof setTimeout>;
  private interrupted: () => void;

  constructor(interrupted: () => void) {
    this.interrupted = interrupted;
  }

  open(): Promise<Mic> {
    if (this.pending) return this.pending;
    const epoch = ++this.epoch;
    const current = () => this.epoch === epoch;
    setAudioSessionType("play-and-record");
    const open = async () => {
      const Context =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = (this.context = new Context());
      // Both resume and silent render must start inside the gesture, before permission resolves.
      void ctx.resume().catch(() => {});
      const source = ctx.createBufferSource();
      source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
      source.connect(ctx.destination);
      source.start();
      const stream = await navigator.mediaDevices.getUserMedia(microphoneConstraints);
      if (!current()) {
        stream.getTracks().forEach((track) => track.stop());
        throw new DOMException("Cancelled", "AbortError");
      }
      this.stream = stream;
      const track = stream.getAudioTracks()[0];
      if (!track || track.readyState === "ended") throw new Error("No audio track");
      const interrupt = () => {
        if (current()) this.interrupted();
      };
      track.onended = track.onmute = interrupt;
      const recover = () => {
        if (!current()) return;
        clearTimeout(this.recovery);
        if (ctx.state === "running") return;
        if (String(ctx.state) === "interrupted" || ctx.state === "closed") return interrupt();
        // WebKit can leave resume() pending until a fresh gesture.
        this.recovery = setTimeout(() => {
          if (ctx.state !== "running") interrupt();
        }, 1500);
        void ctx.resume().catch(interrupt);
      };
      ctx.onstatechange = recover;
      recover();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      return { ctx, stream, analyser };
    };
    this.pending = open().catch((err) => {
      if (current()) this.release();
      throw err;
    });
    return this.pending;
  }

  release() {
    this.epoch++;
    clearTimeout(this.recovery);
    this.pending = undefined;
    this.stream?.getTracks().forEach((track) => {
      track.onended = track.onmute = null;
      track.stop();
    });
    this.stream = undefined;
    if (this.context) {
      this.context.onstatechange = null;
      void this.context.close().catch(() => {});
      this.context = undefined;
    }
    setAudioSessionType("auto");
  }
}
