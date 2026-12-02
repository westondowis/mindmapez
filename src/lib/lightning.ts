/** Pure helpers for the ambient "nether" lightning. Plain number triples, no three.js, so they run in node tests. */

export type V3 = [number, number, number];
export type Rng = () => number;

/** Seconds the brain flash lasts after the bolt reaches the surface. */
export const STRIKE_DURATION = 0.5;
/** Seconds the bolt takes to race from deep space down to the surface. */
export const STRIKE_GROW = 0.08;

const KEYS: [number, number][] = [
  [0, 1],
  [0.04, 0.9],
  [0.11, 0.22],
  [0.17, 0.8],
  [0.24, 0.3],
  [0.3, 0.5],
  [0.36, 0.18],
  [STRIKE_DURATION, 0],
];

/**
 * Double-flash envelope: sharp strike, brief dip, second flash, micro-flicker, smooth fade.
 * @param {number} t Seconds since the bolt reached the surface.
 * @returns {number} 0..1 brightness.
 */
export function strikeEnvelope(t: number): number {
  if (!(t >= 0) || t >= STRIKE_DURATION) return 0;
  for (let i = 1; i < KEYS.length; i++) {
    const [t1, v1] = KEYS[i]!;
    if (t <= t1) {
      const [t0, v0] = KEYS[i - 1]!;
      const k = (t - t0) / (t1 - t0 || 1);
      return v0 + (v1 - v0) * k;
    }
  }
  return 0;
}

/** First strike lands 3-5 s after entering the view. */
export const firstStrikeDelay = (rng: Rng = Math.random) => 3000 + rng() * 2000;
/** Later strikes come unhurried: 5-25 s apart. */
export const nextStrikeDelay = (rng: Rng = Math.random) => 5000 + rng() * 20000;

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/**
 * Jagged polyline from start to end. Sideways jitter is strongest mid-bolt and
 * tapers to zero, so both endpoints are exact.
 * @param {V3} start Cosmic origin.
 * @param {V3} end Impact point.
 * @param {number} segments Segment count (points = segments + 1).
 * @param {Rng} rng Random source in [0,1).
 * @param {number} jitter Peak sideways offset as a fraction of the bolt length.
 */
export function generateBolt(start: V3, end: V3, segments: number, rng: Rng, jitter = 0.07): V3[] {
  const n = Math.max(2, Math.floor(segments));
  const axis = sub(end, start);
  const total = len(axis);
  const dir = norm(axis);
  const helper: V3 = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(dir, helper));
  const v = norm(cross(dir, u));
  const out: V3[] = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n;
    const base: V3 = [start[0] + axis[0] * f, start[1] + axis[1] * f, start[2] + axis[2] * f];
    if (i === 0 || i === n) {
      out.push(i === 0 ? [start[0], start[1], start[2]] : [end[0], end[1], end[2]]);
      continue;
    }
    const amp = jitter * total * Math.pow(Math.sin(Math.PI * f), 0.8);
    const a = (rng() * 2 - 1) * amp;
    const b = (rng() * 2 - 1) * amp;
    out.push([base[0] + u[0] * a + v[0] * b, base[1] + u[1] * a + v[1] * b, base[2] + u[2] * a + v[2] * b]);
  }
  return out;
}

/** One or two delicate sub-forks leaving the main bolt, each a short jagged polyline. */
export function generateForks(main: V3[], rng: Rng): V3[][] {
  if (main.length < 8) return [];
  const count = rng() < 0.5 ? 1 : 2;
  const used = new Set<number>();
  const forks: V3[][] = [];
  const total = len(sub(main[main.length - 1]!, main[0]!));
  for (let k = 0; k < count; k++) {
    const idx = 3 + Math.floor(rng() * (main.length - 7));
    if (used.has(idx)) continue;
    used.add(idx);
    const from = main[idx]!;
    const dir = norm(sub(main[main.length - 1]!, main[0]!));
    const helper: V3 = Math.abs(dir[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u = norm(cross(dir, helper));
    const v = norm(cross(dir, u));
    const ang = rng() * Math.PI * 2;
    const side: V3 = [u[0] * Math.cos(ang) + v[0] * Math.sin(ang), u[1] * Math.cos(ang) + v[1] * Math.sin(ang), u[2] * Math.cos(ang) + v[2] * Math.sin(ang)];
    const flen = total * (0.08 + rng() * 0.07);
    const d = norm([dir[0] * 0.55 + side[0] * 0.8, dir[1] * 0.55 + side[1] * 0.8, dir[2] * 0.55 + side[2] * 0.8]);
    const end: V3 = [from[0] + d[0] * flen, from[1] + d[1] * flen, from[2] + d[2] * flen];
    forks.push(generateBolt(from, end, 5 + Math.floor(rng() * 3), rng, 0.12));
  }
  return forks;
}

/**
 * Cosmic origin on a wide sphere (radius 3.8-4.5), high above and off to one SIDE of the camera. A bolt that starts
 * behind the camera would be seen end-on (a dot), so the azimuth is kept 55-120 degrees away from the camera's,
 * on a random side; the bolt then streaks across the screen into the brain.
 */
export function pickOrigin(camAzimuth: number, rng: Rng = Math.random): V3 {
  const side = rng() < 0.5 ? -1 : 1;
  const az = camAzimuth + side * (0.96 + rng() * 1.14);
  const y = 0.35 + 0.6 * rng();
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  const R = 3.8 + rng() * 0.7;
  return [Math.cos(az) * r * R, y * R, Math.sin(az) * r * R];
}

/**
 * Triangle tube around a polyline, built with parallel-transported frames (no Frenet frames, no curve
 * tangents, so jagged bolts can never collapse to zero thickness or NaN). Index count is (points-1)*radial*6,
 * so revealing the first k segments is drawRange(0, k*radial*6).
 */
export function buildTube(points: V3[], radius: number, radial = 5): { positions: number[]; indices: number[] } {
  const n = points.length;
  const positions: number[] = [];
  const indices: number[] = [];
  if (n < 2) return { positions, indices };
  const tangent = (i: number): V3 => norm(sub(points[Math.min(n - 1, i + 1)]!, points[Math.max(0, i - 1)]!));
  let nrm: V3 | null = null;
  for (let i = 0; i < n; i++) {
    const t = tangent(i);
    if (!nrm) {
      const helper: V3 = Math.abs(t[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
      nrm = norm(cross(t, helper));
    } else {
      const d = nrm[0] * t[0] + nrm[1] * t[1] + nrm[2] * t[2];
      const proj: V3 = [nrm[0] - t[0] * d, nrm[1] - t[1] * d, nrm[2] - t[2] * d];
      nrm = len(proj) > 1e-6 ? norm(proj) : nrm;
    }
    const bin = norm(cross(t, nrm));
    const p = points[i]!;
    for (let j = 0; j < radial; j++) {
      const a = (j / radial) * Math.PI * 2;
      const c = Math.cos(a) * radius;
      const sn = Math.sin(a) * radius;
      positions.push(p[0] + nrm[0] * c + bin[0] * sn, p[1] + nrm[1] * c + bin[1] * sn, p[2] + nrm[2] * c + bin[2] * sn);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * radial + j;
      const b = i * radial + ((j + 1) % radial);
      const c = (i + 1) * radial + j;
      const d = (i + 1) * radial + ((j + 1) % radial);
      indices.push(a, b, c, b, d, c);
    }
  }
  return { positions, indices };
}
