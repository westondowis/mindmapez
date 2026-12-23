/**
 * resolveAgentOrSessionUser: one entry point for "who is calling" on agent-facing routes.
 *
 *   Authorization present  -> must be `Bearer mm_live_<43>` for an active key, else null (401).
 *                             Never falls back to the session cookie.
 *   Authorization absent   -> the Better Auth session (cookie), via the injected resolver.
 *
 * Session callers are the owner, with every scope and the whole brain. API key callers hold exactly
 * the key's scopes and act as the key's agent (connector): that agent's grants bound every answer.
 */
import type { Sql } from "../sql-template.ts";
import type { ConnectorPrincipal } from "../connectors/types.ts";
import { API_SCOPES, parseAuthorization, verifyApiKey, type ApiScope } from "./keys.ts";

export type AgentAuth = {
  userId: string;
  via: "api_key" | "session";
  scopes: ApiScope[];
  /** Set when via === "api_key": the agent whose grants bound every read and write. Never set for the owner's session. */
  connector?: ConnectorPrincipal;
  /** Set when via === "api_key". */
  keyId?: string;
};

/** Resolves the Better Auth session user id from a request's headers, or null. */
export type SessionResolver = (request: Request) => Promise<string | null>;

export type AuthDeps = { sql: Sql; getSessionUserId: SessionResolver };

export async function resolveAgentOrSessionUser(request: Request, deps: AuthDeps): Promise<AgentAuth | null> {
  const parsed = parseAuthorization(request.headers.get("authorization"));
  if (parsed.kind === "malformed") return null;
  if (parsed.kind === "api_key") {
    const principal = await verifyApiKey(deps.sql, parsed.key);
    if (!principal) return null;
    return {
      userId: principal.userId,
      via: "api_key",
      scopes: principal.scopes,
      keyId: principal.keyId,
      connector: {
        connectorId: principal.connectorId,
        userId: principal.userId,
        displayName: principal.connectorName,
        policyVersion: principal.policyVersion,
      },
    };
  }
  const userId = await deps.getSessionUserId(request);
  return userId ? { userId, via: "session", scopes: [...API_SCOPES] } : null;
}

export function hasScope(auth: AgentAuth, scope: ApiScope): boolean {
  return auth.scopes.includes(scope);
}
