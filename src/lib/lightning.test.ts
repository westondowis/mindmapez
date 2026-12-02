import assert from "node:assert/strict";
import test from "node:test";
import { buildTube, firstStrikeDelay, generateBolt, generateForks, nextStrikeDelay, pickOrigin, strikeEnvelope, STRIKE_DURATION, type V3 } from "./lightning.ts";

const seeded = (seed = 7) => () => {
  seed = (seed * 16807) % 2147483647;
  return (seed - 1) / 2147483646;
};

test("bolt keeps exact endpoints and requested segment count", () => {
  const a: V3 = [3, 3, 1];
  const b: V3 = [0.2, 0.4, 0.1];
  const p = generateBolt(a, b, 16, seeded());
  assert.equal(p.length, 17);
  assert.deepEqual(p[0], a);
  assert.deepEqual(p[16], b);
});
test("jitter is larger mid-bolt than near the ends", () => {
  const a: V3 = [0, 4, 0];
  const b: V3 = [0, 0, 0];
  const dev = (p: V3) => Math.hypot(p[0], p[2]);
  let mid = 0;
  let end = 0;
  for (let s = 1; s <= 30; s++) {
    const p = generateBolt(a, b, 18, seeded(s));
    mid += dev(p[9]!);
    end += dev(p[1]!);
  }
  assert.ok(mid > end * 2);
});
test("forks: one or two, short, each starts on the main bolt", () => {
  const main = generateBolt([2, 3, 1], [0, 0, 0], 18, seeded(3));
  for (let s = 1; s < 20; s++) {
    const f = generateForks(main, seeded(s));
    assert.ok(f.length >= 1 && f.length <= 2);
    for (const fork of f) assert.ok(main.some((m) => m[0] === fork[0]![0] && m[1] === fork[0]![1] && m[2] === fork[0]![2]));
  }
});
test("envelope: double flash then fade to zero", () => {
  assert.equal(strikeEnvelope(0), 1);
  assert.ok(strikeEnvelope(0.11) < 0.3);
  assert.ok(strikeEnvelope(0.17) > 0.7);
  assert.ok(strikeEnvelope(0.17) > strikeEnvelope(0.11));
  assert.equal(strikeEnvelope(STRIKE_DURATION), 0);
  assert.equal(strikeEnvelope(-1), 0);
});
test("scheduler ranges and origin radius", () => {
  for (let i = 0; i < 50; i++) {
    const f = firstStrikeDelay(seeded(i + 1));
    const n = nextStrikeDelay(seeded(i + 1));
    assert.ok(f >= 3000 && f < 5000);
    assert.ok(n >= 5000 && n < 25000);
    const o = pickOrigin(0.4, seeded(i + 1));
    const r = Math.hypot(...o);
    assert.ok(r >= 3.79 && r <= 4.51 && o[1] > 0);
  }
});

test("tube keeps real thickness and finite vertices on a jagged bolt", () => {
  const pts = generateBolt([3, 3, 1], [0.3, 0.2, 0.1], 16, seeded(5));
  const { positions, indices } = buildTube(pts, 0.01, 5);
  assert.equal(indices.length, 16 * 5 * 6);
  assert.ok(positions.every(Number.isFinite));
  for (let i = 0; i < pts.length; i++) {
    for (let j = 0; j < 5; j++) {
      const k = (i * 5 + j) * 3;
      const d = Math.hypot(positions[k]! - pts[i]![0], positions[k + 1]! - pts[i]![1], positions[k + 2]! - pts[i]![2]);
      assert.ok(Math.abs(d - 0.01) < 1e-9, `ring ${i} radius ${d}`);
    }
  }
});
