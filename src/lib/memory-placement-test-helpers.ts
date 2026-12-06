import type { Pt } from "./synapse-route.ts";

/** Child centres the canvas would use: a row 230 px below the hub, 200 px apart. */
export function rowBelowCenters(total: number, hubC: Pt, gap = 200, drop = 230): Pt[] {
  const span = Math.max(total, 1) - 1;
  return Array.from({ length: total }, (_, i) => ({ x: hubC.x - (span * gap) / 2 + i * gap, y: hubC.y + drop }));
}
