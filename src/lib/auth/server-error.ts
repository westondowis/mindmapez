/**
 * Classify an exception that escaped Better Auth into a JSON-safe `{ code, message }`.
 *
 * Better Auth's router turns any non-API exception into an empty-bodied 500, so the
 * login screen could only say "Sign-in failed (HTTP 500)". With `onAPIError.throw`
 * the exception reaches `/api/auth/$`, which uses this to name the cause. The
 * message never carries connection strings, hostnames or credentials.
 */

export type AuthServerError = { code: string; message: string };

const DB_UNREACHABLE_ERRNOS = new Set(["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"]);

/** Postgres SQLSTATEs that mean the database (not the request) is misconfigured. */
const DB_CONFIG_SQLSTATES: Record<string, string> = {
  "28P01": "the database rejected the configured credentials (DATABASE_URL)",
  "28000": "the database rejected the configured credentials (DATABASE_URL)",
  "3D000": "the database named in DATABASE_URL does not exist",
  "57P01": "the database connection was terminated by the server",
  "53300": "the database has too many connections",
};

const asText = (v: unknown): string => (typeof v === "string" ? v : "");

/** Strip URLs, host:port pairs and quoted secrets-looking tokens, then bound the length. */
export function redactServerMessage(message: string): string {
  return message
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[redacted-url]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[redacted-host]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+:\d{2,5}\b/gi, "[redacted-host]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

export function classifyAuthServerError(err: unknown): AuthServerError {
  const e = (err && typeof err === "object" ? err : {}) as {
    code?: unknown;
    errno?: unknown;
    message?: unknown;
    name?: unknown;
    cause?: unknown;
  };
  const code = asText(e.code);
  const message = asText(e.message) || (typeof err === "string" ? err : "");

  if (DB_UNREACHABLE_ERRNOS.has(code)) {
    return { code: "DB_UNREACHABLE", message: `Sign-in server cannot reach its database (${code})` };
  }
  if (code in DB_CONFIG_SQLSTATES) {
    return { code: "DB_UNAVAILABLE", message: `Sign-in server database error: ${DB_CONFIG_SQLSTATES[code]}` };
  }
  if (code === "42P01" || code === "42703") {
    return {
      code: "DB_SCHEMA_MISSING",
      message: `Sign-in tables are missing or out of date; run the migrations (${redactServerMessage(message)})`,
    };
  }
  if (/invalid password hash/i.test(message)) {
    return { code: "INVALID_PASSWORD_HASH", message: "The stored password for this account is unreadable; reset it" };
  }
  if (/connection terminated|timeout exceeded when trying to connect/i.test(message)) {
    return { code: "DB_UNREACHABLE", message: "Sign-in server cannot reach its database (connection timeout)" };
  }
  if (e.cause && e.cause !== err) {
    const inner = classifyAuthServerError(e.cause);
    if (inner.code !== "AUTH_SERVER_ERROR") return inner;
  }
  return {
    code: code && /^[A-Z_]+$/.test(code) ? code : "AUTH_SERVER_ERROR",
    message: redactServerMessage(message) || "Unknown sign-in server error",
  };
}
