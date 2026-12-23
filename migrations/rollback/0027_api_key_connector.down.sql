-- Reverses migrations/0027_api_key_connector.sql. Not run automatically.
-- Keys that 0027 revoked stay revoked; reissue them from the agent's card if they are needed again.
alter table api_keys drop constraint if exists api_keys_active_has_connector;
drop index if exists api_keys_connector_idx;
alter table api_keys drop column if exists connector_id;
