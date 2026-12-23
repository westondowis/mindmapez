/**
 * Personal API keys: `mm_live_` + 43 base64url chars (32 random bytes from node:crypto).
 *
 * Every key belongs to one connector (an agent on the Helpers and connectors page, migration 0027).
 * The connector's grants decide which branches the key can reach, so a key never grants the whole
 * brain by itself. Only the sha256 hex digest is stored. The plaintext is returned once, by
 * createApiKey, and never again. Lookup is by digest through a unique index; the matched digest is
 * then re-compared in constant time so the comparison never short-circuits on content.
 *
 * Runtime imports are relative `.ts` files only, so node --test can load this module directly.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Sql } from "../sql-template.ts";

export const API_KEY_PREFIX = "mm_live_";
/** 32 bytes -> 43 base64url chars (no padding). */
const SECRET_CHARS = 43;
const API_KEY_PATTERN = /^mm_live_[A-Za-z0-9_-]{43}$/;
/** Shown in listings so the owner can tell keys apart: `mm_live_` + the first 6 secret chars. */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 6;

export const API_SCOPES = ["brain:read", "brain:write"] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export const DEFAULT_SCOPES: readonly ApiScope[] = API_SCOPES;
export const MAX_KEY_NAME = 80;
/** Keys per account, revoked ones excluded. Bounds the table and the settings list. */
export const MAX_ACTIVE_KEYS = 25;
/** last_used_at is refreshed at most once per window to keep reads cheap. */
const LAST_USED_REFRESH_SECONDS = 60;

export function isApiScope(value: unknown): value is ApiScope {
  return typeof value === "string" && (API_SCOPES as readonly string[]).includes(value);
}

export function generateApiKey(): { key: string; prefix: string } {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  if (key.length !== API_KEY_PREFIX.length + SECRET_CHARS) throw new Error("API key generation produced an unexpected length");
  return { key, prefix: key.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/** True when `key` has the exact `mm_live_<43 base64url>` shape. */
export function isWellFormedApiKey(key: string): boolean {
  return API_KEY_PATTERN.test(key);
}

export type BearerParse =
  | { kind: "none" }
  | { kind: "malformed" }
  | { kind: "api_key"; key: string };

/**
 * Classify an Authorization header. `none` means no Authorization header at all; anything present
 * that is not `Bearer mm_live_<43 chars>` is `malformed`, so a caller never falls back to a session.
 */
export function parseAuthorization(header: string | null | undefined): BearerParse {
  if (header == null || header.trim() === "") return { kind: "none" };
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header.trim());
  if (!match) return { kind: "malformed" };
  const key = match[1]!;
  return isWellFormedApiKey(key) ? { kind: "api_key", key } : { kind: "malformed" };
}

function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && left.length === 32 && timingSafeEqual(left, right);
}

/** The owner and the agent a verified key acts as. The agent's grants bound every answer. */
export type ApiKeyPrincipal = {
  userId: string;
  keyId: string;
  connectorId: string;
  connectorName: string;
  policyVersion: number;
  scopes: ApiScope[];
};

type KeyRow = {
  id: string;
  user_id: string;
  key_hash: string;
  scopes: string[];
  connector_id: string | null;
  connector_name: string;
  policy_version: number;
  stale: boolean;
};

/**
 * Resolve a well-formed key to its owner and active agent, or null when the key is unknown, revoked,
 * legacy (no connector) or its agent is revoked. Read on every call, so a revoke takes effect on the
 * very next request.
 */
export async function verifyApiKey(sql: Sql, key: string): Promise<ApiKeyPrincipal | null> {
  if (!isWellFormedApiKey(key)) return null;
  const digest = hashApiKey(key);
  const rows = await sql<KeyRow>`
    select k.id, k.user_id, k.key_hash, k.scopes, k.connector_id,
           c.display_name as connector_name, c.policy_version,
           (k.last_used_at is null or k.last_used_at < now() - make_interval(secs => ${LAST_USED_REFRESH_SECONDS})) as stale
      from api_keys k
      join connectors c on c.id = k.connector_id and c.user_id = k.user_id
     where k.key_hash = ${digest}
       and k.revoked_at is null
       and c.status = 'active' and c.kind = 'mcp_static'
  `;
  const row = rows[0];
  if (!row || !row.connector_id || !sameDigest(row.key_hash, digest)) return null;
  if (row.stale) await sql`update api_keys set last_used_at = now() where id = ${row.id} and revoked_at is null`;
  return {
    userId: row.user_id,
    keyId: row.id,
    connectorId: row.connector_id,
    connectorName: row.connector_name,
    policyVersion: Number(row.policy_version),
    scopes: (row.scopes ?? []).filter(isApiScope),
  };
}

export type ApiKeySummary = {
  id: string;
  name: string;
  prefix: string;
  /** The agent this key acts as. Null only for keys revoked before migration 0027. */
  connectorId: string | null;
  scopes: ApiScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type SummaryRow = {
  id: string;
  name: string;
  key_prefix: string;
  connector_id: string | null;
  scopes: string[];
  created_at: string | Date;
  last_used_at: string | Date | null;
  revoked_at: string | Date | null;
};

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const isoOrNull = (v: string | Date | null): string | null => (v == null ? null : iso(v));

function toSummary(row: SummaryRow): ApiKeySummary {
  return {
    id: row.id,
    name: row.name,
    prefix: row.key_prefix,
    connectorId: row.connector_id,
    scopes: (row.scopes ?? []).filter(isApiScope),
    createdAt: iso(row.created_at),
    lastUsedAt: isoOrNull(row.last_used_at),
    revokedAt: isoOrNull(row.revoked_at),
  };
}

export class ApiKeyLimitError extends Error {
  constructor() {
    super(`An account can hold at most ${MAX_ACTIVE_KEYS} active API keys. Revoke one first.`);
    this.name = "ApiKeyLimitError";
  }
}

export class ApiKeyConnectorError extends Error {
  constructor() {
    super("Pick an active agent of yours for this key. Create the agent on Helpers and connectors first.");
    this.name = "ApiKeyConnectorError";
  }
}

/**
 * Create a key for one of the user's active agents. The returned `key` is the only time the plaintext
 * exists outside the caller. A key can never exist without an agent: the connector check here and the
 * table constraint from migration 0027 both enforce it.
 */
export async function createApiKey(
  sql: Sql,
  userId: string,
  input: { name: string; scopes: readonly ApiScope[]; connectorId: string },
): Promise<ApiKeySummary & { key: string }> {
  const owned = await sql<{ id: string }>`
    select id from connectors
     where id = ${input.connectorId} and user_id = ${userId} and status = 'active' and kind = 'mcp_static'
  `;
  if (!owned[0]) throw new ApiKeyConnectorError();
  const active = await sql<{ n: number }>`
    select count(*)::int as n from api_keys where user_id = ${userId} and revoked_at is null
  `;
  if (Number(active[0]?.n ?? 0) >= MAX_ACTIVE_KEYS) throw new ApiKeyLimitError();
  const { key, prefix } = generateApiKey();
  const scopes = API_SCOPES.filter((s) => input.scopes.includes(s));
  const rows = await sql<SummaryRow>`
    insert into api_keys (id, user_id, name, key_prefix, key_hash, scopes, connector_id)
    values (${randomUUID()}, ${userId}, ${input.name}, ${prefix}, ${hashApiKey(key)}, ${scopes}::text[], ${input.connectorId})
    returning id, name, key_prefix, connector_id, scopes, created_at, last_used_at, revoked_at
  `;
  const row = rows[0];
  if (!row) throw new Error("API key insert returned no row");
  return { ...toSummary(row), key };
}

/** Every key the user owns, newest first. Never selects the digest. */
export async function listApiKeys(sql: Sql, userId: string): Promise<ApiKeySummary[]> {
  const rows = await sql<SummaryRow>`
    select id, name, key_prefix, connector_id, scopes, created_at, last_used_at, revoked_at
      from api_keys where user_id = ${userId}
     order by created_at desc, id
  `;
  return rows.map(toSummary);
}

/** Revoke one of the user's keys. Null when no such key belongs to the user. Idempotent. */
export async function revokeApiKey(sql: Sql, userId: string, id: string): Promise<ApiKeySummary | null> {
  const rows = await sql<SummaryRow>`
    update api_keys set revoked_at = coalesce(revoked_at, now())
     where id = ${id} and user_id = ${userId}
    returning id, name, key_prefix, connector_id, scopes, created_at, last_used_at, revoked_at
  `;
  return rows[0] ? toSummary(rows[0]) : null;
}
