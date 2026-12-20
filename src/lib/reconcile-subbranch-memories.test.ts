import { test } from "node:test";
import assert from "node:assert/strict";
import { applyRepairPlan, planSubBranchRepair } from "./reconcile-subbranch-memories.ts";

const branches = [
  { id: "parent", parentId: null },
  { id: "subA", parentId: "parent" },
  { id: "subA1", parentId: "subA" },
];

test("a dataset stored in a sub-branch but linked to the parent moves to that sub-branch", () => {
  const plan = planSubBranchRepair(
    [{ memoryId: "m1", conceptId: "subA" }],
    [{ memoryId: "m1", conceptIds: ["parent"] }],
    branches,
  );
  assert.deepEqual(plan.moves, [{ memoryId: "m1", fromConceptIds: ["parent"], toConceptId: "subA" }]);
  assert.equal(plan.needsReview.length, 0);
});

test("a dataset in a deeper sub-branch moves to that exact branch, leaving the parent with nothing", () => {
  const links = [{ memoryId: "m2", conceptIds: ["parent", "subA"] }];
  const plan = planSubBranchRepair([{ memoryId: "m2", conceptId: "subA1" }], links, branches);
  const after = applyRepairPlan(links, plan);
  assert.deepEqual(after, [{ memoryId: "m2", conceptIds: ["subA1"] }]);
});

test("a true parent memory with no recorded provenance is never touched", () => {
  const links = [{ memoryId: "note", conceptIds: ["parent"] }];
  const plan = planSubBranchRepair([], links, branches);
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(applyRepairPlan(links, plan), links);
});

test("a recorded branch that no longer exists is reported for review, not moved", () => {
  const plan = planSubBranchRepair(
    [{ memoryId: "m3", conceptId: "deleted" }],
    [{ memoryId: "m3", conceptIds: ["parent"] }],
    branches,
  );
  assert.deepEqual(plan.moves, []);
  assert.deepEqual(plan.needsReview, [{ memoryId: "m3", reason: "recorded branch is missing" }]);
});

test("running the repair a second time is a no-op (idempotent)", () => {
  const links = [
    { memoryId: "m1", conceptIds: ["parent"] },
    { memoryId: "m2", conceptIds: ["parent", "subA"] },
  ];
  const datasets = [
    { memoryId: "m1", conceptId: "subA" },
    { memoryId: "m2", conceptId: "subA1" },
  ];
  const once = applyRepairPlan(links, planSubBranchRepair(datasets, links, branches));
  const second = planSubBranchRepair(datasets, once, branches);
  assert.equal(second.moves.length, 0);
  assert.equal(second.untouched, 2);
});
