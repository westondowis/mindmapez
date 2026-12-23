/**
 * The access rules the Helpers and connectors page shows people before they grant anything.
 * Pure, so the warning and the confirm rule can be tested without the database or the browser.
 */
import { PERMISSION_LABELS, PERMISSIONS, type PermissionFlags, type ScopeKind } from "./types.ts";

export type AccessGrant = { scopeKind: ScopeKind; permissions: PermissionFlags };

/** A grant that reaches the whole brain (every branch, now and later) with at least one capability. */
export function isWholeBrainGrant(g: AccessGrant): boolean {
  return g.scopeKind === "root" && PERMISSIONS.some((p) => g.permissions[p]);
}

/**
 * Full access: the whole brain plus a way to change it or act outside it. Saving these needs an
 * explicit confirmation. Scoped grants (one branch, one main branch) never count as full access.
 */
export function isFullAccess(grants: readonly AccessGrant[]): boolean {
  return grants.some((g) => isWholeBrainGrant(g) && (g.permissions.write_review || g.permissions.write_direct || g.permissions.execute));
}

/** The capabilities a grant allows, in plain words, in the order the page shows them. */
export function grantedCapabilities(g: AccessGrant): string[] {
  return PERMISSIONS.filter((p) => g.permissions[p]).map((p) => PERMISSION_LABELS[p].label.toLowerCase());
}
