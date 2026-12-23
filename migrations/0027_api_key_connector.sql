-- Every personal API key belongs to exactly one connector (v6.13.0). The connector's grants decide
-- which branches the key may read, search and write, the same rules the MCP endpoint applies.
-- Keys created before this migration had no connector, so they had whole-brain access. They are
-- revoked here so no unscoped key stays live; the owner reissues each agent's key from its card.
-- The check constraint makes an active key without a connector impossible, even from a bad insert.
-- Additive apart from that revocation and idempotent. Reverse with
-- migrations/rollback/0027_api_key_connector.down.sql (not auto-applied).
alter table api_keys add column if not exists connector_id text references connectors (id) on delete cascade;

update api_keys set revoked_at = now() where connector_id is null and revoked_at is null;

alter table api_keys drop constraint if exists api_keys_active_has_connector;
alter table api_keys add constraint api_keys_active_has_connector
  check (connector_id is not null or revoked_at is not null);

create index if not exists api_keys_connector_idx on api_keys (connector_id);
