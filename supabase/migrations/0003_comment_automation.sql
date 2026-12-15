-- Otomasi keyword komentar (adopsi NeuraGrowth/Repliz, 15 Des 2026).
-- Dua level: per akun (scope_level='account') dan per postingan
-- (scope_level='post', platform_post_id terisi). Default TIDAK aktif:
-- tidak ada balasan nyata sebelum Ferry membuat + mengaktifkan aturan.
-- TikTok tidak bisa ikut: scope app hanya user.info.basic,
-- video.publish, video.upload (tidak ada scope komentar).

create table public.comment_automations (
  automation_id    text primary key,
  name             text not null default '',
  scope_level      text not null default 'account'
                     check (scope_level in ('account', 'post')),
  connection_id    text not null
                     references public.oauth_connections (conn_id)
                     on delete cascade,
  brand_name       text not null default '',
  platform         text not null,
  content_id       text references public.contents (content_id)
                     on delete set null,
  platform_post_id text,
  keyword          text not null default '',
  match_type       text not null default 'contains'
                     check (match_type in ('contains', 'exact')),
  replies          jsonb not null default '[]'::jsonb,
  fallback_reply   text not null default '',
  fallback_enabled boolean not null default false,
  dm_reply         text not null default '',
  send_dm          boolean not null default false,
  skip_words       jsonb not null default '[]'::jsonb,
  delay_seconds    integer not null default 0
                     check (delay_seconds >= 0 and delay_seconds <= 3600),
  max_per_person   integer not null default 1
                     check (max_per_person >= 1 and max_per_person <= 20),
  is_active        boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index comment_automations_active_idx
  on public.comment_automations (is_active, platform);
create index comment_automations_connection_idx
  on public.comment_automations (connection_id);

-- Log eksekusi + anti-dobel: satu komentar hanya boleh diproses satu
-- kali per aturan (kecuali dry-run, yang tidak mengunci apa pun).
create table public.comment_automation_log (
  log_id              text primary key,
  automation_id       text not null
                        references public.comment_automations (automation_id)
                        on delete cascade,
  connection_id       text,
  platform            text not null,
  platform_post_id    text,
  platform_comment_id text not null,
  commenter_username  text not null default '',
  comment_text        text not null default '',
  matched_keyword     text not null default '',
  reply_text          text not null default '',
  status              text not null
                        check (status in
                          ('claimed', 'replied', 'dm_sent', 'skipped',
                           'failed', 'dry_run')),
  detail              text not null default '',
  created_at          timestamptz not null default now()
);

create unique index comment_automation_log_antidobel_uidx
  on public.comment_automation_log (automation_id, platform_comment_id)
  where status <> 'dry_run';

create index comment_automation_log_rule_person_idx
  on public.comment_automation_log (automation_id, commenter_username, status);
create index comment_automation_log_created_idx
  on public.comment_automation_log (created_at desc);

alter table public.comment_automations enable row level security;
alter table public.comment_automation_log enable row level security;
revoke all on public.comment_automations from anon;
revoke all on public.comment_automation_log from anon;
