-- Voice drift and LLM refinement provenance (v6.13.6).
-- style_mode: 'rules' (deterministic, the default) or 'llm_refined' (a helper key wrote summary and avoid).
-- style_chars_since_llm / style_items_since_llm: new material ingested since the last verified LLM refinement.
-- style_baseline_snapshot_json: the rule-based profile as of the last rebuild, kept for one-tap "Revert to rules".
alter table user_settings
  add column if not exists style_mode text not null default 'rules',
  add column if not exists style_last_refined_at timestamptz,
  add column if not exists style_last_refined_provider text,
  add column if not exists style_last_refined_model text,
  add column if not exists style_chars_since_llm integer not null default 0,
  add column if not exists style_items_since_llm integer not null default 0,
  add column if not exists style_baseline_snapshot_json jsonb not null default '{}'::jsonb;

do $$
begin
  alter table user_settings add constraint user_settings_style_mode_check check (style_mode in ('rules', 'llm_refined'));
exception
  when duplicate_object then null;
end $$;
