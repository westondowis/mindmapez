/**
 * /api/v1/* for external agents (GrokBot, Hermes, ChatGPT Actions, MCP bridges).
 *
 *   GET  /api/v1/openapi.json     public          OpenAPI 3.1 document
 *   POST /api/v1/ingest           brain:write     save a note, thought or link (direct or into the review queue)
 *   GET  /api/v1/search           brain:read      tag-first tiered search
 *   GET  /api/v1/branches         brain:read      every branch the agent may read, with its memory count
 *   GET  /api/v1/branches/{id}    brain:read      one branch, its children and its memories
 *
 * Every API key belongs to one agent (a connector). For an agent key, the agent's grants decide every
 * answer and every write: the same rules and SQL the MCP endpoint uses (src/lib/connectors/rest-scope.ts).
 * A branch outside the grant answers 403, whether or not it exists, and listings and search never name
 * a branch or memory the agent cannot read. The owner's signed-in session is not an agent and keeps
 * access to the whole brain.
 *
 * One dispatcher, dependency-injected (database, transaction runner, session resolver, memory pipeline,
 * link extractor), so node --test drives the exact request -> response path the route uses.
 */
import * as z from "zod";
import type { Sql, TxRunner } from "../sql-template.ts";
import { normalizeSectorId } from "../brain.ts";
import { tieredSearch } from "../search-tiers.ts";
import { ingestMemory, recordAudit, type ToolError } from "../connectors/service.ts";
import { probeBranch } from "../connectors/scope.ts";
import {
  hasAnyGrant,
  hasRootGrant,
  restBranchDetail,
  restBranchList,
  restBranchMemories,
  restChildBranches,
  restMemoriesByIds,
  type RestBranchRow,
  type RestMemoryRow,
} from "../connectors/rest-scope.ts";
import type { ConnectorPrincipal } from "../connectors/types.ts";
import { hasScope, resolveAgentOrSessionUser, type AgentAuth, type SessionResolver } from "./auth.ts";
import {
  describeIssues,
  errorResponse,
  HttpError,
  isScriptedCrossSite,
  json,
  preflight,
  readJsonBody,
  withCors,
} from "./http.ts";
import type { ApiScope } from "./keys.ts";
import { buildOpenApiDocument } from "./openapi.ts";

export const V1_PREFIX = "/api/v1/";
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
export const BRANCH_MEMORIES_DEFAULT_LIMIT = 50;
export const BRANCH_MEMORIES_MAX_LIMIT = 200;
export const MAX_INGEST_TEXT = 400_000;
export const INGEST_MEMORY_TYPES = ["text", "thought", "reflection", "link"] as const;
export type IngestMemoryType = (typeof INGEST_MEMORY_TYPES)[number];

/** The subset of the app's CreateMemoryInput the v1 ingest fills. */
export type PipelineInput = {
  title?: string;
  body: string;
  memoryType: IngestMemoryType;
  tags?: string[];
  conceptId?: string | null;
  sourceUrl?: string | null;
  sourceKind?: string | null;
  transcript?: string | null;
};

export type PipelineResult = { ok: true; memory: { id: string } } | { ok: false; error: string };

export type ExtractedPage = { url: string; title: string; body: string; sourceKind: string; transcript: string | null };

export type V1Deps = {
  sql: Sql;
  /** Runs one transaction. The agent review path uses it, as the MCP endpoint does. */
  transaction: TxRunner;
  getSessionUserId: SessionResolver;
  /** The app's memory pipeline (createMemoryForUser in production). */
  createMemory: (sql: Sql, userId: string, input: PipelineInput) => Promise<PipelineResult>;
  /** Public-URL extractor (extractPublicLink in production); throws on unreachable/blocked URLs. */
  extractLink: (url: string) => Promise<ExtractedPage>;
  /** Absolute server URL written into the OpenAPI document. */
  publicUrl: string;
};

// ---------------------------------------------------------------------------
// Public response shapes (mirrored in openapi.ts)
// ---------------------------------------------------------------------------

export type ApiMemory = {
  id: string;
  title: string;
  snippet: string;
  summary: string | null;
  tags: string[];
  memoryType: string;
  sourceUrl: string | null;
  branchIds: string[];
  createdAt: string;
  updatedAt: string;
};

export type ApiSearchHit = ApiMemory & { score: number; tier: 1 | 2 | 3 | 4; matchedVia: string };

export type ApiBranch = {
  id: string;
  name: string;
  kind: string;
  parentId: string | null;
  sectorId: string | null;
  depth: number | null;
  description: string;
  memoryCount: number;
  createdAt: string;
  updatedAt: string;
};

type MemoryApiRow = {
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

type BranchApiRow = {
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

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

function toApiMemory(row: MemoryApiRow): ApiMemory {
  return {
    id: row.id,
    title: row.title,
    snippet: row.snippet ?? "",
    summary: row.ai_summary,
    tags: parseTags(row.tags_json),
    memoryType: row.memory_type,
    sourceUrl: row.source_url,
    branchIds: row.branch_ids ?? [],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toApiBranch(row: BranchApiRow): ApiBranch {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    parentId: row.parent_id,
    sectorId: normalizeSectorId(row.sector_id),
    depth: row.depth == null ? null : Number(row.depth),
    description: row.description ?? "",
    memoryCount: Number(row.memory_count) || 0,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const MEMORY_COLUMNS = `m.id, m.title, m.memory_type, m.ai_summary, m.tags_json, m.source_url, m.created_at, m.updated_at,
  left(coalesce(nullif(m.ai_summary, ''), m.body), 280) as snippet,
  coalesce((select array_agg(mc.concept_id order by mc.concept_id) from memory_concepts mc
             where mc.memory_id = m.id and mc.user_id = m.user_id), '{}'::text[]) as branch_ids`;

const BRANCH_COLUMNS = `c.id, c.name, c.kind, c.parent_id, c.sector_id, c.depth, c.description, c.created_at, c.updated_at,
  (select count(*)::int from memory_concepts mc where mc.concept_id = c.id and mc.user_id = c.user_id) as memory_count`;

/** Memories by id, in the order given, owner-scoped. Owner session only; agents use restMemoriesByIds. */
async function memoriesByIds(sql: Sql, userId: string, ids: string[]): Promise<Map<string, ApiMemory>> {
  if (!ids.length) return new Map();
  const rows = await sql.query<MemoryApiRow>(
    `select ${MEMORY_COLUMNS} from memories m where m.user_id = $1 and m.id = any($2::text[])`,
    [userId, ids],
  );
  return new Map(rows.map((r) => [r.id, toApiMemory(r)]));
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const tagSchema = z.string().trim().min(1).max(40);

export const ingestSchema = z
  .object({
    text: z.string().max(MAX_INGEST_TEXT).optional(),
    content: z.string().max(MAX_INGEST_TEXT).optional(),
    url: z
      .string()
      .trim()
      .max(2048)
      .regex(/^https?:\/\/\S+$/i, "must be an http(s) URL")
      .optional(),
    title: z.string().trim().max(300).optional(),
    tags: z.array(tagSchema).max(12).optional(),
    branchId: z.string().trim().min(1).max(100).optional(),
    memoryType: z.enum(INGEST_MEMORY_TYPES).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.text?.trim() || v.content?.trim() || v.url), {
    message: "Provide text, content or url.",
  })
  .refine((v) => !(v.text?.trim() && v.content?.trim()), { message: "Send text or content, not both." });

export type IngestBody = z.infer<typeof ingestSchema>;

function parseIntParam(value: string | null, name: string, fallback: number, min: number, max: number): number {
  if (value == null || value === "") return fallback;
  if (!/^\d+$/.test(value)) throw new HttpError(422, "invalid_request", `${name} must be a positive integer.`);
  return Math.min(Math.max(Number(value), min), max);
}

function parseBoolParam(value: string | null, name: string): boolean {
  if (value == null || value === "" || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  throw new HttpError(422, "invalid_request", `${name} must be true or false.`);
}

function parseIngestBody(raw: unknown): IngestBody {
  const parsed = ingestSchema.safeParse(raw);
  if (!parsed.success) throw new HttpError(422, "invalid_request", describeIssues(parsed.error.issues));
  return parsed.data;
}

/** The memory pipeline input for a note (text) or a public link (url, read first). */
async function pipelineInput(deps: V1Deps, body: IngestBody): Promise<PipelineInput> {
  const text = (body.text ?? body.content ?? "").trim();
  if (text) {
    return {
      title: body.title || undefined,
      body: text,
      memoryType: body.memoryType ?? (body.url ? "link" : "text"),
      sourceUrl: body.url ?? null,
      sourceKind: body.url ? "other" : null,
    };
  }
  let page: ExtractedPage;
  try {
    page = await deps.extractLink(body.url!);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "the page could not be read";
    throw new HttpError(422, "invalid_request", `Could not read url: ${reason.slice(0, 200)}`);
  }
  return {
    title: body.title || page.title || undefined,
    body: page.body.trim() || page.title || page.url,
    memoryType: body.memoryType ?? "link",
    sourceUrl: page.url,
    sourceKind: page.sourceKind,
    transcript: page.transcript,
  };
}

/** Maps a failed MCP-side write to the REST status it should answer with. */
function agentWriteError(err: ToolError): HttpError {
  switch (err.error) {
    case "insufficient_scope":
      return new HttpError(403, "insufficient_scope", `This agent lacks the ${err.required} grant for that.`);
    case "limit_reached":
      return new HttpError(403, "plan_limit", err.message);
    case "invalid_arguments":
      return new HttpError(422, "invalid_request", err.message);
    default:
      return new HttpError(403, "outside_grant", "This agent's grants do not include that branch.");
  }
}

// ---------------------------------------------------------------------------
// Handlers: owner session (the signed-in account, not an agent)
// ---------------------------------------------------------------------------

async function ingestAsOwner(request: Request, auth: AgentAuth, deps: V1Deps): Promise<Response> {
  const body = parseIngestBody(await readJsonBody(request));
  const { sql } = deps;
  if (body.branchId) {
    const owned = await sql<{ id: string }>`select id from concepts where id = ${body.branchId} and user_id = ${auth.userId}`;
    if (!owned[0]) throw new HttpError(404, "not_found", "Branch not found.");
  }
  const input = await pipelineInput(deps, body);
  if (body.tags?.length) input.tags = body.tags;
  if (body.branchId) input.conceptId = body.branchId;

  const result = await deps.createMemory(sql, auth.userId, input);
  if (!result.ok) {
    if (/limit/i.test(result.error)) throw new HttpError(403, "plan_limit", result.error);
    console.error("[api/v1] ingest pipeline failed:", result.error);
    throw new HttpError(500, "server_error", "Could not save the memory.");
  }
  const memory = (await memoriesByIds(sql, auth.userId, [result.memory.id])).get(result.memory.id);
  if (!memory) throw new HttpError(500, "server_error", "The memory was saved but could not be read back.");
  return json({ memory }, 201, { location: `/memory/${encodeURIComponent(memory.id)}` });
}

/** Ranked memory ids joined to their memories, keeping rank order. Ids missing from `byId` are dropped. */
function rankedHits(
  ranked: { memoryId: string; score: number; tier: 1 | 2 | 3 | 4; via: string }[],
  byId: Map<string, ApiMemory>,
): ApiSearchHit[] {
  const results: ApiSearchHit[] = [];
  for (const r of ranked) {
    const m = byId.get(r.memoryId);
    if (m) results.push({ ...m, score: r.score, tier: r.tier, matchedVia: r.via });
  }
  return results;
}

function searchJson(q: string, limit: number, deep: boolean, results: ApiSearchHit[]): Response {
  return json({ query: q, limit, deep, count: results.length, results });
}

async function listBranchesAsOwner(_request: Request, auth: AgentAuth, deps: V1Deps): Promise<Response> {
  const rows = await deps.sql.query<BranchApiRow>(
    `select ${BRANCH_COLUMNS} from concepts c where c.user_id = $1 order by c.path nulls last, lower(c.name), c.id`,
    [auth.userId],
  );
  const branches = rows.map(toApiBranch);
  return json({ count: branches.length, branches });
}

async function getBranchAsOwner(request: Request, auth: AgentAuth, deps: V1Deps, id: string): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const limit = parseIntParam(params.get("limit"), "limit", BRANCH_MEMORIES_DEFAULT_LIMIT, 1, BRANCH_MEMORIES_MAX_LIMIT);
  const { sql } = deps;
  const rows = await sql.query<BranchApiRow>(`select ${BRANCH_COLUMNS} from concepts c where c.id = $1 and c.user_id = $2`, [
    id,
    auth.userId,
  ]);
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found", "Branch not found.");
  const children = await sql.query<BranchApiRow>(
    `select ${BRANCH_COLUMNS} from concepts c where c.parent_id = $1 and c.user_id = $2 order by lower(c.name), c.id`,
    [id, auth.userId],
  );
  const memoryRows = await sql.query<MemoryApiRow>(
    `select ${MEMORY_COLUMNS}
       from memories m
       join memory_concepts link on link.memory_id = m.id and link.user_id = m.user_id
      where m.user_id = $1 and link.concept_id = $2
      order by m.created_at desc, m.id
      limit $3`,
    [auth.userId, id, limit],
  );
  return json({
    branch: toApiBranch(row),
    children: children.map(toApiBranch),
    memories: memoryRows.map(toApiMemory),
    limit,
  });
}

// ---------------------------------------------------------------------------
// Handlers: agent keys (every answer bounded by the agent's grants)
// ---------------------------------------------------------------------------

/** Where a write lands. A direct write needs write_direct; a review write needs write_review. */
type WriteTarget =
  | { mode: "direct"; conceptId: string | null; grantId: string | null }
  | { mode: "review"; branchId: string; grantId: string };

async function writeTargetFor(deps: V1Deps, who: ConnectorPrincipal, branchId: string | undefined): Promise<WriteTarget> {
  const { sql } = deps;
  if (branchId) {
    const direct = await probeBranch(sql, who, branchId, "write_direct");
    if (direct) return { mode: "direct", conceptId: direct.id, grantId: direct.grant_id };
    const review = await probeBranch(sql, who, branchId, "write_review");
    if (review) return { mode: "review", branchId: review.id, grantId: review.grant_id };
    await recordAudit(sql, who, {
      action: "write_direct",
      status: "denied",
      toolName: "rest:ingest",
      targetBranchId: branchId,
      detail: {},
    });
    throw new HttpError(403, "outside_grant", "This agent's grants do not allow writing to that branch.");
  }
  // No branch named: only a whole-brain direct grant can file a memory without one.
  if (await hasRootGrant(sql, who, "write_direct")) return { mode: "direct", conceptId: null, grantId: null };
  throw new HttpError(422, "invalid_request", "Send branchId. This agent files memories into a branch it is granted.");
}

async function ingestAsAgent(request: Request, who: ConnectorPrincipal, deps: V1Deps): Promise<Response> {
  const body = parseIngestBody(await readJsonBody(request));
  const { sql } = deps;
  if (!(await hasAnyGrant(sql, who, "write_direct")) && !(await hasAnyGrant(sql, who, "write_review"))) {
    await recordAudit(sql, who, { action: "write_direct", status: "denied", toolName: "rest:ingest", detail: { reason: "no write grant" } });
    throw new HttpError(403, "insufficient_scope", "This agent has no write grant.");
  }
  const target = await writeTargetFor(deps, who, body.branchId);
  const input = await pipelineInput(deps, body);
  if (body.tags?.length) input.tags = body.tags;

  if (target.mode === "direct") {
    input.conceptId = target.conceptId;
    const result = await deps.createMemory(sql, who.userId, input);
    if (!result.ok) {
      if (/limit/i.test(result.error)) throw new HttpError(403, "plan_limit", result.error);
      console.error("[api/v1] agent ingest pipeline failed:", result.error);
      throw new HttpError(500, "server_error", "Could not save the memory.");
    }
    // The memory belongs to the branch the agent filed it under, the same owner the MCP insert records.
    // Without it the agent could not find its own memory again, and scoped reads would treat it as unowned.
    if (target.conceptId) {
      await sql`update memories set owner_branch_id = ${target.conceptId} where id = ${result.memory.id} and user_id = ${who.userId}`;
    }
    await recordAudit(sql, who, {
      action: "write_direct",
      status: "allowed",
      toolName: "rest:ingest",
      grantId: target.grantId,
      targetBranchId: target.conceptId,
      detail: { memoryId: result.memory.id },
    });
    // Return the full Memory shape the spec promises. Only the branch this write filed it under is named,
    // so the response never lists a branch outside the grant.
    const saved = (await memoriesByIds(sql, who.userId, [result.memory.id])).get(result.memory.id);
    if (!saved) throw new HttpError(500, "server_error", "Could not read back the saved memory.");
    const memory: ApiMemory = { ...saved, branchIds: target.conceptId ? [target.conceptId] : [] };
    return json({ memory }, 201, { location: `/memory/${encodeURIComponent(memory.id)}` });
  }

  // Review: the memory waits in the owner's review queue, exactly as the MCP ingest does.
  const title = (input.title ?? "").trim() || input.body.trim().slice(0, 80) || "Untitled";
  const outcome = await ingestMemory({ sql, transaction: deps.transaction }, who, {
    targetBranchId: target.branchId,
    kind: "memory",
    title,
    body: input.body,
    tags: input.tags,
    sourceUrl: input.sourceUrl ?? undefined,
    mode: "review",
  });
  if (!outcome.ok) throw agentWriteError(outcome);
  if (outcome.data.status !== "pending_review") throw new HttpError(500, "server_error", "The review queue did not confirm the save.");
  return json({ status: "pending_review", reviewId: outcome.data.review_id }, 202);
}

async function searchAsAgent(who: ConnectorPrincipal, q: string, limit: number, deep: boolean, deps: V1Deps): Promise<Response> {
  const { sql } = deps;
  if (!(await hasAnyGrant(sql, who, "search"))) {
    await recordAudit(sql, who, { action: "search", status: "denied", toolName: "rest:search", detail: { reason: "no search grant" } });
    throw new HttpError(403, "insufficient_scope", "This agent has no search grant.");
  }
  const ranked = await tieredSearch(sql, who.userId, q, { limit, deep, connectorId: who.connectorId });
  const rows = await restMemoriesByIds(sql, who, ranked.map((r) => r.memoryId));
  const byId = new Map<string, ApiMemory>(rows.map((r): [string, ApiMemory] => [r.id, toApiMemory(r)]));
  const results = rankedHits(ranked, byId);
  await recordAudit(sql, who, { action: "search", status: "allowed", toolName: "rest:search", detail: { results: results.length, deep } });
  return searchJson(q, limit, deep, results);
}

async function listBranchesAsAgent(who: ConnectorPrincipal, deps: V1Deps): Promise<Response> {
  const rows: RestBranchRow[] = await restBranchList(deps.sql, who);
  const branches = rows.map(toApiBranch);
  await recordAudit(deps.sql, who, { action: "read", status: "allowed", toolName: "rest:branches", detail: { branches: branches.length } });
  return json({ count: branches.length, branches });
}

async function getBranchAsAgent(request: Request, who: ConnectorPrincipal, deps: V1Deps, id: string): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const limit = parseIntParam(params.get("limit"), "limit", BRANCH_MEMORIES_DEFAULT_LIMIT, 1, BRANCH_MEMORIES_MAX_LIMIT);
  const { sql } = deps;
  // Missing and ungranted branches get the same answer, so the 403 reveals nothing about the brain.
  const detail = await restBranchDetail(sql, who, id);
  if (!detail) {
    await recordAudit(sql, who, { action: "read", status: "denied", toolName: "rest:branch", targetBranchId: id, detail: {} });
    throw new HttpError(403, "outside_grant", "This agent's grants do not include that branch.");
  }
  const children = await restChildBranches(sql, who, id);
  const memories: RestMemoryRow[] = await restBranchMemories(sql, who, id, limit);
  await recordAudit(sql, who, {
    action: "read",
    status: "allowed",
    toolName: "rest:branch",
    grantId: detail.grantId,
    targetBranchId: id,
    targetPath: detail.path,
    detail: { memories: memories.length },
  });
  return json({
    branch: toApiBranch(detail.row),
    children: children.map(toApiBranch),
    memories: memories.map(toApiMemory),
    limit,
  });
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

type Handler = (request: Request, auth: AgentAuth, deps: V1Deps, param: string) => Promise<Response>;
type RouteDef = { method: "GET" | "POST"; scope: ApiScope; handler: Handler };

function matchRoute(path: string): { def: RouteDef; param: string } | "openapi" | null {
  if (path === "openapi.json") return "openapi";
  if (path === "ingest") return { def: { method: "POST", scope: "brain:write", handler: ingestRoute }, param: "" };
  if (path === "search") return { def: { method: "GET", scope: "brain:read", handler: searchRoute }, param: "" };
  if (path === "branches") return { def: { method: "GET", scope: "brain:read", handler: listBranchesRoute }, param: "" };
  const m = /^branches\/([^/]+)$/.exec(path);
  if (m) {
    let id: string;
    try {
      id = decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
    if (!id || id.length > 100) return null;
    return { def: { method: "GET", scope: "brain:read", handler: getBranchRoute }, param: id };
  }
  return null;
}

async function ingestRoute(request: Request, auth: AgentAuth, deps: V1Deps): Promise<Response> {
  if (auth.connector) return ingestAsAgent(request, auth.connector, deps);
  return ingestAsOwner(request, auth, deps);
}

async function searchRoute(request: Request, auth: AgentAuth, deps: V1Deps): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const q = (params.get("q") ?? "").trim();
  if (!q) throw new HttpError(422, "invalid_request", "q is required.");
  if (q.length > 500) throw new HttpError(422, "invalid_request", "q must be at most 500 characters.");
  const limit = parseIntParam(params.get("limit"), "limit", SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
  const deep = parseBoolParam(params.get("deep"), "deep");
  if (auth.connector) return searchAsAgent(auth.connector, q, limit, deep, deps);
  const ranked = await tieredSearch(deps.sql, auth.userId, q, { limit, deep });
  const byId = await memoriesByIds(deps.sql, auth.userId, ranked.map((r) => r.memoryId));
  return searchJson(q, limit, deep, rankedHits(ranked, byId));
}

async function listBranchesRoute(request: Request, auth: AgentAuth, deps: V1Deps): Promise<Response> {
  if (auth.connector) return listBranchesAsAgent(auth.connector, deps);
  return listBranchesAsOwner(request, auth, deps);
}

async function getBranchRoute(request: Request, auth: AgentAuth, deps: V1Deps, id: string): Promise<Response> {
  if (auth.connector) return getBranchAsAgent(request, auth.connector, deps, id);
  return getBranchAsOwner(request, auth, deps, id);
}

/** Path after `/api/v1/`, without a trailing slash; null when the URL is outside the prefix. */
export function v1Path(url: string): string | null {
  const { pathname } = new URL(url);
  if (!pathname.startsWith(V1_PREFIX)) return null;
  return pathname.slice(V1_PREFIX.length).replace(/\/+$/, "");
}

/**
 * Answer what needs no database or caller identity: CORS preflight, the OpenAPI document and
 * unknown paths. Null means the request needs handleV1 with real dependencies.
 */
export function answerPublicV1(request: Request, publicUrl: string): Response | null {
  if (request.method === "OPTIONS") return preflight();
  const path = v1Path(request.url);
  const route = path == null ? null : matchRoute(path);
  if (!route) return withCors(errorResponse(404, "not_found", "No such endpoint. See /api/v1/openapi.json."));
  if (route !== "openapi") return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return withCors(errorResponse(405, "method_not_allowed", "Use GET.", { allow: "GET, OPTIONS" }));
  }
  return withCors(json(buildOpenApiDocument(publicUrl), 200, { "cache-control": "public, max-age=300" }));
}

async function dispatch(request: Request, deps: V1Deps): Promise<Response> {
  const path = v1Path(request.url);
  const route = path == null ? null : matchRoute(path);
  if (!route || route === "openapi") throw new Error("answerPublicV1 must handle unknown and public paths first");
  const { def, param } = route;
  if (request.method !== def.method) {
    return errorResponse(405, "method_not_allowed", `Use ${def.method}.`, { allow: `${def.method}, OPTIONS` });
  }

  const hadAuthorization = request.headers.has("authorization");
  const auth = await resolveAgentOrSessionUser(request, deps);
  if (!auth) {
    return hadAuthorization
      ? errorResponse(401, "invalid_api_key", "The API key is malformed, unknown, revoked, or its agent is revoked.", {
          "www-authenticate": 'Bearer error="invalid_token"',
        })
      : errorResponse(401, "unauthorized", "Send Authorization: Bearer mm_live_<key>, or sign in.", {
          "www-authenticate": "Bearer",
        });
  }
  if (auth.via === "session" && isScriptedCrossSite(request)) {
    return errorResponse(403, "forbidden", "Cross-site requests must use an API key.");
  }
  if (!hasScope(auth, def.scope)) {
    return errorResponse(403, "insufficient_scope", `This key lacks the ${def.scope} scope.`, {
      "www-authenticate": `Bearer error="insufficient_scope", scope="${def.scope}"`,
    });
  }
  return def.handler(request, auth, deps, param);
}

/** Entry point for the /api/v1/$ route. Always answers JSON with CORS headers. */
export async function handleV1(request: Request, deps: V1Deps): Promise<Response> {
  const early = answerPublicV1(request, deps.publicUrl);
  if (early) return early;
  try {
    return withCors(await dispatch(request, deps));
  } catch (err) {
    if (err instanceof HttpError) return withCors(errorResponse(err.status, err.code, err.message));
    console.error("[api/v1] unhandled error on", new URL(request.url).pathname, err);
    return withCors(errorResponse(500, "server_error", "Internal server error."));
  }
}
