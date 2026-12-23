-- Google account that Gemini Enterprise may use to reach this connector (v6.11.11).
-- Null means no Google access. Stored lower-case. At most one active connector per address
-- (partial unique index, so a revoked connector releases its address). Additive and idempotent.
-- Reverse with migrations/rollback/0026_connector_google_identity.down.sql (not auto-applied).
alter table connectors add column if not exists google_email text;
alter table connectors drop constraint if exists connectors_google_email_lowercase;
alter table connectors add constraint connectors_google_email_lowercase
  check (google_email is null or google_email = lower(google_email));
create unique index if not exists connectors_google_email_active_key
  on connectors (google_email) where google_email is not null and status = 'active';
