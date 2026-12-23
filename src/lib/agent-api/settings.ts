/**
 * /api/settings/api-keys — the owner manages personal API keys. Session auth only: a request that
 * carries an `mm_live_` key is refused, so a leaked key can never mint or revoke keys.
 *
 *   POST   /api/settings/api-keys        {name, connectorId, scopes?} -> 201 {id,name,prefix,connectorId,scopes,createdAt,key}
 *          connectorId is the agent (on Helpers and connectors) the key acts as; its grants bound the key.
 *   GET    /api/settings/api-keys        -> {keys: ApiKeySummary[]}   (no digest, no plaintext)
 *   DELETE /api/settings/api-keys/{id}   -> {key: ApiKeySummary} | 404
 */
import * as z from "zod";
import type { Sql } from "../sql-template.ts";
import type { SessionResolver } from "./auth.ts";
import { describeIssues, errorResponse, HttpError, isScriptedCrossSite, json, readJsonBody } from "./http.ts";
import {
  API_SCOPES,
  ApiKeyLimitError,
  ApiKeyConnectorError,
  createApiKey,
  DEFAULT_SCOPES,
  listApiKeys,
  MAX_KEY_NAME,
  parseAuthorization,
  revokeApiKey,
} from "./keys.ts";

export type SettingsDeps = { sql: Sql; getSessionUserId: SessionResolver };

export const createKeySchema = z
  .object({
    name: z.string().trim().min(1, "name is required").max(MAX_KEY_NAME),
    connectorId: z.string().trim().min(1, "connectorId is required").max(100),
    scopes: z
      .array(z.enum(API_SCOPES))
      .min(1)
      .max(API_SCOPES.length)
      .refine((s) => new Set(s).size === s.length, "scopes must not repeat")
      .optional(),
  })
  .strict();

async function requireSessionUser(request: Request, deps: SettingsDeps): Promise<string> {
  if (parseAuthorization(request.headers.get("authorization")).kind === "api_key") {
    throw new HttpError(401, "unauthorized", "API keys cannot manage API keys. Sign in to MindMeld instead.");
  }
  if (isScriptedCrossSite(request)) throw new HttpError(403, "forbidden", "Cross-site request blocked.");
  const userId = await deps.getSessionUserId(request);
  if (!userId) throw new HttpError(401, "unauthorized", "Sign in to manage API keys.");
  return userId;
}

function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23503";
}

async function run(fn: () => Promise<Response>, path: string): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.status, err.code, err.message);
    console.error("[api/settings/api-keys] unhandled error on", path, err);
    return errorResponse(500, "server_error", "Internal server error.");
  }
}

/** GET (list) and POST (create) on /api/settings/api-keys. */
export function handleApiKeysCollection(request: Request, deps: SettingsDeps): Promise<Response> {
  return run(async () => {
    if (request.method !== "GET" && request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Use GET or POST.", { allow: "GET, POST" });
    }
    const userId = await requireSessionUser(request, deps);
    if (request.method === "GET") return json({ keys: await listApiKeys(deps.sql, userId) });

    const parsed = createKeySchema.safeParse(await readJsonBody(request));
    if (!parsed.success) throw new HttpError(422, "invalid_request", describeIssues(parsed.error.issues));
    try {
      const created = await createApiKey(deps.sql, userId, {
        name: parsed.data.name,
        connectorId: parsed.data.connectorId,
        scopes: parsed.data.scopes ?? DEFAULT_SCOPES,
      });
      return json(
        {
          id: created.id,
          name: created.name,
          prefix: created.prefix,
          connectorId: created.connectorId,
          scopes: created.scopes,
          createdAt: created.createdAt,
          key: created.key,
        },
        201,
      );
    } catch (err) {
      if (err instanceof ApiKeyLimitError) throw new HttpError(409, "key_limit", err.message);
      if (err instanceof ApiKeyConnectorError) throw new HttpError(422, "invalid_request", err.message);
      // The dev user of an auth-off sandbox has no "user" row; keys need a real account.
      if (isForeignKeyViolation(err)) throw new HttpError(403, "forbidden", "API keys need a signed-in MindMeld account.");
      throw err;
    }
  }, "/api/settings/api-keys");
}

/** DELETE /api/settings/api-keys/{id}: revoke one of the caller's keys. */
export function handleApiKeyItem(request: Request, deps: SettingsDeps, id: string): Promise<Response> {
  return run(async () => {
    if (request.method !== "DELETE") return errorResponse(405, "method_not_allowed", "Use DELETE.", { allow: "DELETE" });
    const userId = await requireSessionUser(request, deps);
    if (!id || id.length > 100) throw new HttpError(404, "not_found", "API key not found.");
    const revoked = await revokeApiKey(deps.sql, userId, id);
    if (!revoked) throw new HttpError(404, "not_found", "API key not found.");
    return json({ key: revoked });
  }, `/api/settings/api-keys/${id}`);
}
