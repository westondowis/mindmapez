-- Reverses migrations/0026_connector_google_identity.sql. Not run automatically.
drop index if exists connectors_google_email_active_key;
alter table connectors drop constraint if exists connectors_google_email_lowercase;
alter table connectors drop column if exists google_email;
