/**
 * Test connection: runs each capability a connector was granted, as that connector, and reports what
 * happened in plain words. Every check runs inside one database transaction that is always rolled back,
 * so the test writes are never kept, even when a later check fails. The checks go through the same
 * grant code the MCP endpoint uses, and their audit rows roll back with them.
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

/** Thrown inside the probe transaction so that every write it made is rolled back. */
class ProbeRollback extends Error {
  constructor() {
    super("test connection: roll back the probe");
    this.name = "ProbeRollback";
  }
}

/** Runs every capability check against `deps`. The caller decides whether the writes are kept. */
async function runChecks(deps: ConnectorDeps, who: ConnectorPrincipal): Promise<CapabilityCheck[]> {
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
        body: "Written by Test connection. It is rolled back, so nothing is kept.",
        mode: "direct",
      });
      if (!res.ok) add("write_direct", "failed", explain(res.error));
      else if (res.data.status !== "created") add("write_direct", "failed", "The write did not save directly.");
      else add("write_direct", "passed", "Saved a test memory. It was rolled back, so nothing is kept.");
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
        body: "Suggested by Test connection. It is rolled back, so nothing is kept.",
        mode: "review",
      });
      if (!res.ok) add("write_review", "failed", explain(res.error));
      else if (res.data.status !== "pending_review") add("write_review", "failed", "The suggestion did not reach the review queue.");
      else add("write_review", "passed", "Suggested a memory. It was rolled back, so nothing is kept.");
    }
  }

  if (!has("execute")) add("execute", "not_granted", "No app access is granted.");
  else add("execute", "untested", "App actions need direct sign-in, which is not built yet. Nothing was run.");

  return checks;
}

/**
 * Runs every check for one connector principal inside a transaction that is always rolled back.
 * Nothing the checks write survives, whatever they report.
 */
export async function runConnectionTest(deps: ConnectorDeps, who: ConnectorPrincipal): Promise<CapabilityCheck[]> {
  const out: { checks: CapabilityCheck[] } = { checks: [] };
  try {
    await deps.transaction(async (tx) => {
      const probe: ConnectorDeps = { sql: tx, transaction: async (fn) => fn(tx), rls: deps.rls };
      out.checks = await runChecks(probe, who);
      throw new ProbeRollback();
    });
  } catch (err) {
    if (!(err instanceof ProbeRollback)) throw err;
  }
  return out.checks;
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
