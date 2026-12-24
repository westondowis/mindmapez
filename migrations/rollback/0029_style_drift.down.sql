alter table user_settings drop constraint if exists user_settings_style_mode_check;
alter table user_settings
  drop column if exists style_baseline_snapshot_json,
  drop column if exists style_items_since_llm,
  drop column if exists style_chars_since_llm,
  drop column if exists style_last_refined_model,
  drop column if exists style_last_refined_provider,
  drop column if exists style_last_refined_at,
  drop column if exists style_mode;
