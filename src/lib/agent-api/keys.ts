/**
 * Personal API keys: `mm_live_` + 43 base64url chars (32 random bytes from node:crypto).
 *
 * Only the sha256 hex digest is stored (migrations/0021_api_keys.sql). The plaintext is returned
 * once, by createApiKey, and never again. Lookup is by digest through a unique index; the matched
 * digest is then re-compared in constant time so the comparison never short-circuits on content.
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

export type ApiKeyPrincipal = { userId: string; keyId: string; scopes: ApiScope[] };

type KeyRow = { id: string; user_id: string; key_hash: string; scopes: string[]; stale: boolean };

/**
 * Resolve a well-formed key to its owner, or null when it is unknown or revoked. The row is read on
 * every call, so a revoke takes effect on the very next request.
 */
export async function verifyApiKey(sql: Sql, key: string): Promise<ApiKeyPrincipal | null> {
  if (!isWellFormedApiKey(key)) return null;
  const digest = hashApiKey(key);
  const rows = await sql<KeyRow>`
    select id, user_id, key_hash, scopes,
           (last_used_at is null or last_used_at < now() - make_interval(secs => ${LAST_USED_REFRESH_SECONDS})) as stale
      from api_keys
     where key_hash = ${digest} and revoked_at is null
  `;
  const row = rows[0];
  if (!row || !sameDigest(row.key_hash, digest)) return null;
  if (row.stale) await sql`update api_keys set last_used_at = now() where id = ${row.id} and revoked_at is null`;
  return { userId: row.user_id, keyId: row.id, scopes: (row.scopes ?? []).filter(isApiScope) };
}

export type ApiKeySummary = {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiScope[];
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type SummaryRow = {
  id: string;
  name: string;
  key_prefix: string;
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

/** Create a key. The returned `key` is the only time the plaintext exists outside the caller. */
export async function createApiKey(
  sql: Sql,
  userId: string,
  input: { name: string; scopes: readonly ApiScope[] },
): Promise<ApiKeySummary & { key: string }> {
  const active = await sql<{ n: number }>`
    select count(*)::int as n from api_keys where user_id = ${userId} and revoked_at is null
  `;
  if (Number(active[0]?.n ?? 0) >= MAX_ACTIVE_KEYS) throw new ApiKeyLimitError();
  const { key, prefix } = generateApiKey();
  const scopes = API_SCOPES.filter((s) => input.scopes.includes(s));
  const rows = await sql<SummaryRow>`
    insert into api_keys (id, user_id, name, key_prefix, key_hash, scopes)
    values (${randomUUID()}, ${userId}, ${input.name}, ${prefix}, ${hashApiKey(key)}, ${scopes}::text[])
    returning id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
  `;
  const row = rows[0];
  if (!row) throw new Error("API key insert returned no row");
  return { ...toSummary(row), key };
}

/** Every key the user owns, newest first. Never selects the digest. */
export async function listApiKeys(sql: Sql, userId: string): Promise<ApiKeySummary[]> {
  const rows = await sql<SummaryRow>`
    select id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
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
    returning id, name, key_prefix, scopes, created_at, last_used_at, revoked_at
  `;
  return rows[0] ? toSummary(rows[0]) : null;
}
