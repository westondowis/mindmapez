import { rmsOf } from "./voice.ts";

// Use the same echo-cancelled stream as RTC. The provider VAD covers softer speech.
export function startEnergyMonitor(
  analyser: AnalyserNode,
  speaking: () => boolean,
  interrupt: () => void,
) {
  const samples = new Uint8Array(analyser.fftSize);
  let loud = 0;
  let noise = 0.01;
  const timer = setInterval(() => {
    analyser.getByteTimeDomainData(samples);
    const rms = rmsOf(samples);
    if (!speaking()) {
      loud = 0;
      noise = noise * 0.95 + Math.min(0.04, rms) * 0.05;
      return;
    }
    loud = rms > Math.max(0.065, noise * 3) ? loud + 1 : 0;
    if (loud >= 2) {
      loud = 0;
      interrupt();
    }
  }, 20);
  return () => clearInterval(timer);
}
