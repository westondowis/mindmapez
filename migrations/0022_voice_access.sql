-- Owner-only voice access. Denied branches exclude descendants and linked memories.
alter table concepts add column if not exists access_policy text not null default 'allow';
alter table memories add column if not exists access_policy text not null default 'allow';
alter table concepts add column if not exists voice_pinned boolean not null default false;
