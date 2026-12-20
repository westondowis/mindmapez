/**
 * Pure rules for the branch cleanup review. A branch is a removal candidate only when every memory linked to it
 * was filed there automatically, nothing was filed by hand, and it has no sub-branches. Removing a branch only
 * unlinks its memories; the memories themselves are kept.
 */

export type BranchRow = {
  id: string;
  name: string;
  /** Memory links to this branch that came from automatic filing ("auto:" reason). */
  autoLinks: number;
  /** All memory links to this branch. */
  allLinks: number;
  /** Direct sub-branches. */
  childCount: number;
};

/** A branch qualifies when all of its memory links are automatic, it has at least one, and it has no sub-branches. */
export function isAutoOnlyBranch(row: BranchRow): boolean {
  return row.autoLinks > 0 && row.autoLinks >= row.allLinks && row.childCount === 0;
}

/** Candidates for the review, sorted by name. */
export function removalCandidates(rows: readonly BranchRow[]): BranchRow[] {
  return rows.filter(isAutoOnlyBranch).sort((a, b) => a.name.localeCompare(b.name));
}
