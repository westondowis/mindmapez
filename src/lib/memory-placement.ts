/**
 * Collision-free placement of memory neurons around the active branch. Pure functions, "node frame"
 * coordinates (the frame `routeMemory` and the canvas use: y grows downward, angles in degrees,
 * 0 = east, 90 = south).
 *
 * Zones around the branch ring:
 *   North  — Return Portal, its label and the dashed tether. Memories never enter it.
 *   South  — the sub-branch fan (nodes, labels, connector curves). Memories never enter it.
 *   West / East wings — the only places memories go. They alternate sides, top to bottom.
 * Every candidate is verified against real obstacles (parent label, portal, tether, child boxes,
 * connector samples, other memories), sliding along the wing, then out to a farther ring. Whatever
 * still cannot fit (or exceeds MAX_VISIBLE) collapses into one "+N more" cluster.
 */
import { branchEdgeCurve } from "./branch-edge.ts";
import {
  BRANCH_RADIUS,
  MEMORY_BOX,
  TIER_STEP,
  cubicPoint,
  routeMemory,
  targetAxonLength,
  type MemoryRoute,
  type Pt,
} from "./synapse-route.ts";

export type Rect = { x0: number; y0: number; x1: number; y1: number };

/** Concept node box (flow px) and where its ring sits inside it. */
export const HUB_BOX = { w: 112, h: 108, ringDy: -22 } as const;
/** Parent title + "N branches" label, relative to the hub box centre. */
export const HUB_LABEL = { halfW: 64, top: 10, bottom: 62 } as const;
/** Portal text bottom (relative to the ring centre) and half widths of portal text / tether. */
export const PORTAL = { textBottom: -108, halfW: 116, tetherHalfW: 20, tetherBottom: -36 } as const;
/** Memories shown before the rest collapse into the "+N more" cluster (each wing holds three boxes on the first ring). */
export const MAX_VISIBLE = 6;
/** Wing search: rings of increasing distance, angular step in degrees. */
export const RINGS = 4;
export const ANGLE_STEP = 6;
/** Half-angle of the north cone kept free for the portal axis. */
export const NORTH_HALF = 30;
const MAX_LOWER = 25;
const CHILD_BOX = { halfW: 56, halfH: 54 } as const;
const PAD = 6;
const CONNECTOR_CLEAR = 14;

const rad = (d: number) => (d * Math.PI) / 180;

export function overlaps(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}
const inflate = (r: Rect, p: number): Rect => ({ x0: r.x0 - p, y0: r.y0 - p, x1: r.x1 + p, y1: r.y1 + p });
const inside = (p: Pt, r: Rect) => p.x >= r.x0 && p.x <= r.x1 && p.y >= r.y0 && p.y <= r.y1;
const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/** The rectangle of a placed memory node (what the pointer can hit), padded. */
export function memoryFootprint(soma: Pt, pad = PAD): Rect {
  return inflate(
    { x0: soma.x - MEMORY_BOX.somaX, y0: soma.y - MEMORY_BOX.somaY, x1: soma.x - MEMORY_BOX.somaX + MEMORY_BOX.w, y1: soma.y - MEMORY_BOX.somaY + MEMORY_BOX.h },
    pad,
  );
}

export type Zones = {
  /** Wing angle ranges (degrees), upper limit first: west 240→180-lower, east -60→lower. */
  west: { top: number; bottom: number };
  east: { top: number; bottom: number };
  /** Half-angle of the sub-branch fan below the ring (0 with no children). */
  southHalf: number;
};

/**
 * Wing ranges from the real child positions. The fan grows with the outermost child's angle, so 6+
 * wide children squeeze the wings toward horizontal, and a childless branch leaves them open.
 * @param {Pt} ringC Ring centre.
 * @param {Pt[]} children Child node centres.
 */
export function computeZones(ringC: Pt, children: Pt[]): Zones {
  let fan = 0;
  for (const c of children) fan = Math.max(fan, (Math.atan2(Math.abs(c.x - ringC.x), Math.max(1, c.y - ringC.y)) * 180) / Math.PI);
  const southHalf = children.length ? Math.min(75, fan + 10) : 0;
  const lower = children.length ? Math.min(MAX_LOWER, Math.max(6, 90 - southHalf)) : MAX_LOWER;
  const top = 90 - NORTH_HALF; // 60° from horizontal toward north
  return {
    west: { top: 180 + top, bottom: 180 - lower },
    east: { top: -top, bottom: lower },
    southHalf,
  };
}

/** Ideal angle for rank k of n on a wing, spread top to bottom. */
export function wingAngle(k: number, n: number, w: { top: number; bottom: number }): number {
  if (n <= 1) return (w.top + w.bottom) / 2;
  return w.top + ((w.bottom - w.top) * k) / (n - 1);
}

export type Obstacles = {
  /** Rectangles no soma footprint or axon may enter. */
  rects: Rect[];
  /** Child connector sample points. */
  connectors: Pt[];
};

/**
 * Keep-out geometry for the active branch.
 * @param {Pt} hubC Hub node box centre.
 * @param {Pt[]} children Child node centres.
 */
export function buildObstacles(hubC: Pt, children: Pt[]): Obstacles & { ringC: Pt } {
  const ringC = { x: hubC.x, y: hubC.y + HUB_BOX.ringDy };
  const rects: Rect[] = [
    // parent title + branch count
    { x0: hubC.x - HUB_LABEL.halfW, y0: hubC.y + HUB_LABEL.top, x1: hubC.x + HUB_LABEL.halfW, y1: hubC.y + HUB_LABEL.bottom },
    // portal text (everything above it)
    { x0: ringC.x - PORTAL.halfW, y0: ringC.y - 4000, x1: ringC.x + PORTAL.halfW, y1: ringC.y + PORTAL.textBottom },
    // dashed tether
    { x0: ringC.x - PORTAL.tetherHalfW, y0: ringC.y + PORTAL.textBottom, x1: ringC.x + PORTAL.tetherHalfW, y1: ringC.y + PORTAL.tetherBottom },
  ];
  const connectors: Pt[] = [];
  const s = { x: hubC.x, y: hubC.y + HUB_BOX.h / 2 };
  for (const c of children) {
    rects.push(inflate({ x0: c.x - CHILD_BOX.halfW, y0: c.y - CHILD_BOX.halfH, x1: c.x + CHILD_BOX.halfW, y1: c.y + CHILD_BOX.halfH }, 10));
    const t = { x: c.x, y: c.y - CHILD_BOX.halfH };
    const { c1, c2, straight } = branchEdgeCurve(s, t);
    for (let i = 0; i <= 24; i++) connectors.push(straight ? { x: s.x + (t.x - s.x) * (i / 24), y: s.y + (t.y - s.y) * (i / 24) } : cubicPoint(s, c1, c2, t, i / 24));
  }
  return { rects, connectors, ringC };
}

function axonSamples(r: MemoryRoute, n = 20): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= n; i++) out.push(cubicPoint(r.soma, r.c1, r.c2, r.forkBase, i / n));
  return out;
}

type Placed = { foot: Rect; axon: Pt[] };

/**
 * True when the routed memory is clear of every obstacle and every earlier memory.
 * Exposed for tests.
 */
export function isClear(route: MemoryRoute, obs: Obstacles, placed: Placed[], minX?: number, maxX?: number): boolean {
  const foot = memoryFootprint(route.soma);
  if (minX != null && foot.x0 < minX - MEMORY_BOX.somaX) return false;
  if (maxX != null && foot.x1 > maxX + MEMORY_BOX.somaX) return false;
  const axon = axonSamples(route);
  for (const r of obs.rects) {
    if (overlaps(foot, r)) return false;
    const rr = inflate(r, PAD);
    if (axon.some((p) => inside(p, rr))) return false;
  }
  const fi = inflate(foot, 8);
  for (const c of obs.connectors) {
    if (inside(c, fi)) return false;
    if (axon.some((p) => dist(p, c) < CONNECTOR_CLEAR)) return false;
  }
  const body = axon.slice(0, Math.floor(axon.length * 0.8));
  for (const o of placed) {
    if (overlaps(foot, o.foot)) return false;
    if (axon.some((p) => inside(p, o.foot))) return false;
    if (o.axon.some((p) => inside(p, foot))) return false;
    const ob = o.axon.slice(0, Math.floor(o.axon.length * 0.8));
    if (body.some((p) => ob.some((q) => dist(p, q) < 10))) return false;
  }
  return true;
}

export type PlaceInput = {
  hubC: Pt;
  children: Pt[];
  /** Myelin cell count per memory, already in priority order (newest first). */
  cells: number[];
  minX?: number;
  maxX?: number;
};

export type Placement = { route: MemoryRoute; angleDeg: number; ring: number };

export type PlaceResult = {
  ringC: Pt;
  /** One entry per input memory; null means it collapsed into the cluster. */
  placed: (Placement | null)[];
  /** Number of memories represented by the cluster. */
  overflow: number;
  /** Where the cluster sits (null when nothing overflowed). */
  cluster: Placement | null;
  zones: Zones;
};

function candidateAngles(side: "west" | "east", ideal: number, z: Zones): number[] {
  const w = side === "west" ? z.west : z.east;
  const lo = Math.min(w.top, w.bottom);
  const hi = Math.max(w.top, w.bottom);
  const out: number[] = [];
  for (let a = lo; a <= hi + 1e-6; a += ANGLE_STEP) out.push(a);
  if (!out.some((a) => Math.abs(a - ideal) < 1e-6)) out.push(ideal);
  return out.sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal) || b - a);
}

function tryPlace(cells: number, ideal: number, order: ("west" | "east")[], zones: Zones, ringC: Pt, obs: Obstacles, placed: Placed[], minX?: number, maxX?: number, rings = RINGS): Placement | null {
  const reach0 = Math.max(170, targetAxonLength(cells) * 0.9);
  for (let ring = 0; ring < rings; ring++) {
    for (const side of order) {
      const idealOnSide = side === order[0] ? ideal : wingAngle(0.5, 1, side === "west" ? zones.west : zones.east);
      for (const a of candidateAngles(side, idealOnSide, zones)) {
        const angleDeg = ((a % 360) + 360) % 360;
        const route = routeMemory({
          center: ringC,
          radius: BRANCH_RADIUS,
          angleDeg,
          cellCount: cells,
          reach: reach0 + ring * TIER_STEP * 1.5,
          minX,
          maxX,
          bowSide: Math.sin(rad(angleDeg)) > 0 ? -1 : 1,
        });
        if (isClear(route, obs, placed, minX, maxX)) return { route, angleDeg, ring };
      }
    }
  }
  return null;
}

/**
 * Place every memory (newest first) on the wings; overflow collapses into one cluster slot.
 * Deterministic: the same input always yields the same layout.
 */
export function placeMemories(input: PlaceInput): PlaceResult {
  const { hubC, children, cells, minX, maxX } = input;
  const obs = buildObstacles(hubC, children);
  const { ringC } = obs;
  const zones = computeZones(ringC, children);
  const visible = Math.min(cells.length, MAX_VISIBLE);
  const nWest = Math.ceil(visible / 2);
  const nEast = Math.floor(visible / 2);
  const placed: Placed[] = [];
  const out: (Placement | null)[] = [];
  let wi = 0;
  let ei = 0;
  for (let i = 0; i < cells.length; i++) {
    if (i >= visible) {
      out.push(null);
      continue;
    }
    const west = i % 2 === 0;
    const ideal = west ? wingAngle(wi++, nWest, zones.west) : wingAngle(ei++, nEast, zones.east);
    const order: ("west" | "east")[] = west ? ["west", "east"] : ["east", "west"];
    const p = tryPlace(cells[i]!, ideal, order, zones, ringC, obs, placed, minX, maxX);
    out.push(p);
    if (p) placed.push({ foot: memoryFootprint(p.route.soma), axon: axonSamples(p.route) });
  }
  const overflow = out.filter((p) => p === null).length;
  let cluster: Placement | null = null;
  if (overflow > 0) {
    cluster = tryPlace(3, wingAngle(0.5, 1, zones.east), ["east", "west"], zones, ringC, obs, placed, minX, maxX, RINGS + 2);
    if (!cluster) {
      // Last resort: far out on the open west side, level with the ring.
      const route = routeMemory({ center: ringC, radius: BRANCH_RADIUS, angleDeg: 180, cellCount: 3, reach: 360 });
      cluster = { route, angleDeg: 180, ring: RINGS + 2 };
    }
  }
  return { ringC, placed: out, overflow, cluster, zones };
}
