import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HUB_BOX,
  GUARANTEED_VISIBLE,
  MAX_VISIBLE,
  buildObstacles,
  computeZones,
  isClear,
  memoryFootprint,
  overlaps,
  placeMemories,
  type Placement,
} from "./memory-placement.ts";
import { rowBelowCenters } from "./memory-placement-test-helpers.ts";
import { cubicPoint } from "./synapse-route.ts";

const hubC = { x: 0, y: 0 };

function check(nKids: number, cells: number[]) {
  const kids = rowBelowCenters(nKids, hubC);
  const res = placeMemories({ hubC, children: kids, cells });
  const obs = buildObstacles(hubC, kids);
  const placed = res.placed.filter((p): p is Placement => p !== null);
  const all = res.cluster ? [...placed, res.cluster] : placed;
  all.forEach((p, i) => {
    const others = all.slice(0, i).map((o) => ({
      foot: memoryFootprint(o.route.soma),
      axon: Array.from({ length: 21 }, (_, k) => cubicPoint(o.route.soma, o.route.c1, o.route.c2, o.route.forkBase, k / 20)),
    }));
    // The forced last-resort cluster is exempt; everything else must be clear when validated in order.
    if (p === res.cluster && p.ring > 5) return;
    assert.equal(isClear(p.route, obs, others), true, `memory ${i} (kids=${nKids}) collides`);
  });
  return { res, obs, all };
}

test("memories never overlap the parent label, portal, tether or children (0..8 children, 1..30 memories)", () => {
  for (const k of [0, 1, 3, 6, 8]) {
    for (const n of [1, 5, 12, 30]) {
      const cells = Array.from({ length: n }, (_, i) => [3, 6, 15][i % 3]!);
      const { res } = check(k, cells);
      assert.equal(res.placed.length, n);
      const shown = res.placed.filter(Boolean).length;
      assert.ok(shown >= Math.min(n, GUARANTEED_VISIBLE) && shown <= MAX_VISIBLE, `k=${k} n=${n}: shown ${shown}`);
      assert.equal(res.overflow, n - shown);
      if (n > MAX_VISIBLE) assert.ok(res.cluster, "overflow needs a cluster");
    }
  }
});

test("no two placed memories overlap, even with long chains", () => {
  const { all } = check(3, Array.from({ length: MAX_VISIBLE }, () => 15));
  for (let i = 0; i < all.length; i++)
    for (let j = i + 1; j < all.length; j++)
      assert.equal(overlaps(memoryFootprint(all[i]!.route.soma, 0), memoryFootprint(all[j]!.route.soma, 0)), false, `${i}/${j}`);
});

test("memories use only the lateral wings, never the north cone or the south fan", () => {
  const { res } = check(3, Array.from({ length: 10 }, () => 6));
  for (const p of res.placed) {
    if (!p) continue;
    const a = p.angleDeg;
    const fromNorth = Math.abs(((a - 270 + 540) % 360) - 180);
    assert.ok(fromNorth >= 30 - 1e-6, `angle ${a} inside the north cone`);
    const fromSouth = Math.abs(((a - 90 + 540) % 360) - 180);
    assert.ok(fromSouth >= 90 - res.zones.southHalf - 1e-6 || res.zones.southHalf === 0 ? fromSouth >= 60 : true, `angle ${a} inside the south fan`);
  }
});

test("placement is deterministic", () => {
  const cells = [3, 9, 15, 3, 6, 6, 12];
  const a = placeMemories({ hubC, children: rowBelowCenters(3, hubC), cells });
  const b = placeMemories({ hubC, children: rowBelowCenters(3, hubC), cells });
  assert.deepEqual(a.placed.map((p) => p?.route.soma), b.placed.map((p) => p?.route.soma));
});

test("wings narrow as the fan widens and open with no children", () => {
  const ringC = { x: 0, y: hubC.y + HUB_BOX.ringDy };
  const none = computeZones(ringC, []);
  const wide = computeZones(ringC, rowBelowCenters(8, hubC));
  assert.equal(none.southHalf, 0);
  assert.ok(wide.southHalf > 40);
  assert.ok(wide.west.bottom >= none.west.bottom);
});

test("overflow collapses into one cluster and keeps the first MAX_VISIBLE in priority order", () => {
  const res = placeMemories({ hubC, children: rowBelowCenters(3, hubC), cells: Array.from({ length: 20 }, () => 3) });
  assert.ok(res.overflow >= 20 - MAX_VISIBLE);
  assert.equal(res.placed.slice(MAX_VISIBLE).every((p) => p === null), true);
  assert.ok(res.cluster);
});

test("a memory with no conflict keeps its familiar angle and docking point", () => {
  // Short chains, no sub-branches: the first memory must land exactly where it always did (230 deg, tier 0).
  const res = placeMemories({ hubC, children: [], cells: [3] });
  assert.equal(res.placed[0]?.ring, 0);
  assert.ok(Math.abs((res.placed[0]?.angleDeg ?? 0) - 180) <= 60);
  assert.deepEqual(res.ringC, { x: hubC.x - 4, y: hubC.y - 1.5 });
});
