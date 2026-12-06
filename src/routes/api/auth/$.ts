import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";

/**
 * Run Better Auth and turn an escaped exception (DB adapter, missing table, bad env) into a JSON 500 that
 * names the cause, so the login screen can show it. The full stack goes to the server log. Connection
 * strings and long messages are redacted before leaving the server.
 */
async function handle(request: Request): Promise<Response> {
  try {
    return await auth.handler(request);
  } catch (err) {
    console.error("[auth] unhandled error on", new URL(request.url).pathname, err);
    const e = err as { message?: unknown; code?: unknown; name?: unknown };
    const message = String(e?.message ?? "Unknown error")
      .replace(/[a-z]+:\/\/\S+/gi, "[redacted-url]")
      .slice(0, 200);
    const code = typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "AUTH_SERVER_ERROR";
    return Response.json({ message, code }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handle(request),
      POST: ({ request }) => handle(request),
    },
  },
});
