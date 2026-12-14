import { Handle, Position, type NodeProps } from "@xyflow/react";
import { useEffect, useRef, useState } from "react";

export type PortalNodeData = { label: string; eyebrow?: string };

/** Event the portal sends when activated; MeshCanvas runs the fly-through and the navigation. */
export const PORTAL_EVENT = "mindmeld:portal";

const SIZE = 168;
const CHARGE_MS = 2600;
const MOTES = 16;

const reducedMotion = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const canHover = () => typeof window !== "undefined" && !!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches;

/**
 * Black hole return portal: obsidian event horizon, tilted accretion disk (violet to cyan, brighter on the approaching
 * side), warm photon ring and dust spiralling in. Desktop: hover charges it, click activates. Touch: first tap charges
 * it, second tap activates.
 */
export function BlackHoleReturnPortal({ data }: NodeProps) {
  const d = data as PortalNodeData;
  const ref = useRef<HTMLCanvasElement>(null);
  const charged = useRef(false);
  const [on, setOn] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  const charge = (v: boolean) => {
    charged.current = v;
    setOn(v);
  };

  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = SIZE * dpr;
    cv.height = SIZE * dpr;
    ctx.scale(dpr, dpr);
    const still = reducedMotion();
    const motes = Array.from({ length: MOTES }, (_, i) => ({ a: (i / MOTES) * Math.PI * 2, r: 30 + ((i * 37) % 50) }));
    let spin = 0;
    let last = performance.now();
    let raf = 0;
    const cx = SIZE / 2;
    const cy = SIZE / 2;
    const tilt = -0.2;
    const draw = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const speed = charged.current ? 2.8 : 0.7;
      if (!still) spin += dt * speed;
      ctx.clearRect(0, 0, SIZE, SIZE);
      const glow = ctx.createRadialGradient(cx, cy, 10, cx, cy, 80);
      glow.addColorStop(0, charged.current ? "rgba(168,85,247,0.55)" : "rgba(168,85,247,0.32)");
      glow.addColorStop(0.6, "rgba(56,189,248,0.12)");
      glow.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, SIZE, SIZE);

      const ring = (front: boolean) => {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(tilt);
        const steps = 90;
        for (let i = 0; i < steps; i++) {
          const a0 = (i / steps) * Math.PI * 2;
          const a1 = ((i + 1.4) / steps) * Math.PI * 2;
          const mid = (a0 + a1) / 2;
          const isFront = Math.sin(mid) > 0;
          if (isFront !== front) continue;
          // Doppler: the side moving toward us (left) is brighter and bluer; the far side dims toward violet.
          const approach = (Math.cos(mid) * -1 + 1) / 2;
          const flicker = 0.75 + 0.25 * Math.sin(mid * 5 - spin * 6);
          const hue = 275 - approach * 85;
          ctx.strokeStyle = `hsla(${hue}, 95%, ${55 + approach * 25}%, ${(0.35 + approach * 0.6) * flicker})`;
          ctx.lineWidth = 3 + approach * 3.2;
          ctx.beginPath();
          ctx.ellipse(0, 0, 64, 17, 0, a0, a1);
          ctx.stroke();
        }
        ctx.restore();
      };
      ring(false);
      // event horizon
      ctx.beginPath();
      ctx.arc(cx, cy, 25, 0, Math.PI * 2);
      ctx.fillStyle = "#000";
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(255,236,190,0.9)";
      ctx.shadowColor = "rgba(255,214,140,0.9)";
      ctx.shadowBlur = 12;
      ctx.stroke();
      ctx.shadowBlur = 0;
      ring(true);

      // dust spiralling inward
      for (const m of motes) {
        if (!still) {
          m.a += dt * (1.2 + (80 - m.r) * 0.03) * (charged.current ? 2.4 : 1);
          m.r -= dt * (charged.current ? 26 : 9);
          if (m.r < 28) m.r = 78;
        }
        const x = cx + Math.cos(m.a) * m.r;
        const y = cy + Math.sin(m.a) * m.r * 0.32;
        ctx.fillStyle = `rgba(${m.r < 45 ? "255,230,180" : "168,225,255"},${Math.min(1, (80 - m.r) / 40 + 0.2)})`;
        ctx.fillRect(x, y, 1.6, 1.6);
      }
      if (!still) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const activate = () => {
    window.clearTimeout(timer.current);
    charge(false);
    const r = ref.current?.getBoundingClientRect();
    window.dispatchEvent(new CustomEvent(PORTAL_EVENT, { detail: { x: r ? r.left + r.width / 2 : innerWidth / 2, y: r ? r.top + r.height / 2 : innerHeight / 2 } }));
  };

  return (
    <div
      className="relative flex flex-col items-center"
      style={{ width: SIZE + 20 }}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse" && canHover()) charge(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") charge(false);
      }}
      onPointerUp={(e) => {
        if (e.pointerType === "mouse") return;
        if (!charged.current) {
          charge(true);
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => charge(false), CHARGE_MS);
        } else activate();
      }}
      onClick={(e) => {
        // Mouse and keyboard activate on click; touch is handled by the two-tap pointer logic above.
        if ((e.nativeEvent as PointerEvent).pointerType === "touch" || (e.nativeEvent as PointerEvent).pointerType === "pen") return;
        activate();
      }}
      role="button"
      tabIndex={0}
      aria-label={d.label}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") activate();
      }}
      data-testid="black-hole-portal"
    >
      <canvas ref={ref} style={{ width: SIZE, height: SIZE }} className="block" />
      <div className="-mt-5 text-center" style={{ perspective: 320 }}>
        <div className="text-[9px] font-medium uppercase tracking-[0.34em] text-white/55">{d.eyebrow ?? "Return portal"}</div>
        <div
          className="mt-0.5 line-clamp-2 max-w-[188px] font-display text-[15px] font-semibold leading-tight text-white"
          style={{
            transform: "rotateX(16deg)",
            textShadow: "0 1px 0 #7c3aed, 0 2px 0 #6d28d9, 0 3px 0 #4c1d95, 0 5px 10px rgba(56,189,248,0.55), 0 0 18px rgba(168,85,247,0.6)",
            letterSpacing: "0.01em",
            outline: "none",
          }}
        >
          {d.label}
        </div>
        {on ? <div className="mt-1 text-[10px] text-cyan-200/80">Tap again to enter</div> : null}
      </div>
      <Handle type="source" position={Position.Bottom} style={{ opacity: 0 }} />
    </div>
  );
}
