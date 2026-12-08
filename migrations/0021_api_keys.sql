-- Personal API keys (v6.2.0): Bearer `mm_live_<base64url 32 bytes>` for agents calling /api/v1/*.
-- Only the sha256 hex digest is stored; the plaintext is shown to the owner once at creation.
-- Additive and idempotent. Reverse with migrations/rollback/0021_api_keys.down.sql (not auto-applied).
create table if not exists api_keys (
  id text primary key,
  user_id text not null references "user" ("id") on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null,
  scopes text[] not null default array['brain:read', 'brain:write']::text[],
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  constraint api_keys_name_len check (char_length(name) between 1 and 80),
  constraint api_keys_hash_hex check (key_hash ~ '^[0-9a-f]{64}$'),
  constraint api_keys_scopes_known check (scopes <@ array['brain:read', 'brain:write']::text[] and cardinality(scopes) > 0)
);
create unique index if not exists api_keys_key_hash_idx on api_keys (key_hash);
create index if not exists api_keys_user_idx on api_keys (user_id, created_at desc);
