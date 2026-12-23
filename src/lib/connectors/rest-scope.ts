/**
 * Scoped reads for the REST API when the caller is an agent (a key bound to a connector).
 *
 * The REST routes use the same grant rules as the MCP endpoint, so they run the same SQL
 * function, connector_scope_paths(user, connector, permission), and the same memory rule:
 *
 *   a memory is in scope when the branch that owns it is in scope, or when it has no owner and
 *   the connector holds a Full Brain grant, or when a tag grant reaches it.
 *
 * Every query takes the user id as $1 and the connector id as $2 (search also uses $7 for the
 * connector in termHits). Branch ids in a memory's `branch_ids` are filtered to in-scope branches,
 * so an answer never names a branch the agent cannot read.
 */
import type { Sql } from "../sql-template.ts";
import { probeBranch, scopesFor } from "./scope.ts";
import { isPermission, type ConnectorPrincipal, type Permission } from "./types.ts";

export type RestBranchRow = {
  id: string;
  name: string;
  kind: string;
  parent_id: string | null;
  sector_id: string | null;
  depth: number | null;
  description: string | null;
  memory_count: number;
  created_at: string | Date;
  updated_at: string | Date;
};

export type RestMemoryRow = {
  id: string;
  title: string;
  memory_type: string;
  ai_summary: string | null;
  tags_json: string | null;
  source_url: string | null;
  snippet: string | null;
  branch_ids: string[] | null;
  created_at: string | Date;
  updated_at: string | Date;
};

function perm(p: Permission): Permission {
  // Interpolated into SQL text below, so only the fixed literals are allowed.
  if (!isPermission(p)) throw new Error("unknown permission");
  return p;
}

/** Concept ids the connector may use with permission `p`. Parameters default to $1 (user) and $2 (connector). */
export function inScopeConceptIdsSql(p: Permission, u = "$1", c = "$2"): string {
  const k = perm(p);
  return `select c2.id
      from connector_scope_paths(${u}, ${c}, '${k}') s
      join concepts c2
        on c2.user_id = ${u}
       and c2.path >= s.scope_path collate "C"
       and c2.path < s.scope_end collate "C"`;
}

/** Memory ids the connector may use with permission `p` (the owner-branch rule, plus the unowned and tag rules). */
export function inScopeMemoryIdsSql(p: Permission, u = "$1", c = "$2"): string {
  const k = perm(p);
  return `select m2.id
      from memories m2
     where m2.user_id = ${u}
       and (
         m2.owner_branch_id in (${inScopeConceptIdsSql(p, u, c)})
         or (m2.owner_branch_id is null and exists (
               select 1 from connector_scope_paths(${u}, ${c}, '${k}') r where r.scope_kind = 'root'))
         or m2.id in (select connector_tag_memory_ids(${u}, ${c}, '${k}')))`;
}

const BRANCH_SELECT = `c.id, c.name, c.kind, c.parent_id, c.sector_id, c.depth, c.description, c.created_at, c.updated_at,
  (select count(*)::int from memories m where m.user_id = c.user_id and m.owner_branch_id = c.id) as memory_count`;

const MEMORY_SELECT = `m.id, m.title, m.memory_type, m.ai_summary, m.tags_json, m.source_url, m.created_at, m.updated_at,
  left(coalesce(nullif(m.ai_summary, ''), m.body), 280) as snippet,
  coalesce((select array_agg(mc.concept_id order by mc.concept_id) from memory_concepts mc
             where mc.memory_id = m.id and mc.user_id = m.user_id
               and mc.concept_id in (${inScopeConceptIdsSql("read")})), '{}'::text[]) as branch_ids`;

/** Every branch the connector may read, in path order. */
export async function restBranchList(sql: Sql, who: ConnectorPrincipal): Promise<RestBranchRow[]> {
  return sql.query<RestBranchRow>(
    `select ${BRANCH_SELECT}
       from concepts c
      where c.user_id = $1
        and c.id in (${inScopeConceptIdsSql("read")})
      order by c.path nulls last, lower(c.name), c.id`,
    [who.userId, who.connectorId],
  );
}

/**
 * One branch the connector may read, or null when it is missing or outside the grant. The probe is
 * the same one the MCP tools use, so an ungranted id and a missing id look identical to the caller.
 */
export async function restBranchDetail(
  sql: Sql,
  who: ConnectorPrincipal,
  branchId: string,
): Promise<{ row: RestBranchRow; grantId: string; path: string } | null> {
  const probe = await probeBranch(sql, who, branchId, "read");
  if (!probe) return null;
  const rows = await sql.query<RestBranchRow>(`select ${BRANCH_SELECT} from concepts c where c.user_id = $1 and c.id = $2`, [
    who.userId,
    branchId,
  ]);
  const row = rows[0];
  if (!row) return null;
  return { row, grantId: probe.grant_id, path: probe.path };
}

/** In-scope children of one branch, by name. The caller has already probed the parent. */
export async function restChildBranches(sql: Sql, who: ConnectorPrincipal, parentId: string): Promise<RestBranchRow[]> {
  return sql.query<RestBranchRow>(
    `select ${BRANCH_SELECT}
       from concepts c
      where c.user_id = $1
        and c.parent_id = $3
        and c.id in (${inScopeConceptIdsSql("read")})
      order by lower(c.name), c.id`,
    [who.userId, who.connectorId, parentId],
  );
}

/** Memories owned by one already-probed branch, newest first. */
export async function restBranchMemories(
  sql: Sql,
  who: ConnectorPrincipal,
  ownerBranchId: string,
  limit: number,
): Promise<RestMemoryRow[]> {
  return sql.query<RestMemoryRow>(
    `select ${MEMORY_SELECT}
       from memories m
      where m.user_id = $1
        and m.owner_branch_id = $3
        and m.owner_branch_id in (${inScopeConceptIdsSql("read")})
      order by m.created_at desc, m.id
      limit $4`,
    [who.userId, who.connectorId, ownerBranchId, limit],
  );
}

/** Memories by id, returned only when the connector may search them. Order follows the ids. */
export async function restMemoriesByIds(sql: Sql, who: ConnectorPrincipal, ids: string[]): Promise<RestMemoryRow[]> {
  if (!ids.length) return [];
  return sql.query<RestMemoryRow>(
    `select ${MEMORY_SELECT}
       from memories m
      where m.user_id = $1
        and m.id = any($3::text[])
        and m.id in (${inScopeMemoryIdsSql("search")})`,
    [who.userId, who.connectorId, ids],
  );
}

/** The subset of `ids` the connector may search. Used to gate dataset-row matches in tiered search. */
export async function searchableMemoryIds(sql: Sql, userId: string, connectorId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await sql.query<{ id: string }>(
    `select m.id from memories m
      where m.user_id = $1 and m.id = any($3::text[]) and m.id in (${inScopeMemoryIdsSql("search")})`,
    [userId, connectorId, ids],
  );
  return new Set(rows.map((r) => r.id));
}

/** Whether the connector holds any grant with permission `p`. Used for explicit 403s before a search. */
export async function hasAnyGrant(sql: Sql, who: ConnectorPrincipal, p: Permission): Promise<boolean> {
  return (await scopesFor(sql, who, p)).length > 0;
}

/** Whether the connector holds a root (whole-brain) grant with permission `p`. */
export async function hasRootGrant(sql: Sql, who: ConnectorPrincipal, p: Permission): Promise<boolean> {
  return (await scopesFor(sql, who, p)).some((g) => g.scope_kind === "root");
}
