import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getSql, withTransaction } from "@/lib/db";
import { hubSecret } from "@/lib/hub/crypto";
import * as hub from "@/lib/hub/service";

async function deps() {
  return { sql: await getSql(), transaction: withTransaction };
}

export const listHubAgents = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => hub.listAgents(await getSql(), context.userId));

export const createHubAgent = createServerFn({ method: "POST" })
  .validator((input: hub.CreateAgentInput) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.createAgent(await deps(), context.userId, hubSecret(), data));

export const updateHubAgent = createServerFn({ method: "POST" })
  .validator((input: { agentId: string; writeback?: string; enabled?: boolean; apiKey?: string; capabilities?: string[] }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => {
    const { agentId, ...patch } = data;
    return hub.updateAgent(await getSql(), context.userId, agentId, patch, hubSecret());
  });

export const deleteHubAgent = createServerFn({ method: "POST" })
  .validator((input: { agentId: string }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => ({ ok: await hub.deleteAgent(await getSql(), context.userId, data.agentId) }));

export const listHubChats = createServerFn({ method: "GET" })
  .validator((input: { agentId?: string | null }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.listChats(await getSql(), context.userId, data.agentId ?? null));

export const getHubChat = createServerFn({ method: "GET" })
  .validator((input: { chatId: string }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.getChat(await getSql(), context.userId, data.chatId));

export const sendHubMessage = createServerFn({ method: "POST" })
  .validator((input: { agentId: string; chatId?: string | null; text: string; channel?: "chat" | "voice" }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.sendMessage(await deps(), context.userId, hubSecret(), data));

export const closeHubChat = createServerFn({ method: "POST" })
  .validator((input: { chatId: string }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.closeChat(await deps(), context.userId, hubSecret(), data.chatId));

export const previewHubContext = createServerFn({ method: "POST" })
  .validator((input: { agentId: string; query: string }) => input)
  .middleware([authMiddleware])
  .handler(async ({ context, data }) => hub.previewContext(await deps(), context.userId, data.agentId, data.query));

/** Checks a model key before it is saved. Owner-only; the key is never returned or logged. */
export const testHubKey = createServerFn({ method: "POST" })
  .validator((input: { provider: string; baseUrl?: string | null; apiKey: string }) => ({
    provider: String(input?.provider ?? ""),
    baseUrl: input?.baseUrl == null ? null : String(input.baseUrl),
    apiKey: String(input?.apiKey ?? ""),
  }))
  .middleware([authMiddleware])
  .handler(async ({ data }) => hub.testModelKey(data));
