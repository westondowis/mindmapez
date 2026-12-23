/**
 * Shared HTTP plumbing for the agent API: one JSON error shape, CORS for /api/v1, body limits.
 * Every error body is `{ "error": { "code": string, "message": string } }`.
 */
export const ERROR_CODES = [
  "unauthorized",
  "invalid_api_key",
  "forbidden",
  "insufficient_scope",
  "outside_grant",
  "not_found",
  "method_not_allowed",
  "payload_too_large",
  "invalid_request",
  "plan_limit",
  "key_limit",
  "server_error",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Request bodies above this are refused before parsing (MAX_TEXT_CHARS is 400k; JSON adds escaping). */
export const MAX_BODY_BYTES = 1_000_000;

const NO_STORE = { "cache-control": "no-store" };

/** CORS for agent clients: any origin, Bearer header, no cookies (credentials are never allowed). */
export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type",
  "access-control-max-age": "600",
};

export function json(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...NO_STORE, ...extra },
  });
}

export function errorResponse(status: number, code: ErrorCode, message: string, extra: Record<string, string> = {}): Response {
  return json({ error: { code, message } }, status, extra);
}

/** Thrown inside handlers to short-circuit with a typed error response. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  constructor(status: number, code: ErrorCode, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

/** Copy CORS headers onto a response (v1 only; settings endpoints stay same-origin). */
export function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  headers.append("vary", "Origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function preflight(): Response {
  return withCors(new Response(null, { status: 204 }));
}

/** Read and JSON-parse a request body with a hard size cap. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "payload_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new HttpError(413, "payload_too_large", `Request body exceeds ${MAX_BODY_BYTES} bytes.`);
  }
  if (!text.trim()) throw new HttpError(422, "invalid_request", "Request body must be a JSON object.");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(422, "invalid_request", "Request body is not valid JSON.");
  }
}

/**
 * Fetch-Metadata guard for cookie-authenticated calls (mirrors isolation.server.ts, but takes the
 * request explicitly): sibling `*.grok.me` apps are same-site, so a scripted same-site request could
 * otherwise ride the session cookie. Non-browser clients send no Sec-Fetch-Site and pass.
 */
export function isScriptedCrossSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  return !!site && site !== "same-origin" && site !== "none";
}

/** Turn a zod-style issue list into one readable sentence. */
export function describeIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
  const first = issues[0];
  if (!first) return "Invalid request.";
  const where = first.path.length ? `${first.path.map(String).join(".")}: ` : "";
  return `${where}${first.message}`;
}
