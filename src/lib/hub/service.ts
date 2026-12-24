/**
 * Model hub service. Every connected LLM is an agent backed by a connector row, so what it may see is decided by
 * the existing branch grants and scoped search (searchBrain), and every context send is written to the
 * connector audit log. Nothing here reads brain data except through that scoped path.
 */
import { saveGrants } from "../connectors/admin.ts";
import { recordAudit, searchBrain, type ConnectorDeps } from "../connectors/service.ts";
import { generateConnectorToken, hashConnectorToken } from "../connectors/tokens.ts";
import type { ConnectorPrincipal } from "../connectors/types.ts";
import type { Sql } from "../sql-template.ts";
import { buildContextPack, composeSystem, titleFrom, trimTurns } from "./context-pack.ts";
import { openKey, sealKey } from "./crypto.ts";
import { allowsChannel, normalizeCapabilities, type HubCapability } from "./capabilities.ts";
import { buildListModelsRequest, parseModelIds, pickChatModel } from "./models.ts";
import { callProvider, isHubProvider, resolveBaseUrl, type HubProvider, type HubTurn } from "./providers.ts";

export type Writeback = "auto" | "summary" | "review";

export type AgentSummary = {
  id: string;
  connectorId: string;
  displayName: string;
  provider: HubProvider;
  model: string;
  baseUrl: string | null;
  homeBranchId: string;
  writeback: Writeback;
  enabled: boolean;
  chatCount: number;
  capabilities: HubCapability[];
};

export type ChatSummary = {
  id: string;
  agentId: string;
  title: string;
  summary: string;
  status: "open" | "closed";
  lastMessageAt: string;
  memoryId: string | null;
};

export type SendResult =
  | { ok: true; chatId: string; reply: string; sentNodeIds: string[]; agent: string }
  | { ok: false; error: string };

const newId = () => crypto.randomUUID();
const iso = (v: unknown) => new Date(v as string | number | Date).toISOString();
const WRITEBACKS: readonly string[] = ["auto", "summary", "review"];

export type AgentRow = {
  id: string;
  user_id: string;
  connector_id: string;
  provider: string;
  model: string;
  base_url: string | null;
  display_name: string;
  home_branch_id: string;
  writeback: string;
  enabled: boolean;
  credential_enc: string;
  capabilities: string[] | null;
  policy_version: number;
  connector_status: string;
};

function toSummary(r: AgentRow & { chat_count?: number }): AgentSummary {
  return {
    id: r.id,
    connectorId: r.connector_id,
    displayName: r.display_name,
    provider: r.provider as HubProvider,
    model: r.model,
    baseUrl: r.base_url,
    homeBranchId: r.home_branch_id,
    writeback: r.writeback as Writeback,
    enabled: r.enabled,
    chatCount: Number(r.chat_count ?? 0),
    capabilities: normalizeCapabilities(r.capabilities) ?? ["chat"],
  };
}

/** Owner-scoped lookup of one connected model. Shared with voice refinement so both use the same key store. */
export async function loadAgent(sql: Sql, userId: string, agentId: string): Promise<AgentRow | null> {
  const rows = await sql<AgentRow>`
    select a.*, c.policy_version, c.status as connector_status
      from model_agents a join connectors c on c.id = a.connector_id
     where a.id = ${agentId} and a.user_id = ${userId}
  `;
  return rows[0] ?? null;
}

export function principalOf(a: AgentRow): ConnectorPrincipal {
  return { connectorId: a.connector_id, userId: a.user_id, displayName: a.display_name, policyVersion: Number(a.policy_version) };
}

export async function listAgents(sql: Sql, userId: string): Promise<AgentSummary[]> {
  const rows = await sql<AgentRow & { chat_count: number }>`
    select a.*, c.policy_version, c.status as connector_status,
           (select count(*)::int from hub_chats h where h.agent_id = a.id) as chat_count
      from model_agents a join connectors c on c.id = a.connector_id
     where a.user_id = ${userId} and c.status = 'active'
     order by a.created_at
  `;
  return rows.map(toSummary);
}

export type CreateAgentInput = {
  displayName: string;
  provider: string;
  model: string;
  baseUrl?: string | null;
  apiKey: string;
  writeback?: string;
  /** Channels this key may be used on ("chat", "voice"). Defaults to chat only. */
  capabilities?: unknown;
  /** Visual sector for the agent's home branch; defaults to "insights". */
  sectorId?: string;
};

/** Lists the models a key can use and picks a chat-capable one. Errors never include the key. */
export async function discoverModel(
  t: { provider: HubProvider; baseUrl: string | null; apiKey: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  const req = buildListModelsRequest(t);
  if (!req) return { ok: false, error: "Enter the endpoint and key first." };
  try {
    const res = await fetchImpl(req.url, { headers: req.headers, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return { ok: false, error: `This key could not list its models (HTTP ${res.status}). Check the key, or enter a model id.` };
    const model = pickChatModel(parseModelIds(t.provider, await res.json()));
    return model ? { ok: true, model } : { ok: false, error: "This key lists no chat model. Enter a model id." };
  } catch {
    return { ok: false, error: "Could not reach the provider to list models. Enter a model id." };
  }
}

export async function createAgent(
  deps: ConnectorDeps,
  userId: string,
  secret: string | null,
  input: CreateAgentInput,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; agent: AgentSummary } | { ok: false; error: string }> {
  const displayName = (input.displayName ?? "").trim().slice(0, 60);
  let model = (input.model ?? "").trim().slice(0, 120);
  const apiKey = (input.apiKey ?? "").trim();
  if (!displayName) return { ok: false, error: "Give the model a name." };
  if (!isHubProvider(input.provider)) return { ok: false, error: "Pick a provider." };
  if (apiKey.length < 8 || apiKey.length > 400) return { ok: false, error: "Enter the provider API key." };
  if (!secret) return { ok: false, error: "The server has no secret configured for sealing API keys (set HUB_KEY_SECRET)." };
  const baseUrl = input.baseUrl?.trim() || null;
  if (!resolveBaseUrl({ provider: input.provider, baseUrl })) {
    return { ok: false, error: "That endpoint must be an https URL (and is required for custom providers)." };
  }
  if (!model) {
    // A key does not name a model; ask the provider which ones this key may use and pick a chat model.
    const found = await discoverModel({ provider: input.provider, baseUrl, apiKey }, fetchImpl);
    if (!found.ok) return found;
    model = found.model;
  }
  const writeback = WRITEBACKS.includes(input.writeback ?? "") ? (input.writeback as Writeback) : "review";
  const capabilities = normalizeCapabilities(input.capabilities);
  if (!capabilities) return { ok: false, error: "Choose at least one use for this key (chat or voice)." };
  const sealed = await sealKey(apiKey, secret);
  const { token } = generateConnectorToken();
  const hash = await hashConnectorToken(token); // never revealed: an agent is only ever called by the server
  const ids = { agent: newId(), connector: newId(), branch: newId() };
  const sector = input.sectorId?.trim() || "insights";

  const made = await deps.transaction(async (sql) => {
    const dup = await sql`select 1 from model_agents where user_id = ${userId} and lower(display_name) = lower(${displayName})`;
    if (dup.length) return { ok: false as const, error: "You already have a model with that name." };
    await sql`
      insert into concepts (id, user_id, name, kind, icon, emoji, color, description, parent_id, sector_id,
                            position_x, position_y, updated_at)
      values (${ids.branch}, ${userId}, ${displayName}, ${"category"}, ${"brain"}, ${"🤖"}, ${"cyan"},
        ${`Chats with ${displayName}.`}, ${null}, ${sector}, ${0}, ${0}, now())
    `;
    await sql`
      insert into connectors (id, user_id, kind, display_name, token_hash, token_prefix)
      values (${ids.connector}, ${userId}, 'model_agent', ${displayName}, ${hash}, ${"agent"})
    `;
    await sql`
      insert into model_agents (id, user_id, connector_id, provider, model, base_url, display_name, home_branch_id, writeback, credential_enc, capabilities)
      values (${ids.agent}, ${userId}, ${ids.connector}, ${input.provider}, ${model}, ${baseUrl}, ${displayName},
              ${ids.branch}, ${writeback}, ${sealed}, ${`{${capabilities.join(",")}}`}::text[])
    `;
    return { ok: true as const };
  });
  if (!made.ok) return made;

  // Default grant: the model may read and search its own branch (its past chats) and nothing else.
  const granted = await saveGrants(deps.transaction, userId, ids.connector, [
    { scopeKind: "branch", scopeRef: ids.branch, permissions: { read: true, search: true, write_review: false, write_direct: false, execute: false } },
  ]);
  if (!granted.ok) return { ok: false, error: granted.error };
  const agents = await listAgents(deps.sql, userId);
  const agent = agents.find((a) => a.id === ids.agent);
  return agent ? { ok: true, agent } : { ok: false, error: "Could not create the model." };
}

export async function updateAgent(
  sql: Sql,
  userId: string,
  agentId: string,
  patch: { writeback?: string; enabled?: boolean; apiKey?: string; capabilities?: unknown },
  secret: string | null,
): Promise<{ ok: boolean; error?: string }> {
  const a = await loadAgent(sql, userId, agentId);
  if (!a) return { ok: false, error: "Model not found." };
  if (patch.capabilities !== undefined) {
    const caps = normalizeCapabilities(patch.capabilities);
    if (!caps) return { ok: false, error: "Choose at least one use for this key (chat or voice)." };
    await sql`update model_agents set capabilities = ${`{${caps.join(",")}}`}::text[] where id = ${agentId} and user_id = ${userId}`;
  }
  if (patch.writeback !== undefined) {
    if (!WRITEBACKS.includes(patch.writeback)) return { ok: false, error: "Unknown write-back policy." };
    await sql`update model_agents set writeback = ${patch.writeback} where id = ${agentId} and user_id = ${userId}`;
  }
  if (patch.enabled !== undefined) {
    await sql`update model_agents set enabled = ${patch.enabled} where id = ${agentId} and user_id = ${userId}`;
  }
  if (patch.apiKey !== undefined) {
    const key = patch.apiKey.trim();
    if (key.length < 8 || key.length > 400) return { ok: false, error: "Enter the provider API key." };
    if (!secret) return { ok: false, error: "The server has no secret configured for sealing API keys." };
    await sql`update model_agents set credential_enc = ${await sealKey(key, secret)} where id = ${agentId} and user_id = ${userId}`;
  }
  return { ok: true };
}

export async function deleteAgent(sql: Sql, userId: string, agentId: string): Promise<boolean> {
  const a = await loadAgent(sql, userId, agentId);
  if (!a) return false;
  // Cascades to the agent, its grants and its chats' transcripts; chat memories stay in the brain.
  await sql`delete from connectors where id = ${a.connector_id} and user_id = ${userId}`;
  return true;
}

export async function listChats(sql: Sql, userId: string, agentId?: string | null, limit = 50): Promise<ChatSummary[]> {
  const rows = await sql<{
    id: string; agent_id: string; title: string; summary: string; status: string; last_message_at: unknown; memory_id: string | null;
  }>`
    select id, agent_id, title, summary, status, last_message_at, memory_id from hub_chats
     where user_id = ${userId} and (${agentId ?? null}::text is null or agent_id = ${agentId ?? null})
     order by last_message_at desc limit ${Math.min(Math.max(limit, 1), 200)}
  `;
  return rows.map((r) => ({
    id: r.id, agentId: r.agent_id, title: r.title, summary: r.summary, status: r.status as "open" | "closed",
    lastMessageAt: iso(r.last_message_at), memoryId: r.memory_id,
  }));
}

export async function getChat(
  sql: Sql,
  userId: string,
  chatId: string,
): Promise<{ chat: ChatSummary; messages: { id: string; role: "user" | "assistant"; content: string; createdAt: string }[] } | null> {
  const chats = await sql<{ id: string }>`select id from hub_chats where id = ${chatId} and user_id = ${userId}`;
  if (!chats[0]) return null;
  const [chat] = (await listChats(sql, userId, null, 200)).filter((c) => c.id === chatId);
  if (!chat) return null;
  const msgs = await sql<{ id: string; role: string; content: string; created_at: unknown }>`
    select id, role, content, created_at from hub_messages where chat_id = ${chatId} and user_id = ${userId} order by created_at, id
  `;
  return {
    chat,
    messages: msgs.map((m) => ({ id: m.id, role: m.role as "user" | "assistant", content: m.content, createdAt: iso(m.created_at) })),
  };
}

/** Insert (or refresh) the chat's memory inside the agent's home branch. */
async function writeChatMemory(sql: Sql, a: AgentRow, chatId: string, memoryId: string | null, title: string, body: string): Promise<string> {
  const tags = JSON.stringify(["chat", a.display_name.toLowerCase()]);
  if (memoryId) {
    await sql`
      update memories set title = ${title}, body = ${body}, ai_summary = ${body.slice(0, 280)}, updated_at = now()
       where id = ${memoryId} and user_id = ${a.user_id}
    `;
    return memoryId;
  }
  const id = newId();
  await sql`
    insert into memories (id, user_id, title, body, memory_type, tags_json, ai_summary, owner_branch_id)
    values (${id}, ${a.user_id}, ${title}, ${body}, ${"text"}, ${tags}, ${body.slice(0, 280)}, ${a.home_branch_id})
  `;
  await sql`insert into memory_concepts (user_id, memory_id, concept_id) values (${a.user_id}, ${id}, ${a.home_branch_id}) on conflict do nothing`;
  await sql`
    insert into connections (id, user_id, source_type, source_id, target_type, target_id, strength, reason, status)
    values (${newId()}, ${a.user_id}, 'memory', ${id}, 'concept', ${a.home_branch_id}, 0.7, ${"chat: " + a.display_name}, 'accepted')
  `;
  await sql`update hub_chats set memory_id = ${id}, branch_id = ${a.home_branch_id} where id = ${chatId} and user_id = ${a.user_id}`;
  return id;
}

function transcriptBody(messages: { role: string; content: string }[], cap = 8000): string {
  const text = messages.map((m) => `${m.role === "user" ? "You" : "Model"}: ${m.content}`).join("\n\n");
  return text.length > cap ? `${text.slice(0, cap)}\n\n[transcript continues in the chat]` : text;
}

export async function sendMessage(
  deps: ConnectorDeps,
  userId: string,
  secret: string | null,
  input: { agentId: string; chatId?: string | null; text: string; channel?: HubCapability },
  fetchImpl?: typeof fetch,
): Promise<SendResult> {
  const text = (input.text ?? "").trim();
  if (!text) return { ok: false, error: "Say something first." };
  if (text.length > 8000) return { ok: false, error: "That message is too long." };
  if (!secret) return { ok: false, error: "The server has no secret configured for sealing API keys." };
  const sql = deps.sql;
  const a = await loadAgent(sql, userId, input.agentId);
  if (!a || a.connector_status !== "active") return { ok: false, error: "Model not found." };
  if (!a.enabled) return { ok: false, error: `${a.display_name} is turned off.` };
  const channel: HubCapability = input.channel ?? "chat";
  if (!allowsChannel(normalizeCapabilities(a.capabilities), channel)) {
    return { ok: false, error: `${a.display_name} is not set up for ${channel} use. Change its uses in the model hub.` };
  }
  const apiKey = await openKey(a.credential_enc, secret);
  if (!apiKey) return { ok: false, error: "The saved API key can no longer be read. Enter it again." };
  const who = principalOf(a);

  let chatId = input.chatId ?? null;
  let memoryId: string | null = null;
  if (chatId) {
    const rows = await sql<{ memory_id: string | null; agent_id: string }>`select memory_id, agent_id from hub_chats where id = ${chatId} and user_id = ${userId}`;
    if (!rows[0] || rows[0].agent_id !== a.id) return { ok: false, error: "Chat not found for this model." };
    memoryId = rows[0].memory_id;
  } else {
    chatId = newId();
    await sql`insert into hub_chats (id, user_id, agent_id, title) values (${chatId}, ${userId}, ${a.id}, ${titleFrom(text)})`;
  }
  await sql`insert into hub_messages (id, chat_id, user_id, role, content) values (${newId()}, ${chatId}, ${userId}, 'user', ${text})`;

  // The grant gate: scoped search is the only read of brain data on behalf of this model.
  const found = await searchBrain(deps, who, { query: text, scope: "memories", limit: 8 });
  const items = found.ok
    ? found.data.memories.filter((m) => m.id !== memoryId).map((m) => ({ id: m.id, title: m.title, snippet: m.snippet, tags: m.tags }))
    : [];
  const pack = buildContextPack(items);
  await recordAudit(sql, who, {
    action: "read",
    status: "allowed",
    toolName: "hub_send",
    detail: { chat_id: chatId, provider: a.provider, node_ids: pack.used.map((u) => u.id), context_chars: pack.text.length },
  });

  const history = await sql<{ role: string; content: string }>`
    select role, content from hub_messages where chat_id = ${chatId} and user_id = ${userId} order by created_at, id
  `;
  const turns: HubTurn[] = trimTurns(history.map((h) => ({ role: h.role as "user" | "assistant", content: h.content })));
  const result = await callProvider(
    { provider: a.provider as HubProvider, model: a.model, baseUrl: a.base_url, apiKey },
    composeSystem(pack.text),
    turns,
    { fetchImpl },
  );
  if (!result.ok) return { ok: false, error: result.error };

  await sql`insert into hub_messages (id, chat_id, user_id, role, content) values (${newId()}, ${chatId}, ${userId}, 'assistant', ${result.text})`;
  await sql`update hub_chats set last_message_at = now() where id = ${chatId} and user_id = ${userId}`;

  if (a.writeback === "auto") {
    const title = titleFrom(history[0]?.content ?? text);
    await writeChatMemory(sql, a, chatId, memoryId, title, transcriptBody([...history, { role: "assistant", content: result.text }]));
  }
  return { ok: true, chatId, reply: result.text, sentNodeIds: pack.used.map((u) => u.id), agent: a.display_name };
}

/**
 * Close a chat: ask the same model for a short summary, store it on the chat and (per the write-back policy)
 * save it into the brain. In review mode the memory is created here, which is the user's explicit approval.
 */
export async function closeChat(
  deps: ConnectorDeps,
  userId: string,
  secret: string | null,
  chatId: string,
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
  const sql = deps.sql;
  const rows = await sql<{ agent_id: string; memory_id: string | null; title: string }>`
    select agent_id, memory_id, title from hub_chats where id = ${chatId} and user_id = ${userId}
  `;
  const chat = rows[0];
  if (!chat) return { ok: false, error: "Chat not found." };
  const a = await loadAgent(sql, userId, chat.agent_id);
  if (!a) return { ok: false, error: "Model not found." };
  const msgs = await sql<{ role: string; content: string }>`
    select role, content from hub_messages where chat_id = ${chatId} and user_id = ${userId} order by created_at, id
  `;
  if (!msgs.length) return { ok: false, error: "This chat is empty." };
  let summary = "";
  const apiKey = secret ? await openKey(a.credential_enc, secret) : null;
  if (apiKey && a.enabled) {
    const r = await callProvider(
      { provider: a.provider as HubProvider, model: a.model, baseUrl: a.base_url, apiKey },
      "Summarize this conversation in 2 to 4 plain sentences: the topic, what was decided or concluded, and any open questions. No preamble.",
      [{ role: "user", content: transcriptBody(msgs, 12000) }],
      { maxTokens: 300, temperature: 0.2, fetchImpl },
    );
    if (r.ok) summary = r.text.trim();
  }
  if (!summary) summary = transcriptBody(msgs, 400);
  await sql`update hub_chats set summary = ${summary}, status = 'closed' where id = ${chatId} and user_id = ${userId}`;
  const body = a.writeback === "auto" ? `${summary}\n\n${transcriptBody(msgs)}` : summary;
  await writeChatMemory(sql, a, chatId, chat.memory_id, chat.title, body);
  return { ok: true, summary };
}

/** What the gate would send for a query, without calling any provider: the pre-send preview. */
export async function previewContext(
  deps: ConnectorDeps,
  userId: string,
  agentId: string,
  query: string,
): Promise<{ ok: true; items: { id: string; title: string }[] } | { ok: false; error: string }> {
  const a = await loadAgent(deps.sql, userId, agentId);
  if (!a) return { ok: false, error: "Model not found." };
  const found = await searchBrain(deps, principalOf(a), { query, scope: "memories", limit: 8 });
  if (!found.ok) return { ok: false, error: "Nothing to preview for that query." };
  return { ok: true, items: found.data.memories.map((m) => ({ id: m.id, title: m.title })) };
}

/** Checks a key without saving it: asks the provider which models the key may use. Errors never include the key. */
export async function testModelKey(
  t: { provider: string; baseUrl?: string | null; apiKey: string },
  fetchImpl?: typeof fetch,
): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  if (!isHubProvider(t.provider)) return { ok: false, error: "Pick a provider." };
  const apiKey = (t.apiKey ?? "").trim();
  if (apiKey.length < 8 || apiKey.length > 400) return { ok: false, error: "Enter the provider API key." };
  const baseUrl = t.baseUrl?.trim() || null;
  if (!resolveBaseUrl({ provider: t.provider, baseUrl })) return { ok: false, error: "That endpoint must be an https URL." };
  return discoverModel({ provider: t.provider, baseUrl, apiKey }, fetchImpl);
}
