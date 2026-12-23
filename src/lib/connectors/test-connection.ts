/**
 * Test connection: runs each capability a connector was granted, as that connector, and reports what
 * happened in plain words. Writes create one test item and remove it straight away, so nothing is left
 * in the brain. The check goes through the same grant code the MCP endpoint uses.
 */
import type { Sql } from "../sql-template.ts";
import {
  effectivePermissions,
  ingestMemory,
  listAuthorizedTree,
  readBranch,
  searchBrain,
  type ConnectorDeps,
  type TreeNode,
} from "./service.ts";
import type { ConnectorPrincipal, Permission } from "./types.ts";

export type CapabilityId = "tree" | "read" | "search" | "write_direct" | "write_review" | "execute";
export type CheckStatus = "passed" | "failed" | "not_granted" | "untested";
export type CapabilityCheck = { id: CapabilityId; label: string; status: CheckStatus; detail: string };

export const TEST_TITLE = "Connection test (safe to delete)";

const LABELS: Record<CapabilityId, string> = {
  tree: "Lists the branches it may see",
  read: "Reads a branch",
  search: "Searches its branches",
  write_direct: "Saves a memory without review",
  write_review: "Suggests a memory for review",
  execute: "Runs app actions",
};

/** Plain words for the error codes the grant code returns. */
function explain(error: string): string {
  switch (error) {
    case "insufficient_scope":
      return "The grant is missing the access this check needs.";
    case "limit_reached":
      return "The free plan's memory limit is reached, so the write was skipped.";
    case "not_found":
      return "The branch it was given is no longer visible.";
    case "invalid_arguments":
      return "The check sent an argument the grant code refused.";
    default:
      return `Failed (${error}).`;
  }
}

type GrantRow = { scope_kind: string; sector_id: string | null; branch_id: string | null };

/** Picks a branch the connector can write to in this mode, or null when none is granted. */
async function writeTarget(
  sql: Sql,
  who: ConnectorPrincipal,
  mode: "write_direct" | "write_review",
  branches: TreeNode[],
): Promise<string | null> {
  const rows =
    mode === "write_direct"
      ? await sql<GrantRow>`
          select scope_kind, sector_id, branch_id from connector_grants
           where connector_id = ${who.connectorId} and user_id = ${who.userId} and revoked_at is null and can_write_direct`
      : await sql<GrantRow>`
          select scope_kind, sector_id, branch_id from connector_grants
           where connector_id = ${who.connectorId} and user_id = ${who.userId} and revoked_at is null and can_write_review`;
  const branch = rows.find((r) => r.scope_kind === "branch" && r.branch_id);
  if (branch?.branch_id) return branch.branch_id;
  const sector = rows.find((r) => r.scope_kind === "sector");
  if (sector) {
    const inSector = branches.find((b) => b.sector_id === sector.sector_id);
    if (inSector) return inSector.id;
  }
  if (rows.some((r) => r.scope_kind === "root") && branches[0]) return branches[0].id;
  return null;
}

/** Removes the test memory and everything the write linked to it. Returns true only when it is gone. */
async function removeTestMemory(deps: ConnectorDeps, userId: string, id: string): Promise<boolean> {
  try {
    await deps.transaction(async (sql) => {
      await sql`delete from memory_concepts where memory_id = ${id} and user_id = ${userId}`;
      await sql`delete from connections where source_id = ${id} and user_id = ${userId}`;
      await sql`delete from memories where id = ${id} and user_id = ${userId}`;
    });
    const left = await deps.sql<{ n: number }>`select count(*)::int as n from memories where id = ${id} and user_id = ${userId}`;
    return Number(left[0]?.n ?? 0) === 0;
  } catch {
    return false;
  }
}

/** Removes the test suggestion from the review queue. Returns true only when it is gone. */
async function removeTestReview(deps: ConnectorDeps, userId: string, id: string): Promise<boolean> {
  try {
    await deps.transaction(async (sql) => {
      await sql`delete from pending_reviews where id = ${id} and user_id = ${userId}`;
    });
    const left = await deps.sql<{ n: number }>`select count(*)::int as n from pending_reviews where id = ${id} and user_id = ${userId}`;
    return Number(left[0]?.n ?? 0) === 0;
  } catch {
    return false;
  }
}

/** Runs every capability check for one connector principal. Checks run in page order. */
export async function runConnectionTest(deps: ConnectorDeps, who: ConnectorPrincipal): Promise<CapabilityCheck[]> {
  const perms = await effectivePermissions(deps.sql, who);
  const has = (p: Permission) => perms.has(p);
  const checks: CapabilityCheck[] = [];
  const add = (id: CapabilityId, status: CheckStatus, detail: string) => checks.push({ id, label: LABELS[id], status, detail });

  const tree = has("read") ? await listAuthorizedTree(deps, who) : null;
  const branches = tree?.ok ? tree.data.branches : [];
  if (!tree) add("tree", "not_granted", "No read access is granted.");
  else if (!tree.ok) add("tree", "failed", explain(tree.error));
  else add("tree", "passed", `${branches.length} branch${branches.length === 1 ? "" : "es"} visible.`);

  if (!has("read")) add("read", "not_granted", "No read access is granted.");
  else if (!branches.length) add("read", "failed", "No branch is visible to read.");
  else {
    const res = await readBranch(deps, who, { branchId: branches[0].id, limit: 1 });
    if (res.ok) add("read", "passed", `Read "${res.data.branch.name}".`);
    else add("read", "failed", explain(res.error));
  }

  if (!has("search")) add("search", "not_granted", "No search access is granted.");
  else {
    const res = await searchBrain(deps, who, { query: "mindmeld", limit: 1 });
    if (res.ok) add("search", "passed", `Search ran and found ${res.data.memories.length} memor${res.data.memories.length === 1 ? "y" : "ies"}.`);
    else add("search", "failed", explain(res.error));
  }

  if (!has("write_direct")) add("write_direct", "not_granted", "No direct write access is granted.");
  else {
    const target = await writeTarget(deps.sql, who, "write_direct", branches);
    if (!target) add("write_direct", "failed", "No branch accepts direct saves.");
    else {
      const res = await ingestMemory(deps, who, {
        targetBranchId: target,
        kind: "memory",
        title: TEST_TITLE,
        body: "Written by Test connection and removed straight away.",
        mode: "direct",
      });
      if (!res.ok) add("write_direct", "failed", explain(res.error));
      else if (res.data.status !== "created") add("write_direct", "failed", "The write did not save directly.");
      else if (await removeTestMemory(deps, who.userId, res.data.id)) add("write_direct", "passed", "Saved a test memory and removed it.");
      else add("write_direct", "failed", `Saved a test memory, but could not remove it. Delete "${TEST_TITLE}" by hand.`);
    }
  }

  if (!has("write_review")) add("write_review", "not_granted", "No suggest access is granted.");
  else {
    const target = await writeTarget(deps.sql, who, "write_review", branches);
    if (!target) add("write_review", "failed", "No branch accepts suggestions.");
    else {
      const res = await ingestMemory(deps, who, {
        targetBranchId: target,
        kind: "memory",
        title: TEST_TITLE,
        body: "Suggested by Test connection and withdrawn straight away.",
        mode: "review",
      });
      if (!res.ok) add("write_review", "failed", explain(res.error));
      else if (res.data.status !== "pending_review") add("write_review", "failed", "The suggestion did not reach the review queue.");
      else if (await removeTestReview(deps, who.userId, res.data.review_id)) add("write_review", "passed", "Suggested a memory and withdrew it.");
      else add("write_review", "failed", `Suggested a memory, but could not withdraw it. Reject "${TEST_TITLE}" in your review queue.`);
    }
  }

  if (!has("execute")) add("execute", "not_granted", "No app access is granted.");
  else add("execute", "untested", "App actions need direct sign-in, which is not built yet. Nothing was run.");

  return checks;
}

/** Loads an active agent connector the owner controls and runs its checks. */
export async function testConnectorFor(
  deps: ConnectorDeps,
  userId: string,
  connectorId: string,
): Promise<{ ok: true; checks: CapabilityCheck[] } | { ok: false; error: string }> {
  const rows = await deps.sql<{ id: string; display_name: string; policy_version: number }>`
    select id, display_name, policy_version from connectors
     where id = ${connectorId} and user_id = ${userId} and status = 'active' and kind = 'mcp_static'
  `;
  const row = rows[0];
  if (!row) return { ok: false, error: "Connector not found or already revoked." };
  const who: ConnectorPrincipal = {
    connectorId: row.id,
    userId,
    displayName: row.display_name,
    policyVersion: Number(row.policy_version),
  };
  return { ok: true, checks: await runConnectionTest(deps, who) };
}
