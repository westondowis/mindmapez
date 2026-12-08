import { createFileRoute } from "@tanstack/react-router";
import { errorResponse } from "@/lib/agent-api/http";

/** GET lists the signed-in user's API keys; POST creates one (plaintext returned once). */
async function handle(request: Request): Promise<Response> {
  try {
    const [{ handleApiKeysCollection }, { settingsDeps }] = await Promise.all([
      import("@/lib/agent-api/settings"),
      import("@/lib/agent-api/deps.server"),
    ]);
    return await handleApiKeysCollection(request, await settingsDeps());
  } catch (err) {
    console.error("[api/settings/api-keys] failed to start", err);
    return errorResponse(500, "server_error", "Internal server error.");
  }
}

export const Route = createFileRoute("/api/settings/api-keys/")({
  server: {
    handlers: {
      GET: ({ request }) => handle(request),
      POST: ({ request }) => handle(request),
    },
  },
});
