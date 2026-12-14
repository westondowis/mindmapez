import { warpFrame, PORTAL_TOTAL_MS, PORTAL_REDUCED_MS } from "@/lib/portal-warp";

let running = false;

/**
 * Full-screen fly-through over whatever view is underneath: starlight streaks accelerate out of the horizon and the
 * overlay reaches full cover at the crossing, where `navigate` runs; it then fades out over the new view. Reduced
 * motion is a 180 ms cross-fade. The overlay is always removed (also on error or after a failsafe timeout).
 */
export function runPortalWarp(origin: { x: number; y: number }, navigate: () => void) {
  if (typeof document === "undefined" || running) {
    navigate();
    return;
  }
  running = true;
  const reduced = !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const el = document.createElement("canvas");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = window.innerWidth;
  const h = window.innerHeight;
  el.width = w * dpr;
  el.height = h * dpr;
  Object.assign(el.style, { position: "fixed", inset: "0", width: "100vw", height: "100dvh", zIndex: "2147483000", pointerEvents: "all", touchAction: "none" });
  document.body.appendChild(el);
  const ctx = el.getContext("2d");
  ctx?.scale(dpr, dpr);
  const streaks = Array.from({ length: 90 }, (_, i) => ({ a: (i * 2.399963) % (Math.PI * 2), s: 0.4 + ((i * 53) % 100) / 100, hue: i % 3 === 0 ? 275 : 195 }));
  const total = reduced ? PORTAL_REDUCED_MS : PORTAL_TOTAL_MS;
  const t0 = performance.now();
  let navigated = false;
  let raf = 0;
  let failsafe = 0;

  const finish = () => {
    cancelAnimationFrame(raf);
    window.clearTimeout(failsafe);
    el.remove();
    running = false;
    if (!navigated) {
      navigated = true;
      try { navigate(); } catch { /* navigation errors must not leave the overlay behind */ }
    }
  };
  failsafe = window.setTimeout(finish, total + 800);

  const frame = (now: number) => {
    const ms = now - t0;
    const f = warpFrame(ms, reduced);
    if (f.crossed && !navigated) {
      navigated = true;
      try { navigate(); } catch { /* keep animating; overlay is removed at the end */ }
    }
    if (f.phase === "done") return finish();
    if (ctx) {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = `rgba(2,0,12,${reduced ? f.cover : Math.min(1, f.cover * 1.05)})`;
      ctx.fillRect(0, 0, w, h);
      if (!reduced) {
        const reach = Math.hypot(w, h);
        const g = ctx.createRadialGradient(origin.x, origin.y, 0, origin.x, origin.y, reach * (0.15 + f.zoom * 0.85));
        g.addColorStop(0, `rgba(0,0,0,${f.cover})`);
        g.addColorStop(0.35, `rgba(76,29,149,${0.5 * f.cover})`);
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
        for (const s of streaks) {
          const r0 = reach * 0.04 + f.zoom * f.zoom * reach * 0.5 * s.s;
          const r1 = r0 + reach * (0.04 + f.zoom * 0.4) * s.s;
          ctx.strokeStyle = `hsla(${s.hue},95%,75%,${0.85 * Math.min(1, f.cover * 1.4)})`;
          ctx.lineWidth = 1 + f.zoom * 2.2 * s.s;
          ctx.beginPath();
          ctx.moveTo(origin.x + Math.cos(s.a) * r0, origin.y + Math.sin(s.a) * r0);
          ctx.lineTo(origin.x + Math.cos(s.a) * r1, origin.y + Math.sin(s.a) * r1);
          ctx.stroke();
        }
      }
    }
    raf = requestAnimationFrame(frame);
  };
  raf = requestAnimationFrame(frame);
}
