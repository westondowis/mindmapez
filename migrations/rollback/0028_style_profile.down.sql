-- Reverses migrations/0028_style_profile.sql. Not run automatically.
-- The learned profile is derived data and is rebuilt on the next refresh; dropping it loses nothing else.
alter table user_settings drop column if exists style_include_imports;
alter table user_settings drop column if exists style_profile_json;
