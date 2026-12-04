/** Pure timing/labels for the black hole return portal fly-through. */

export const PORTAL_CROSSING_MS = 450;
export const PORTAL_TOTAL_MS = 750;
export const PORTAL_REDUCED_MS = 180;

/** Solve a CSS cubic-bezier(x1,y1,x2,y2) easing for progress t in [0,1]. */
export function cubicBezierEase(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const bez = (a: number, b: number, u: number) => 3 * a * u * (1 - u) * (1 - u) + 3 * b * u * u * (1 - u) + u * u * u;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2;
      if (bez(x1, x2, mid) < t) lo = mid;
      else hi = mid;
    }
    return bez(y1, y2, (lo + hi) / 2);
  };
}

export const pullEase = cubicBezierEase(0.55, 0.05, 0.68, 0.19);
export const emergeEase = cubicBezierEase(0.22, 1, 0.36, 1);

export type WarpFrame = {
  /** "pull" until the crossing, then "emerge"; "done" after the last frame. */
  phase: "pull" | "emerge" | "done";
  /** 0..1 how far the camera has dived into the horizon (streak speed, zoom). */
  zoom: number;
  /** 0..1 overlay opacity: fully covers the screen at the crossing so the swap is invisible. */
  cover: number;
  /** True exactly from the crossing on: navigate once. */
  crossed: boolean;
};

/** State of the warp at `ms` after activation. Reduced motion is a plain 180 ms cross-fade, crossing at the midpoint. */
export function warpFrame(ms: number, reduced = false): WarpFrame {
  if (reduced) {
    const half = PORTAL_REDUCED_MS / 2;
    if (ms >= PORTAL_REDUCED_MS) return { phase: "done", zoom: 0, cover: 0, crossed: true };
    return { phase: ms < half ? "pull" : "emerge", zoom: 0, cover: ms < half ? ms / half : 1 - (ms - half) / half, crossed: ms >= half };
  }
  if (ms >= PORTAL_TOTAL_MS) return { phase: "done", zoom: 0, cover: 0, crossed: true };
  if (ms < PORTAL_CROSSING_MS) {
    const p = pullEase(ms / PORTAL_CROSSING_MS);
    return { phase: "pull", zoom: p, cover: p, crossed: false };
  }
  const p = emergeEase((ms - PORTAL_CROSSING_MS) / (PORTAL_TOTAL_MS - PORTAL_CROSSING_MS));
  return { phase: "emerge", zoom: 1 - p, cover: 1 - p, crossed: true };
}

/** Portal wording: where the portal leads. */
export function portalLabel(o: { inSector: boolean; branchId: string | null; parentName: string | null; sectorName: string }): string {
  if (o.branchId === null) return "Go back to Brain Overview";
  return `Go back to ${o.parentName?.trim() || o.sectorName}`;
}
