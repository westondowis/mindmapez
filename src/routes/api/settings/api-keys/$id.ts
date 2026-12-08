import { createFileRoute } from "@tanstack/react-router";
import { errorResponse } from "@/lib/agent-api/http";

/** DELETE revokes one of the signed-in user's API keys (404 when it is not theirs). */
async function handle(request: Request, id: string): Promise<Response> {
  try {
    const [{ handleApiKeyItem }, { settingsDeps }] = await Promise.all([
      import("@/lib/agent-api/settings"),
      import("@/lib/agent-api/deps.server"),
    ]);
    return await handleApiKeyItem(request, await settingsDeps(), id);
  } catch (err) {
    console.error("[api/settings/api-keys/$id] failed to start", err);
    return errorResponse(500, "server_error", "Internal server error.");
  }
}

export const Route = createFileRoute("/api/settings/api-keys/$id")({
  server: {
    handlers: {
      DELETE: ({ request, params }) => handle(request, params.id),
    },
  },
});
