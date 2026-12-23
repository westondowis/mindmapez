import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";

/**
 * Whether each app sign-in has its OAuth client configured on this server. Only booleans leave the
 * server; the client IDs themselves never do. Session-authenticated, like the rest of the page.
 */
export const getAppOauthStatus = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async () => ({
    google: Boolean(process.env.GOOGLE_CLIENT_ID?.trim()),
    microsoft: Boolean(process.env.MICROSOFT_CLIENT_ID?.trim()),
  }));
