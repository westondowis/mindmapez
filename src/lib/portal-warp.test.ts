import assert from "node:assert/strict";
import test from "node:test";
import { branchEdgeCurve, branchEdgePath, childBelowParent } from "./branch-edge.ts";
import { PORTAL_CROSSING_MS, PORTAL_TOTAL_MS, portalLabel, warpFrame } from "./portal-warp.ts";

test("edge never goes upward first and enters from above", () => {
  for (const [sx, tx, ty] of [[0, 300, 270], [0, -400, 520], [50, 50, 100]] as const) {
    const { c1, c2, straight } = branchEdgeCurve({ x: sx, y: 0 }, { x: tx, y: ty });
    assert.equal(straight, false);
    assert.ok(c1.y >= 0 && c2.y <= ty && c1.y <= c2.y);
  }
});
test("child above parent is a straight line and falls back from stored position", () => {
  assert.equal(branchEdgeCurve({ x: 0, y: 100 }, { x: 10, y: 50 }).straight, true);
  assert.match(branchEdgePath({ x: 0, y: 0 }, { x: 0, y: 10 }), /^M 0 0 L/);
  assert.equal(childBelowParent({ x: 400, y: -300 }, { x: 0, y: 0 }), false);
  assert.equal(childBelowParent({ x: 40, y: 200 }, { x: 0, y: 0 }), true);
});
test("warp crosses at 450 ms with full cover, ends at 750 ms", () => {
  assert.equal(warpFrame(0).cover, 0);
  assert.equal(warpFrame(PORTAL_CROSSING_MS - 1).crossed, false);
  assert.ok(warpFrame(PORTAL_CROSSING_MS - 1).cover > 0.95);
  assert.equal(warpFrame(PORTAL_CROSSING_MS).crossed, true);
  assert.equal(warpFrame(PORTAL_TOTAL_MS).phase, "done");
});
test("reduced motion is a 180 ms cross-fade", () => {
  assert.equal(warpFrame(90, true).crossed, true);
  assert.equal(warpFrame(180, true).phase, "done");
  assert.ok(warpFrame(89, true).cover > 0.95);
});
test("portal labels", () => {
  assert.equal(portalLabel({ inSector: true, branchId: null, parentName: null, sectorName: "Work-Life" }), "Go back to Brain Overview");
  assert.equal(portalLabel({ inSector: true, branchId: "b", parentName: null, sectorName: "Work-Life" }), "Go back to Work-Life");
  assert.equal(portalLabel({ inSector: true, branchId: "b", parentName: "Real-Estate", sectorName: "Work-Life" }), "Go back to Real-Estate");
});
