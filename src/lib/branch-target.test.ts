import { test } from "node:test";
import assert from "node:assert/strict";
import { linkTargetsFor, saveConceptId } from "./branch-target.ts";

const parent = { id: "parent", name: "Parent Branch", kind: "category" };
const subA = { id: "sub-a", name: "Sub-Branch A", kind: "category" };
const subA1 = { id: "sub-a1", name: "Sub-Branch A1", kind: "category" };
const autoFiled = [{ name: "Parent Branch", kind: "category" }];

test("a file stored in a sub-branch pins only to that sub-branch", () => {
  assert.deepEqual(linkTargetsFor(subA.id, subA, autoFiled), [subA]);
});

test("a file in a deeper sub-branch pins only to that branch, never its ancestors", () => {
  const out = linkTargetsFor(subA1.id, subA1, autoFiled);
  assert.deepEqual(out, [subA1]);
  assert.equal(out.some((t) => t.id === parent.id || t.id === subA.id), false);
});

test("a file stored directly in the parent still pins to the parent", () => {
  assert.deepEqual(linkTargetsFor(parent.id, parent, autoFiled), [parent]);
});

test("an explicit branch that is missing links nothing, instead of falling back by name", () => {
  assert.deepEqual(linkTargetsFor("gone", null, autoFiled), []);
});

test("with no branch chosen, the app's automatic filing is used", () => {
  assert.deepEqual(linkTargetsFor(null, null, autoFiled), autoFiled);
  assert.deepEqual(linkTargetsFor(undefined, null, autoFiled), autoFiled);
});

test("a guided branch beats the quick-add target, and sector level (no branch) stays unpinned", () => {
  assert.equal(saveConceptId("guide-branch", "sub-a"), "guide-branch");
  assert.equal(saveConceptId(null, "sub-a"), "sub-a");
  assert.equal(saveConceptId(undefined, null), null);
  assert.equal(saveConceptId("", ""), null);
});
