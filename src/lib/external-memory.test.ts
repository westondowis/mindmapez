import assert from "node:assert/strict";
import test from "node:test";
import { buildExtractorPrompt, extractExternalItems, resolveDestination, type ExtConcept, type ExtSector } from "./external-memory.ts";

const sectors: ExtSector[] = [
  { id: "frontal", anatomy: "Frontal lobe", label: "Work-Life" },
  { id: "temporal", anatomy: "Temporal lobe", label: "Memories" },
];
const concepts: ExtConcept[] = [
  { id: "c1", name: "Real-Estate", parentId: null, sectorId: "frontal" },
  { id: "c2", name: "Listings", parentId: "c1", sectorId: "frontal" },
];
const item = (p: string, extra: object = {}) => ({ title: "t", summary: "", body: "b", keyPoints: [], tags: [], suggestedSector: "", suggestedBranchPath: p, ...extra });

test("extracts fenced json with multiple items", () => {
  const txt = 'Sure!\n```json\n{"format":"mindmeld-memory","items":[{"title":"A","body":"x"},{"title":"B","summary":"y","tags":["k"]}]}\n```';
  const r = extractExternalItems(txt);
  assert.equal(r?.length, 2);
  assert.equal(r?.[1]?.body, "y");
});
test("extracts bare json and rejects plain text", () => {
  assert.equal(extractExternalItems('{"items":[{"title":"A","body":"x"}]}')?.length, 1);
  assert.equal(extractExternalItems("just some notes { not json }"), null);
});
test("prompt lists the user's sector names", () => {
  assert.match(buildExtractorPrompt(sectors), /Frontal lobe \(Work-Life\)/);
});
test("full path match -> memory", () => {
  const r = resolveDestination(item("Work-Life > Real-Estate > Listings"), sectors, concepts);
  assert.equal(r.action, "memory");
  assert.equal(r.conceptId, "c2");
});
test("new leaf under matched parent -> sub-branch", () => {
  const r = resolveDestination(item("Frontal lobe > Real-Estate > Closing"), sectors, concepts);
  assert.equal(r.action, "sub-branch");
  assert.equal(r.conceptId, "c1");
  assert.equal(r.suggestedName, "Closing");
});
test("unknown path in known sector -> branch in that sector", () => {
  const r = resolveDestination(item("Temporal lobe > Recipes"), sectors, concepts);
  assert.equal(r.action, "branch");
  assert.equal(r.sectorId, "temporal");
  assert.equal(r.suggestedName, "Recipes");
});
test("tag matching an existing branch -> memory", () => {
  const r = resolveDestination(item("", { tags: ["real-estate"] }), sectors, concepts);
  assert.equal(r.action, "memory");
  assert.equal(r.conceptId, "c1");
});
