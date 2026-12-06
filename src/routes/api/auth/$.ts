import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";
import { classifyAuthServerError } from "@/lib/auth/server-error";

/**
 * Run Better Auth and turn an escaped exception (DB adapter, missing table, bad hash) into a JSON 500
 * that names the cause, so the login screen can show it. `onAPIError.throw` in `server.ts` is what lets
 * the exception reach this catch; without it Better Auth answers with an empty 500. API errors (401,
 * 403, …) are still answered by Better Auth itself. The full stack goes to the server log.
 */
async function handle(request: Request): Promise<Response> {
  try {
    return await auth.handler(request);
  } catch (err) {
    console.error("[auth] unhandled error on", new URL(request.url).pathname, err);
    return Response.json(classifyAuthServerError(err), { status: 500 });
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
