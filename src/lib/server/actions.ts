import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql } from "@/lib/db";

/**
 * Owner-side approval queue for actions proposed by connectors. Session-authenticated only.
 *
 * Browser actions go to the MindMeld Bridge extension once approved. App actions have no
 * integration on this server, so approving one fails closed (provider null) and nothing runs.
 */
const outboundModule = () => import("@/lib/connectors/outbound");

export const listPendingActions = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const outbound = await outboundModule();
    return outbound.listActions(await getSql(), context.userId);
  });

export const decidePendingAction = createServerFn({ method: "POST" })
  .validator((input: { id: string; approve: boolean }) => ({ id: String(input?.id ?? ""), approve: input?.approve === true }))
  .middleware([authMiddleware])
  .handler(async ({ data, context }) => {
    const outbound = await outboundModule();
    const res = await outbound.decideAction(await getSql(), null, context.userId, data.id, data.approve);
    return res.ok ? { ok: true as const, status: res.action.status, error: res.action.error } : res;
  });
