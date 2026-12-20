/**
 * Plans the repair of legacy sub-branch memories. Pure: reads link data, writes nothing.
 *
 * Only deterministic provenance is used. A digested dataset records the branch it was saved to (concept_id).
 * If its memory is currently linked to a different branch, the plan moves it to the recorded branch.
 * Memories with no recorded provenance are never moved; they are listed for manual review.
 */

export type DatasetLink = { memoryId: string; conceptId: string | null };
export type MemoryLinks = { memoryId: string; conceptIds: string[] };
export type BranchNode = { id: string; parentId: string | null };

export type RepairPlan = {
  /** Memories whose only branch link is wrong; each becomes linked to `toConceptId` alone. */
  moves: { memoryId: string; fromConceptIds: string[]; toConceptId: string }[];
  /** Memories already correct, or with no recorded provenance and nothing to change. */
  untouched: number;
  /** Dataset memories whose recorded branch no longer exists; left in place. */
  needsReview: { memoryId: string; reason: string }[];
};

/**
 * @param datasets Recorded provenance: which branch each digested dataset was saved to.
 * @param links Current branch links for every memory.
 * @param branches Existing branches, used to confirm a recorded target still exists.
 */
export function planSubBranchRepair(datasets: DatasetLink[], links: MemoryLinks[], branches: BranchNode[]): RepairPlan {
  const exists = new Set(branches.map((b) => b.id));
  const current = new Map(links.map((l) => [l.memoryId, l.conceptIds]));
  const plan: RepairPlan = { moves: [], untouched: 0, needsReview: [] };

  for (const ds of datasets) {
    const target = ds.conceptId;
    const linked = current.get(ds.memoryId);
    if (!linked) {
      plan.needsReview.push({ memoryId: ds.memoryId, reason: "memory not found" });
      continue;
    }
    if (!target || !exists.has(target)) {
      plan.needsReview.push({ memoryId: ds.memoryId, reason: "recorded branch is missing" });
      continue;
    }
    const alreadyRight = linked.length === 1 && linked[0] === target;
    if (alreadyRight) {
      plan.untouched += 1;
      continue;
    }
    plan.moves.push({ memoryId: ds.memoryId, fromConceptIds: [...linked], toConceptId: target });
  }
  return plan;
}

/**
 * Applies a plan to an in-memory link map. Used by tests and by the apply step to show the result.
 * Running the planner on the result must produce no moves (idempotent).
 */
export function applyRepairPlan(links: MemoryLinks[], plan: RepairPlan): MemoryLinks[] {
  const next = new Map(links.map((l) => [l.memoryId, [...l.conceptIds]]));
  for (const m of plan.moves) next.set(m.memoryId, [m.toConceptId]);
  return [...next.entries()].map(([memoryId, conceptIds]) => ({ memoryId, conceptIds }));
}
