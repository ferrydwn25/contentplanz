-- ============================================================================
-- ContentPlanz — 0001_init.sql (DRAF, belum diterapkan ke proyek mana pun)
-- ============================================================================
-- Skema awal Supabase untuk migrasi dari Google Sheets + Google Apps Script.
--
-- Sumber kebenaran:
--   * Header 23 tab Sheets live "Content Plan - Database", dibaca 11 Des 2026
--     (migration-gas-live/sheets/HEADERS.md). Jumlah baris data di komentar
--     per tabel adalah perkiraan per 11 Des 2026 (sel non-kosong kolom A - 1).
--   * Rekonsiliasi Fase 0a (migration-gas-live/RECONCILIATION.md).
--   * Fungsi GAS v17 yang pulih (gas-v17/BleamFeatures-v17-functions.gs) dan
--     kode GAS HEAD untuk semantik kolom.
--   * Inventaris migrasi (docs/MIGRATION-INVENTORY.md) bagian pemetaan tab.
--
-- Keputusan besar:
--   1. Sheet1 (kosong total) TIDAK dibuatkan tabel.
--   2. USERS dan SESSIONS TIDAK jadi tabel biasa. Autentikasi pindah ke
--      Supabase Auth (auth.users + JWT/refresh token). Pengganti USERS adalah
--      tabel profiles di bawah; password_hash/salt lama TIDAK dipindah
--      (SHA-256 satu arah tidak bisa diimpor — Ferry perlu membuat kata
--      sandi baru sekali untuk Supabase Auth, atau mode kompatibilitas
--      sementara yang belum diputuskan). SESSIONS tidak dibuat sama sekali;
--      8 baris sesi lama dibuang saat cutover.
--   3. Token OAuth TIDAK boleh terbaca klien. Metadata koneksi ada di
--      oauth_connections (tanpa kolom token); tokennya sendiri ada di
--      oauth_tokens dengan RLS aktif dan TANPA policy untuk anon maupun
--      authenticated — hanya service_role (server) yang bisa mengakses.
--      Di Sheets, kolom access_token/refresh_token OAUTH_CONNECTIONS memang
--      sengaja tidak diisi; token asli hidup di Script Properties dengan
--      kunci oauth_<brand>_<platform>_<userId> (skema v17). Saat migrasi
--      data, token di-key ulang per conn_id ke oauth_tokens.
--   4. Semua id dari Sheets dipertahankan sebagai text (bukan uuid) supaya
--      migrasi data tidak perlu memetakan ulang id: id lama campuran UUID,
--      'CMP-<timestamp>' (campaign), dan id dari platform (msg_id inbox).
--      Hanya oauth_tokens.id dan profiles.id yang uuid asli.
--   5. RLS aktif di SEMUA tabel. Policy awal konservatif untuk dashboard
--      satu pengguna: authenticated boleh baca/tulis tabel konten, anon
--      tidak boleh apa pun, oauth_tokens tanpa policy sama sekali.
--      PENTING: policy "authenticated boleh semua" ini HARUS diperketat
--      (per pemilik/brand) sebelum ContentPlanz dibuka multi-user.
--   6. Semua tabel punya created_at/updated_at timestamptz default now()
--      bila tab asalnya belum punya kolom setara; updated_at dijaga trigger.
--      Pengecualian: activity_log (log immutable; kolom timestamp adalah
--      padanan created_at, updated_at sengaja tidak dibuat).
--   7. Nilai kosong '' dari Sheets harus menjadi NULL saat migrasi data,
--      terutama untuk kolom FK, boolean, angka, dan jsonb (kode GAS menulis
--      '' untuk "tidak ada nilai", mis. tool_data dan engagement_rate).
-- ============================================================================

create extension if not exists pgcrypto;

-- Trigger bersama: jaga updated_at selalu segar pada setiap UPDATE.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ----------------------------------------------------------------------------
-- profiles — pengganti tab USERS (1 baris data per 11 Des 2026)
-- USERS lama: user_id, username, password_hash, salt, role, is_active,
-- created_at, updated_at. password_hash/salt TIDAK dipindah (lihat catatan
-- keputusan #2 di atas). id menunjuk auth.users; baris dibuat saat pengguna
-- pertama kali masuk lewat Supabase Auth.
-- ----------------------------------------------------------------------------
create table public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  username   text not null unique,
  role       text not null default 'admin',
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- settings — tab SETTINGS (0 baris data per 11 Des 2026)
-- Key-value sederhana. setting_value text (bukan jsonb): tidak ada bukti di
-- kode GAS bahwa nilainya JSON; bila nanti terbukti JSON, ubah lewat migrasi
-- berikutnya. created_at ditambahkan (tab asal hanya punya updated_at).
-- ----------------------------------------------------------------------------
create table public.settings (
  setting_key   text primary key,
  setting_value text,
  description   text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- accounts — tab ACCOUNTS (2 baris data per 11 Des 2026)
-- Akun media sosial per brand. target/current_followers bigint karena
-- jumlah pengikut bisa melewati batas integer.
-- ----------------------------------------------------------------------------
create table public.accounts (
  account_id        text primary key,
  brand_name        text not null,
  platform          text not null,
  account_name      text,
  username          text,
  profile_url       text,
  niche             text,
  account_type      text,
  target_followers  bigint,
  current_followers bigint,
  account_status    text,
  notes             text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index accounts_brand_platform_idx
  on public.accounts (brand_name, platform);

-- ----------------------------------------------------------------------------
-- campaigns — tab CAMPAIGNS (0 baris data per 11 Des 2026)
-- campaign_id text: kode GAS v17 membuat id 'CMP-' || Date.now() bila kosong.
-- created_at/updated_at ditambahkan: saveCampaign v17 menulis created_at
-- padahal header live tidak punya kolom itu.
-- ----------------------------------------------------------------------------
create table public.campaigns (
  campaign_id text primary key,
  name        text not null,
  start_date  date,
  end_date    date,
  status      text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index campaigns_status_idx on public.campaigns (status);

-- ----------------------------------------------------------------------------
-- oauth_connections — tab OAUTH_CONNECTIONS (12 baris data per 11 Des 2026)
-- HANYA metadata koneksi. Kolom access_token/refresh_token dari header live
-- SENGAJA tidak dibuat di sini; token tinggal di oauth_tokens (server saja).
-- expires_at dipertahankan di metadata karena dashboard perlu tahu kapan
-- koneksi kedaluwarsa tanpa menyentuh token.
-- Unik per (brand_name, platform, platform_user_id) untuk multi-channel
-- YouTube (Babol Global + Indo); parsial karena koneksi lama bisa tanpa
-- platform_user_id (kunci token legacy tanpa userId).
-- ----------------------------------------------------------------------------
create table public.oauth_connections (
  conn_id          text primary key,
  brand_name       text not null,
  platform         text not null,
  platform_user_id text,
  username         text,
  expires_at       timestamptz,
  status           text,
  connected_at     timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index oauth_connections_brand_platform_user_uidx
  on public.oauth_connections (brand_name, platform, platform_user_id)
  where platform_user_id is not null;
create index oauth_connections_brand_platform_idx
  on public.oauth_connections (brand_name, platform);
create index oauth_connections_status_idx
  on public.oauth_connections (status);

-- ----------------------------------------------------------------------------
-- oauth_tokens — BARU, tidak ada tab asalnya (token dulu di Script
-- Properties GAS, kunci oauth_<brand>_<platform>_<userId>).
-- Satu baris per koneksi (unik per connection_id). RLS aktif TANPA policy
-- untuk anon/authenticated: hanya service_role yang bisa membaca/menulis.
-- brand_name/platform/platform_user_id diduplikasi dari koneksi supaya
-- server bisa mencari token tanpa join dan supaya asal token tetap jelas
-- bila baris koneksi terhapus.
-- ----------------------------------------------------------------------------
create table public.oauth_tokens (
  id               uuid primary key default gen_random_uuid(),
  connection_id    text not null unique
                     references public.oauth_connections (conn_id)
                     on delete cascade,
  brand_name       text not null,
  platform         text not null,
  platform_user_id text,
  access_token     text,
  refresh_token    text,
  expires_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index oauth_tokens_brand_platform_idx
  on public.oauth_tokens (brand_name, platform);

-- ----------------------------------------------------------------------------
-- brand_context — tab BRAND_CONTEXT (7 baris data per 11 Des 2026)
-- brand_name unik: getBrandContext/saveBrandContext v17 mencari dan
-- meng-upsert per brand_name, bukan per brand_id.
-- context_json jsonb DITAMBAHKAN di luar header live: fungsi v17 membaca
-- JSON.parse(row.context_json) dan menulis JSON.stringify(context), padahal
-- header live BRAND_CONTEXT tidak punya kolom context_json — kolom itu
-- hidup di kode, bukan di sheet. Kolom teks terstruktur (niche, guidelines,
-- hook_formulas, learned_patterns, dst.) dipertahankan apa adanya; kode
-- AiAgent menggabungkannya sebagai string, jadi text, bukan jsonb.
-- created_at ditambahkan (tab asal hanya punya updated_at).
-- ----------------------------------------------------------------------------
create table public.brand_context (
  brand_id            text primary key,
  brand_name          text not null unique,
  niche               text,
  target_audience     text,
  tone_of_voice       text,
  product_or_core_hook text,
  mood                text,
  guidelines          text,
  narrative_style     text,
  hook_formulas       text,
  learned_patterns    text,
  pillar_learning     text,
  context_json        jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- schedule_slots — tab SCHEDULE_SLOTS (10 baris data per 11 Des 2026)
-- time_slot text format 'HH:MM' dua digit (Database.gs memformat nilai jam
-- Sheets menjadi "HH:mm"; kode antrean otomatis memotong 5 karakter pertama).
-- Sengaja text, bukan time, supaya format dua digit yang diwajibkan jalur
-- publish (mis. '09:00', bukan '9:00') tidak berubah bentuk.
-- mon..sun dan is_active boolean: VercelBridge menulis true boolean,
-- Code.gs membaca lewat _slotDayOn_ yang toleran terhadap 'TRUE'/true.
-- created_at/updated_at ditambahkan (tab asal tidak punya keduanya).
-- ----------------------------------------------------------------------------
create table public.schedule_slots (
  slot_id    text primary key,
  brand_name text not null,
  time_slot  text not null
               check (time_slot ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  mon        boolean not null default true,
  tue        boolean not null default true,
  wed        boolean not null default true,
  thu        boolean not null default true,
  fri        boolean not null default true,
  sat        boolean not null default true,
  sun        boolean not null default true,
  is_active  boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index schedule_slots_brand_active_idx
  on public.schedule_slots (brand_name, is_active);

-- ----------------------------------------------------------------------------
-- media_library — tab MEDIA_LIBRARY (16 baris data per 11 Des 2026)
-- type text (mis. image/video; nama kolom dipertahankan dari header live).
-- uploaded_at adalah padanan created_at; updated_at ditambahkan.
-- file_url untuk sekarang tetap URL (Drive); bila biner pindah ke Supabase
-- Storage/R2, kolom ini menjadi path bucket.
-- ----------------------------------------------------------------------------
create table public.media_library (
  media_id    text primary key,
  brand_name  text,
  file_name   text,
  file_url    text,
  type        text,
  uploaded_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index media_library_brand_idx on public.media_library (brand_name);

-- ----------------------------------------------------------------------------
-- feed_layout — tab FEED_LAYOUT (1 baris data per 11 Des 2026)
-- Satu baris per brand+platform; ordered_ids jsonb array id konten
-- (VercelBridge menulis JSON.stringify, membaca JSON.parse).
-- created_at ditambahkan (tab asal hanya punya updated_at).
-- ----------------------------------------------------------------------------
create table public.feed_layout (
  layout_id   text primary key,
  brand_name  text not null,
  platform    text not null,
  ordered_ids jsonb not null default '[]'::jsonb
                check (jsonb_typeof(ordered_ids) = 'array'),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (brand_name, platform)
);

-- ----------------------------------------------------------------------------
-- contents — tab CONTENTS (40 kolom; 39 baris data per ringkasan 11 Des 2026)
-- Tabel inti rencana + antrean publish.
-- Catatan tipe:
--   * production_date/scheduled_date date (Database.gs memformat tanggal
--     Sheets menjadi yyyy-MM-dd); scheduled_time text 'HH:MM' dua digit,
--     sama seperti schedule_slots.time_slot.
--   * published_date timestamptz: VercelBridge menulis
--     new Date().toISOString() saat menandai Published, jadi ini timestamp,
--     bukan tanggal polos.
--   * priority text: tidak ada bukti nilainya numerik di kode GAS.
--   * publish_attempts integer, uploaded_bytes bigint (video besar > 2 GB
--     melewati batas integer), large_upload/made_for_kids boolean.
--   * youtube_conn_id FK ke oauth_connections: penentu channel YouTube per
--     postingan (multi-channel Babol); NULL berarti jalur legacy per brand.
--   * account_id/campaign_id FK; nilai '' dari Sheets harus jadi NULL saat
--     migrasi data atau FK akan menolak barisnya.
-- Kolom worker_* adalah status klaim worker upload besar (GitHub Actions).
-- ----------------------------------------------------------------------------
create table public.contents (
  content_id          text primary key,
  brand_name          text not null,
  account_id          text references public.accounts (account_id)
                        on delete set null,
  platform            text,
  campaign_id         text references public.campaigns (campaign_id)
                        on delete set null,
  content_title       text,
  content_description text,
  content_pillar      text,
  content_type        text,
  content_format      text,
  content_category    text,
  caption             text,
  hashtag             text,
  script              text,
  content_reference   text,
  production_date     date,
  scheduled_date      date,
  scheduled_time      text
                        check (scheduled_time is null
                               or scheduled_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  published_date      timestamptz,
  content_status      text,
  priority            text,
  responsible_person  text,
  video_url           text,
  thumbnail_url       text,
  notes               text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  youtube_privacy     text,
  made_for_kids       boolean,
  platform_post_id    text,
  publish_error       text,
  publish_attempts    integer not null default 0,
  next_retry_at       timestamptz,
  large_upload        boolean not null default false,
  upload_session_uri  text,
  uploaded_bytes      bigint not null default 0,
  worker_claimed_at   timestamptz,
  worker_last_seen    timestamptz,
  worker_run_id       text,
  youtube_conn_id     text references public.oauth_connections (conn_id)
                        on delete set null
);
create index contents_brand_scheduled_idx
  on public.contents (brand_name, scheduled_date, scheduled_time);
create index contents_status_scheduled_idx
  on public.contents (content_status, scheduled_date, scheduled_time);
create index contents_platform_idx on public.contents (platform);
create index contents_account_idx on public.contents (account_id);
create index contents_campaign_idx on public.contents (campaign_id);
create index contents_youtube_conn_idx on public.contents (youtube_conn_id);
-- Antrean worker video besar: hanya baris large_upload yang relevan.
create index contents_large_upload_idx
  on public.contents (content_status, created_at)
  where large_upload;

-- ----------------------------------------------------------------------------
-- content_metrics — tab CONTENT_METRICS (14 kolom, 0 baris data 11 Des 2026)
-- Metrik per postingan hasil sync Instagram (Best Time to Post v1).
-- views/likes/comments/shares/saves bigint (views bisa besar);
-- engagement_rate numeric (BestTime menulis '' bila belum dihitung —
-- migrasi data harus mengubahnya jadi NULL).
-- content_id FK boleh NULL: baris sync IG bisa ada sebelum kontennya
-- terhubung ke baris contents. created_at ditambahkan (tab asal punya
-- updated_at + recorded_at, belum punya created_at).
-- ----------------------------------------------------------------------------
create table public.content_metrics (
  metric_id          text primary key,
  content_id         text references public.contents (content_id)
                       on delete cascade,
  views              bigint,
  likes              bigint,
  comments           bigint,
  shares             bigint,
  saves              bigint,
  brand_name         text,
  platform           text,
  engagement_rate    numeric,
  recorded_at        timestamptz,
  instagram_media_id text,
  published_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index content_metrics_content_recorded_idx
  on public.content_metrics (content_id, recorded_at);
create index content_metrics_brand_platform_idx
  on public.content_metrics (brand_name, platform);
create index content_metrics_instagram_media_idx
  on public.content_metrics (instagram_media_id);

-- ----------------------------------------------------------------------------
-- account_metrics — tab ACCOUNT_METRICS (0 baris data per 11 Des 2026)
-- Header live: metric_id, account_id, date, followers, total_views
-- (Config.gs usang menyebut following/posts/engagement_rate — tidak dipakai;
-- header live yang menang). "date" date (snapshot harian).
-- created_at/updated_at ditambahkan.
-- ----------------------------------------------------------------------------
create table public.account_metrics (
  metric_id   text primary key,
  account_id  text references public.accounts (account_id)
                on delete cascade,
  date        date,
  followers   bigint,
  total_views bigint,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index account_metrics_account_date_idx
  on public.account_metrics (account_id, date);

-- ----------------------------------------------------------------------------
-- unified_inbox — tab UNIFIED_INBOX (20 kolom live, 2 baris data 11 Des 2026)
-- Header live 20 kolom dipakai apa adanya, termasuk replied_at yang tidak
-- ada di daftar INBOX_HEADERS kode (19 kolom). msg_id text: id dari
-- platform, bukan UUID buatan sendiri. parent_id self-FK untuk rantai
-- balasan; deferrable karena balasan bisa tersync sebelum induknya.
-- reported boolean (semantiknya flag moderasi, walau tanpa awalan is_).
-- created_at/updated_at ditambahkan (received_at/replied_at adalah waktu
-- kejadian di platform, bukan waktu baris dibuat/diubah di sini).
-- ----------------------------------------------------------------------------
create table public.unified_inbox (
  msg_id            text primary key,
  brand_name        text,
  platform          text,
  post_id           text,
  post_title        text,
  sender_username   text,
  comment_text      text,
  reply_text        text,
  status            text,
  received_at       timestamptz,
  replied_at        timestamptz,
  msg_type          text,
  parent_id         text references public.unified_inbox (msg_id)
                      on delete set null
                      deferrable initially deferred,
  is_read           boolean not null default false,
  like_count        integer not null default 0,
  reply_count       integer not null default 0,
  is_hidden         boolean not null default false,
  is_deleted        boolean not null default false,
  reported          boolean not null default false,
  platform_reply_id text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index unified_inbox_brand_read_idx
  on public.unified_inbox (brand_name, is_read, received_at desc);
create index unified_inbox_platform_status_idx
  on public.unified_inbox (platform, status);
create index unified_inbox_parent_idx on public.unified_inbox (parent_id);
create index unified_inbox_post_idx on public.unified_inbox (post_id);

-- ----------------------------------------------------------------------------
-- notifications — tab NOTIFICATIONS (0 baris data per 11 Des 2026)
-- Header live: notif_id, date, message, is_read. Tidak ada brand_name
-- (getNotifications v17 sendiri mencatat tidak bisa disaring per brand).
-- "date" timestamptz: tidak ada bukti nilainya tanggal polos; timestamp
-- mempertahankan informasi bila ternyata ada jamnya. created_at/updated_at
-- ditambahkan.
-- ----------------------------------------------------------------------------
create table public.notifications (
  notif_id   text primary key,
  date       timestamptz,
  message    text,
  is_read    boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index notifications_unread_idx
  on public.notifications (is_read, date desc);

-- ----------------------------------------------------------------------------
-- activity_log — tab ACTIVITY_LOG (3065 baris data per 11 Des 2026)
-- Log audit semua aksi, termasuk login_failed yang dipakai rate limit
-- Auth.gs (details berisi username untuk aksi login). details text, bukan
-- jsonb: isinya string bebas/username, bukan JSON terstruktur.
-- Tanpa updated_at: log immutable; timestamp adalah padanan created_at.
-- ----------------------------------------------------------------------------
create table public.activity_log (
  activity_id text primary key,
  timestamp   timestamptz not null default now(),
  action      text not null,
  module      text,
  details     text
);
create index activity_log_action_timestamp_idx
  on public.activity_log (action, timestamp desc);
create index activity_log_module_timestamp_idx
  on public.activity_log (module, timestamp desc);

-- ----------------------------------------------------------------------------
-- import_log — tab IMPORT_LOG (0 baris data per 11 Des 2026)
-- Header live: log_id, date, status, rows_processed. "date" timestamptz
-- dengan alasan yang sama seperti notifications.date.
-- created_at/updated_at ditambahkan.
-- ----------------------------------------------------------------------------
create table public.import_log (
  log_id         text primary key,
  date           timestamptz,
  status         text,
  rows_processed bigint,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index import_log_status_date_idx
  on public.import_log (status, date desc);

-- ----------------------------------------------------------------------------
-- ai_conversations — tab AI_CONVERSATIONS (0 baris data per 11 Des 2026)
-- Percakapan Planz AI. username dipertahankan dari header live (kunci
-- kepemilikan di kode GAS); penautan ke profiles/auth.users bisa
-- ditambahkan belakangan bila dashboard jadi multi-user.
-- ----------------------------------------------------------------------------
create table public.ai_conversations (
  conversation_id text primary key,
  username        text,
  brand_name      text,
  title           text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index ai_conversations_username_updated_idx
  on public.ai_conversations (username, updated_at desc);
create index ai_conversations_brand_idx
  on public.ai_conversations (brand_name);

-- ----------------------------------------------------------------------------
-- ai_messages — tab AI_MESSAGES (0 baris data per 11 Des 2026)
-- tool_data jsonb: AiAgent menulis JSON.stringify(toolData) dan membacanya
-- dengan JSON.parse; tapi ia juga menulis '' untuk pesan tanpa tool —
-- migrasi data harus mengubah '' menjadi NULL. updated_at ditambahkan
-- (tab asal hanya punya created_at).
-- ----------------------------------------------------------------------------
create table public.ai_messages (
  message_id      text primary key,
  conversation_id text not null
                    references public.ai_conversations (conversation_id)
                    on delete cascade,
  role            text,
  content         text,
  tool            text,
  tool_data       jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index ai_messages_conversation_created_idx
  on public.ai_messages (conversation_id, created_at);

-- ----------------------------------------------------------------------------
-- ai_quota — tab AI_QUOTA (1 baris data per 11 Des 2026)
-- Kuota Planz AI 60 request / jendela rolling 24 jam per username
-- (AiAgent mencari dan meng-update per username, jadi username PK).
-- created_at ditambahkan (tab asal punya window_start + updated_at).
-- ----------------------------------------------------------------------------
create table public.ai_quota (
  username      text primary key,
  window_start  timestamptz,
  request_count integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- project_tasks — tab PROJECT_TASKS (0 baris data per 11 Des 2026)
-- Kanban proyek. due_date date (Projects.gs memotong nilai menjadi
-- YYYY-MM-DD). linked_content_ids jsonb array content_id (ditulis
-- JSON.stringify, dibaca JSON.parse; tanpa FK formal karena array).
-- status/approval_status text tanpa CHECK: nilai pastinya hidup di
-- frontend/Kanban dan belum terverifikasi dari data live (0 baris);
-- CHECK yang salah akan menolak data sah saat migrasi.
-- ----------------------------------------------------------------------------
create table public.project_tasks (
  task_id            text primary key,
  brand_name         text,
  title              text not null,
  description        text,
  image_url          text,
  assignee           text,
  status             text,
  approval_status    text,
  due_date           date,
  linked_content_ids jsonb not null default '[]'::jsonb
                       check (jsonb_typeof(linked_content_ids) = 'array'),
  created_by         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index project_tasks_brand_status_idx
  on public.project_tasks (brand_name, status);
create index project_tasks_assignee_idx
  on public.project_tasks (assignee);

-- ----------------------------------------------------------------------------
-- project_comments — tab PROJECT_COMMENTS (0 baris data per 11 Des 2026)
-- updated_at ditambahkan (tab asal hanya punya created_at).
-- ----------------------------------------------------------------------------
create table public.project_comments (
  comment_id   text primary key,
  task_id      text not null
                 references public.project_tasks (task_id)
                 on delete cascade,
  author       text,
  comment_text text,
  comment_type text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index project_comments_task_created_idx
  on public.project_comments (task_id, created_at);

-- ============================================================================
-- Trigger updated_at untuk semua tabel yang punya kolom updated_at
-- (semua kecuali activity_log yang immutable).
-- ============================================================================
do $$
declare
  t text;
begin
  foreach t in array array[
    'profiles', 'settings', 'accounts', 'campaigns', 'oauth_connections',
    'oauth_tokens', 'brand_context', 'schedule_slots', 'media_library',
    'feed_layout', 'contents', 'content_metrics', 'account_metrics',
    'unified_inbox', 'notifications', 'import_log', 'ai_conversations',
    'ai_messages', 'ai_quota', 'project_tasks', 'project_comments'
  ]
  loop
    execute format(
      'create trigger %I before update on public.%I
         for each row execute function public.set_updated_at()',
      t || '_set_updated_at', t
    );
  end loop;
end;
$$;

-- ============================================================================
-- Row Level Security
-- ============================================================================
-- RLS aktif di semua tabel. anon tidak dapat policy apa pun (tidak bisa
-- baca/tulis). authenticated (pengguna dashboard yang sudah login) boleh
-- baca/tulis tabel konten — dashboard satu pengguna untuk sekarang.
-- profiles dibatasi baris milik sendiri. oauth_tokens TANPA policy sama
-- sekali: hanya service_role (server, melewati RLS) yang bisa mengakses.
-- PERINGATAN: policy authenticated-serba-boleh ini wajib diperketat per
-- pemilik/brand sebelum ContentPlanz dibuka untuk multi-user.
-- ============================================================================
do $$
declare
  t text;
begin
  foreach t in array array[
    'profiles', 'settings', 'accounts', 'campaigns', 'oauth_connections',
    'oauth_tokens', 'brand_context', 'schedule_slots', 'media_library',
    'feed_layout', 'contents', 'content_metrics', 'account_metrics',
    'unified_inbox', 'notifications', 'activity_log', 'import_log',
    'ai_conversations', 'ai_messages', 'ai_quota', 'project_tasks',
    'project_comments'
  ]
  loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end;
$$;

-- Tabel konten: authenticated boleh semua operasi (RLS tetap gerbangnya).
do $$
declare
  t text;
begin
  foreach t in array array[
    'settings', 'accounts', 'campaigns', 'oauth_connections',
    'brand_context', 'schedule_slots', 'media_library', 'feed_layout',
    'contents', 'content_metrics', 'account_metrics', 'unified_inbox',
    'notifications', 'activity_log', 'import_log', 'ai_conversations',
    'ai_messages', 'ai_quota', 'project_tasks', 'project_comments'
  ]
  loop
    execute format(
      'create policy %I on public.%I
         for all to authenticated
         using (true) with check (true)',
      t || '_authenticated_all', t
    );
    execute format(
      'grant select, insert, update, delete on public.%I to authenticated', t
    );
  end loop;
end;
$$;

-- profiles: pengguna hanya melihat/mengubah barisnya sendiri.
create policy profiles_own_row
  on public.profiles
  for all to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());
grant select, insert, update, delete on public.profiles to authenticated;

-- oauth_tokens: tidak ada policy untuk anon/authenticated, dan grant-nya
-- dicabut eksplisit. Hanya service_role yang boleh menyentuh token.
revoke all on public.oauth_tokens from anon, authenticated;
grant all on public.oauth_tokens to service_role;

-- ============================================================================
-- Catatan yang sengaja TIDAK dibuat di migrasi ini:
--   * Tabel users/sessions (digantikan Supabase Auth + profiles).
--   * Tabel untuk Sheet1 (tab kosong).
--   * Kolom access_token/refresh_token di oauth_connections (token hanya
--     di oauth_tokens, server saja).
--   * CHECK constraint untuk status/priority/platform dsb.: nilai sahnya
--     belum terverifikasi dari data live; ditambahkan setelah data masuk
--     dan nilai nyatanya terlihat.
--   * Fungsi RPC (due_posts, klaim worker, mark_publish_result atomik):
--     menyusul di migrasi berikutnya bersama API baru.
-- ============================================================================
