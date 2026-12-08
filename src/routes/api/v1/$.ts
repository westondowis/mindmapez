import { createFileRoute } from "@tanstack/react-router";
import { errorResponse, withCors } from "@/lib/agent-api/http";

/**
 * /api/v1/* — the agent REST API (see src/lib/agent-api/v1.ts for the contract and
 * /api/v1/openapi.json for the machine-readable spec). Bearer `mm_live_` keys or the session cookie.
 */
async function handle(request: Request): Promise<Response> {
  try {
    const [{ answerPublicV1, handleV1 }, { DEFAULT_PUBLIC_URL }] = await Promise.all([
      import("@/lib/agent-api/v1"),
      import("@/lib/agent-api/openapi"),
    ]);
    // Preflight, the spec and unknown paths never wait on the database.
    const early = answerPublicV1(request, DEFAULT_PUBLIC_URL);
    if (early) return early;
    const { v1Deps } = await import("@/lib/agent-api/deps.server");
    return await handleV1(request, await v1Deps());
  } catch (err) {
    console.error("[api/v1] failed to start", err);
    return withCors(errorResponse(500, "server_error", "Internal server error."));
  }
}

export const Route = createFileRoute("/api/v1/$")({
  server: {
    handlers: {
      GET: ({ request }) => handle(request),
      HEAD: ({ request }) => handle(request),
      POST: ({ request }) => handle(request),
      PUT: ({ request }) => handle(request),
      PATCH: ({ request }) => handle(request),
      DELETE: ({ request }) => handle(request),
      OPTIONS: ({ request }) => handle(request),
    },
  },
});
