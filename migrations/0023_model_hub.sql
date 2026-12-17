-- Multi-model hub (v6.6.0): every connected LLM is an agent backed by a connector row, so branch grants,
-- scoped search and the hash-chained audit log are the existing connector machinery, not a second system.
-- Each chat is a memory in the agent's home branch; the transcript lives in hub_messages.
-- Additive and idempotent. Reverse with migrations/rollback/0023_model_hub.down.sql (not auto-applied).
alter table connectors drop constraint if exists connectors_kind_check;
alter table connectors add constraint connectors_kind_check check (kind in ('mcp_static', 'model_agent'));

create table if not exists model_agents (
  id               text primary key,
  user_id          text not null,
  connector_id     text not null references connectors (id) on delete cascade,
  provider         text not null check (provider in ('openai', 'anthropic', 'google', 'openai_compat')),
  model            text not null,
  base_url         text,
  display_name     text not null,
  home_branch_id   text not null references concepts (id) on delete cascade,
  writeback        text not null default 'auto' check (writeback in ('auto', 'summary', 'review')),
  enabled          boolean not null default true,
  credential_enc   text not null,
  created_at       timestamptz not null default now(),
  constraint model_agents_name_len check (char_length(display_name) between 1 and 60)
);
create unique index if not exists model_agents_connector_idx on model_agents (connector_id);
create index if not exists model_agents_user_idx on model_agents (user_id, created_at);

create table if not exists hub_chats (
  id               text primary key,
  user_id          text not null,
  agent_id         text not null references model_agents (id) on delete cascade,
  memory_id        text references memories (id) on delete set null,
  branch_id        text references concepts (id) on delete set null,
  title            text not null,
  summary          text not null default '',
  status           text not null default 'open' check (status in ('open', 'closed')),
  started_at       timestamptz not null default now(),
  last_message_at  timestamptz not null default now()
);
create index if not exists hub_chats_user_idx on hub_chats (user_id, last_message_at desc);
create index if not exists hub_chats_agent_idx on hub_chats (agent_id, last_message_at desc);

create table if not exists hub_messages (
  id          text primary key,
  chat_id     text not null references hub_chats (id) on delete cascade,
  user_id     text not null,
  role        text not null check (role in ('user', 'assistant')),
  content     text not null,
  created_at  timestamptz not null default now()
);
create index if not exists hub_messages_chat_idx on hub_messages (chat_id, created_at);
