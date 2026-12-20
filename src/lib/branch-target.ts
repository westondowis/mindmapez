/**
 * Which branch a saved memory is paired to. One rule for every save path (single memory, batch, dataset):
 * an explicit branch chosen by the user is used exactly, by stable id. It is never promoted to a parent,
 * and never re-resolved by name. Only when no branch was chosen does the app file the memory itself.
 */

export type LinkTarget = { id?: string; name: string; kind: string };

/**
 * The branch a save should pin to. A guide's branch wins over the quick-add target; null means "let the app file it".
 * @param guideConceptId Branch from a guided capture, if any.
 * @param targetConceptId Branch being viewed when the user quick-adds, or null at sector level.
 */
export function saveConceptId(guideConceptId: string | null | undefined, targetConceptId: string | null | undefined): string | null {
  return guideConceptId || targetConceptId || null;
}

/**
 * The concepts a memory is linked to on the server.
 * - An explicit branch id: link only that branch if it exists for this user. If it does not exist, link nothing.
 *   It never falls back to automatic filing, which could pick a same-named or parent branch.
 * - No explicit branch: use the automatic filing result.
 * @param conceptId Explicit branch id from the request, or null/undefined.
 * @param pinned The explicit branch row when it exists for this user, else null.
 * @param organized Automatic filing result.
 */
export function linkTargetsFor(
  conceptId: string | null | undefined,
  pinned: { id: string; name: string; kind: string } | null,
  organized: LinkTarget[],
): LinkTarget[] {
  if (!conceptId) return organized;
  return pinned ? [{ id: pinned.id, name: pinned.name, kind: pinned.kind }] : [];
}
