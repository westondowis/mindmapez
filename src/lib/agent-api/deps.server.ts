/**
 * Production wiring for the agent API (server-only): the shared database, the Better Auth session,
 * the real memory pipeline and the SSRF-guarded link extractor. Route files import from here.
 */
import { auth, authConfigured } from "@/lib/auth/server";
import { gateIdentityEnabled } from "@/lib/auth/gate-identity.server";
import { DEV_USER_ID } from "@/lib/auth/verify.server";
import { getSql, withTransaction } from "@/lib/db";
import { createMemoryForUser } from "@/lib/server/memories";
import { extractPublicLink } from "@/lib/server/extract-web";
import type { SessionResolver } from "./auth";
import { DEFAULT_PUBLIC_URL } from "./openapi";
import type { SettingsDeps } from "./settings";
import type { V1Deps } from "./v1";

const databaseConfigured = Boolean(process.env.DATABASE_URL?.trim());

/**
 * The Better Auth session behind a request, mirroring requireUserId (verify.server.ts) but reading
 * the headers of the request passed in. Auth off + no database -> the sandbox dev user; auth off +
 * a real database -> nobody (fail closed, never a shared user on real data).
 */
export const sessionUserIdFromRequest: SessionResolver = async (request) => {
  if (!authConfigured && !gateIdentityEnabled()) return databaseConfigured ? null : DEV_USER_ID;
  const session = await auth.api.getSession({ headers: request.headers });
  return session?.user?.id ?? null;
};

export async function settingsDeps(): Promise<SettingsDeps> {
  return { sql: await getSql(), getSessionUserId: sessionUserIdFromRequest };
}

export async function v1Deps(): Promise<V1Deps> {
  return {
    sql: await getSql(),
    transaction: withTransaction,
    getSessionUserId: sessionUserIdFromRequest,
    createMemory: (sql, userId, input) => createMemoryForUser(sql, userId, input),
    extractLink: async (url) => {
      const page = await extractPublicLink(url);
      return {
        url: page.url,
        title: page.title,
        body: page.body || page.description,
        sourceKind: page.sourceKind,
        transcript: page.transcript,
      };
    },
    publicUrl: DEFAULT_PUBLIC_URL,
  };
}
