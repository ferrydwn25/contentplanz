# Inventaris Migrasi ContentPlanz — Supabase + Cloudflare + Monorepo

- **Tanggal:** 11 Des 2026
- **Diminta oleh:** Ferry Dwi Nurrochman (11 Des 2026)
- **Tujuan:** seluruh database pindah dari Google Sheets + Google Apps Script (GAS) ke Supabase; seluruh backend pindah (GAS + fungsi Vercel + worker GitHub Actions); hosting pindah ke Cloudflare di domain `contentplanz.cv`; seluruh artefak dijadikan SATU monorepo.
- **Sifat dokumen:** INVENTARIS + PETA MIGRASI SAJA. Tidak ada kode yang diubah, tidak ada akun/proyek yang dibuat, tidak ada data live yang disentuh, tidak ada deploy. Dokumen kerja lokal — **jangan commit/push sebelum diputuskan** (file ini dibuat di clone kerja, belum di-commit).
- **Sumber yang dibaca:** repo `ferrydwn25/contentplan`, HEAD `f9aeb8b` ("Tambah halaman Syarat & Ketentuan + tautan legal di layar login"). Detail lengkap per area ada di file kerja peneliti: `/tmp/mig-gas.md`, `/tmp/mig-api.md`, `/tmp/mig-frontend.md`.
- **Konektor yang tersedia:** Cloudflare — ada konektor resmi (`/opt/hatch/connectors/cloudflare/CONNECTOR.md`, kelola resource lewat Cloudflare API, perlu connect akun dulu; JANGAN connect sekarang). Supabase — TIDAK ada konektor resmi; TIDAK ada skill deploy Supabase/Cloudflare di katalog (hanya skill verifikasi GAS/API-key/OAuth yang terkait).

---

## 0. Ringkasan eksekutif — angka kunci

| Area | Angka |
|---|---|
| File GAS di repo | 11 file, 3.379 baris — semuanya berheader **DRAFT rekonstruksi**, BUKAN kode live |
| File GAS live | 13 file (repo kehilangan `YouTubePublish.gs` dan `BestTime.gs`) |
| Action GAS | 38 ter-route di repo `Code.gs` (12 GET + 26 POST) + 25 terdokumentasi tapi TIDAK ter-route di repo (5 Planz AI, 9 Inbox, 11 Projects Kanban) + 11 live-only (tidak ada di repo) = **~74 nama action** (termasuk alias dan beberapa duplikat semantik) |
| Tab Sheets (repo) | **22 tab** (+ `Sheet1` live yang isinya tidak diketahui) → ~21 tabel Supabase (USERS/SESSIONS digantikan Supabase Auth) |
| Selisih skema kritis | CONTENTS repo 27 kolom vs live **40 kolom** (13 kolom live tidak ada di repo; 8 terkonfirmasi dari pemakaian Vercel, 5 tidak diketahui); CONTENT_METRICS repo 9 vs live **14 kolom** (5 tidak diketahui) |
| Endpoint Vercel | **8 handler** `api/*.js` + 1 modul config (`apify-actors.js`, bukan endpoint) + **5 helper** `lib/*.js` |
| Env var (nama saja) | **18 nama**; 3 akan hilang (`GAS_WEB_APP_URL`, `GAS_API_SECRET`, `CRON_SECRET`), 15 tetap |
| Panggilan frontend | **21 titik fetch/navigasi** + **36 action** via `apiPost()` → `/api/gas-proxy`; 7 endpoint `/api/*` dipakai; **0 panggilan langsung ke GAS** dari browser |
| GitHub Actions | 2 workflow: `cron-publish.yml` (tiap jam) + `youtube-large-upload.yml` (tiap 30 mnt); worker `scripts/youtube-large-upload.js` (784 baris, ADA di repo) |
| Halaman legal | `public/privacy.html` (9 pasal, sejak 4 Des) + `public/terms.html` (13 pasal, baru 11 Des, commit `f9aeb8b`); keduanya ditautkan dari layar login |

---

## 1. PERINGATAN UTAMA — baca dulu sebelum memakai dokumen ini sebagai spesifikasi

1. **Repo `gas/` adalah DRAFT rekonstruksi, bukan kode live.** Setiap file berheader "disusun HANYA dari ringkasan browser atas proyek Apps Script asli" / "BELUM DIVERIFIKASI LEWAT DEPLOY". Live GAS v17 punya 13 file, repo hanya 11. **Jangan jadikan repo ini satu-satunya sumber kebenaran.**
2. **Skema Supabase final HARUS diambil dari header Sheets live, bukan dari `Config.gs` repo.** CONTENTS live 40 kolom vs repo 27; CONTENT_METRICS live 14 vs repo 9; `Sheet1` live tidak ada di repo.
3. **`getFullVercelBootstrapData` live mengembalikan DUAL keys** (kunci lama + kunci baru) yang TIDAK ada di repo `VercelBridge.gs`. Nama dan isi kunci kedua tidak diketahui dari repo — frontend membaca kedua bentuk kunci itu. Edge Function `bootstrap` tidak bisa ditulis benar sebelum live dibaca.
4. **Kunci token OAuth repo (`oauth_<brand>_<platform>`, tanpa `user_id`) bertentangan dengan kebutuhan multi-channel YouTube** (2 channel/brand akan saling menimpa). Live v17 pasti memakai skema berbeda — kunci Vault baru harus unik per `conn_id`.
5. **Ada aksi yang frontend sudah panggil tapi tidak ter-route di repo** (25 action AI/Inbox/Projects) dan **11 aksi live-only** — semuanya harus diimplementasikan di arsitektur baru meski tidak ada di repo.
6. **Tes live upload langsung YouTube 152 MB masih BELUM terbukti** (percobaan 9 Des gagal/tertunda di langkah pilih file). Setelah migrasi harus dites ulang di arsitektur baru. Vercel + GAS tetap jalan sampai cutover terbukti.

---

## 2. INVENTARIS GAS — route/action + pengganti di arsitektur baru

Router: `doGet`/`doPost` di `gas/Code.gs`. Body POST JSON `{action, secret ATAU session_token, ...}`. `login`/`logout`/`validate_session` bebas secret; aksi lain butuh secret valid ATAU sesi valid; setiap aksi dicatat ke `ACTIVITY_LOG`.

Konvensi kolom "Pengganti": **Edge Function** = Supabase Edge Function (Deno); **Worker** = Cloudflare Worker; **PostgREST** = REST API Supabase langsung + RLS; **Postgres Function** = fungsi SQL/plpgsql; **Cron** = `pg_cron` Supabase atau Cloudflare Cron Trigger.

### 2.1 GET yang ter-route di repo (12 action)

| # | Action | Handler | Yang dilakukan | Pengganti di arsitektur baru |
|---|---|---|---|---|
| G1 | `get_full_vercel_bootstrap_data` / alias `bootstrap` | `VercelBridge.gs:57` | Baca SEMUA tab sekaligus (13 kunci: settings, accounts, contents, campaigns, media, metrics, accountMetrics, notifications, scheduleSlots, brandContext, oauthConnections tanpa token, unifiedInbox, feedOrders) | Edge Function `bootstrap` — 1 query per tabel (paralel), kembalikan JSON yang sama; **dual keys live harus dipetakan dulu** |
| G2 | `get_data` | `VercelBridge.gs:131` | CRUD baca generik satu tab; OAUTH_CONNECTIONS selalu metadata saja | PostgREST + RLS (allowlist 14 tabel, blokir kolom token) |
| G3 | `get_dashboard_data` | `VercelBridge.gs:78` | Hitung konten per `content_status` + 10 konten `Ready` teratas | Edge Function `dashboard` / Postgres Function agregasi |
| G4 | `get_stats` | `VercelBridge.gs:97` | Agregasi ACCOUNT_METRICS + CONTENT_METRICS | Postgres Function `get_stats(brand)` via RPC |
| G5 | `get_brand_context` | `BleamFeatures.gs:90` | Baca 1 baris BRAND_CONTEXT | PostgREST tabel `brand_context` |
| G6 | `get_oauth_connections` | `BleamFeatures.gs:297` | Baca OAUTH_CONNECTIONS, metadata saja | PostgREST `oauth_connections` (tanpa kolom token) |
| G7 | `get_media_files` | `Media.gs:40` | Baca MEDIA_LIBRARY (filter brand) | PostgREST `media_library` + Supabase Storage |
| G8 | `get_unified_inbox` | `BleamFeatures.gs:375` | Baca UNIFIED_INBOX (filter brand) | PostgREST `unified_inbox` |
| G9 | `get_notifications` | `BleamFeatures.gs:387` | Baca NOTIFICATIONS (filter brand) | PostgREST `notifications` |
| G10 | `get_campaigns` | `BleamFeatures.gs:412` | Baca CAMPAIGNS | PostgREST `campaigns` |
| G11 | `oauth_tokens` (alias Vercel) | `Code.gs:318` | **Server-ke-server saja** — kembalikan access_token + refresh_token + expires_at per koneksi | Edge Function `oauth-tokens` (service-role only, JANGAN lewat browser) |
| G12 | `due_posts` (alias Vercel) | `VercelBridge.gs:195` | CONTENTS dengan `scheduled_date == date`, 2 digit pertama `scheduled_time == hour`, `content_status == 'Ready'` | Postgres Function `due_posts(date, hour)` |

### 2.2 POST yang ter-route di repo (26 action)

| # | Action | Handler | Yang dilakukan | Pengganti di arsitektur baru |
|---|---|---|---|---|
| P1 | `login` | `Auth.gs:187` | Rate limit 5 gagal/15 mnt; cek SHA-256(salt+':'+password); buat sesi UUID 24 jam di SESSIONS | Supabase Auth (JWT); hash lama tidak bisa dipindah — reset password sekali atau mode kompatibilitas sementara |
| P2 | `logout` | `Auth.gs:225` | Hapus baris SESSIONS untuk token itu | Supabase Auth sign-out + revoke refresh token |
| P3 | `validate_session` | `Auth.gs:240` | Validasi token SESSIONS + `is_active`; tidak memperpanjang sesi | Verifikasi JWT (`auth.getUser()`), tanpa round-trip tabel sesi |
| P4–P6 | `create` / `update` / `delete` | `VercelBridge.gs:147–180` | CRUD generik (14 tab allowlist; OAUTH_CONNECTIONS ditolak) | PostgREST + RLS |
| P7 | `publish_content` | `BleamFeatures.gs:242` | **STUB di repo** — selalu gagal simulated; publish nyata ada di Vercel | TIDAK ADA padanan GAS — publish pindah ke Cloudflare Worker (pengganti route Vercel) |
| P8 | `save_brand_context` | `BleamFeatures.gs:101` | Upsert BRAND_CONTEXT per `brand_name` | PostgREST `brand_context` (`upsert` on `brand_name`) |
| P9 | `save_oauth_connection` | `BleamFeatures.gs:267` | Simpan token ke Script Properties; upsert metadata OAUTH_CONNECTIONS (kolom token sengaja kosong) | Edge Function `oauth-connections` (service-role): tulis token ke Vault + upsert metadata, 1 transaksi |
| P10 | `delete_oauth_connection` / `disconnect_oauth` | `BleamFeatures.gs:305` | Hapus token dari Script Properties + hapus baris OAUTH_CONNECTIONS | Edge Function `oauth-connections` (hapus Vault + baris metadata) |
| P11 | `upload_media` / `upload_asset` | `Media.gs:53` | Decode base64 → validasi MIME (6 tipe) + maks 25 MB → folder Drive `ContentPlan_Assets` → insert MEDIA_LIBRARY | Supabase Storage (signed upload URL) + Edge Function pencatat metadata; cap 25 MB hilang |
| P12 | `mark_inbox_item_read` | `BleamFeatures.gs:382` | **BUG terdokumentasi:** tulis `status='Read'` sehingga item hilang dari filter; header Inbox.gs memerintahkan alihkan ke `inboxMarkRead` | PostgREST `PATCH unified_inbox is_read=true` (pakai semantik `inboxMarkRead`, bukan yang lama) |
| P13 | `mark_notification_read` | `BleamFeatures.gs:394` | Set `is_read=true` di NOTIFICATIONS | PostgREST `notifications` |
| P14 | `generate_ai_content` / `generate_batch` / `ai_caption` / `learn_brand_style` | `BleamFeatures.gs:130` | Ambil BRAND_CONTEXT → Gemini `gemini-2.0-flash` bila `GEMINI_API_KEY` ada, fallback template lokal berlabel `source:'template'` | Edge Function `generate-content` (panggil Gemini API) |
| P15 | `save_campaign` | `BleamFeatures.gs:416` | Upsert CAMPAIGNS per `campaign_id` | PostgREST `campaigns` |
| P16 | `save_composer_post` | `Code.gs:220` | Insert/update CONTENTS; `autoQueue=true` → cari slot kosong 30 hari ke depan (SCHEDULE_SLOTS + CONTENTS) | Edge Function `save-composer-post` (transaksi atomik cari slot + insert/update) |
| P17 | `delete_post` | `VercelBridge.gs` | Hapus 1 baris CONTENTS | PostgREST `DELETE contents` |
| P18–P19 | `save_feed_order` / `get_feed_order` | `VercelBridge.gs:340–370` | Simpan/baca urutan feed per brand+platform di FEED_LAYOUT (`ordered_ids` JSON array) | PostgREST `feed_layout` (`ordered_ids` jsonb) |
| P20 | `mark_published_by_cron` | `VercelBridge.gs:207` | Tandai `content_status='Published'` + `published_date` untuk daftar id (hanya bila status `'Ready'`) | Postgres Function `mark_published(ids)` — tapi jalur aktif adalah `mark_publish_result` (L1); samakan dulu dengan live |
| P21 | `sync_inbox_batch` | `Code.gs:342` | Insert komentar baru ke UNIFIED_INBOX (dedupe per `msg_id`), kolom lama 10 kolom | Edge Function `inbox-sync` (server-to-server); dedupe = `upsert(onConflict=msg_id)` |
| P22 | `reply_inbox` | `Code.gs:359` | Set UNIFIED_INBOX `status='Replied'`, `reply_text` | Edge Function `inbox-sync` (versi baru `inbox_save_reply` di §2.3) |
| P23–P25 | `add_slot` / `toggle_slot` / `delete_slot` | `VercelBridge.gs:228–248` | CRUD SCHEDULE_SLOTS | PostgREST `schedule_slots` |
| P26 | `delete_brand_context` | `Code.gs:365` | Hapus baris BRAND_CONTEXT per `brand_id` | PostgREST `brand_context` |

### 2.3 Aksi yang DIDOKUMENTASIKAN tapi TIDAK ter-route di `Code.gs` repo (frontend sudah memanggilnya via allowlist `api/gas-proxy.js` — harus diimplementasikan)

| Action | Handler (file) | Yang dilakukan | Pengganti di arsitektur baru |
|---|---|---|---|
| `ai_chat` | `AiAgent.gs:279` | Planz AI: kuota 60/24 jam; konteks Brand DNA + rencana 14 hari + analitik → 1 panggilan Gemini → parse JSON `{reply, tool, draft, ideas, query, plan}`; simpan pesan | Edge Function `planz-ai` (+ tabel `ai_conversations`, `ai_messages`, `ai_quota`) |
| `ai_improve` | `AiAgent.gs:383` | Perbaiki caption (mode shorter/longer/formal/casual/engaging/custom); kuota 60/24 jam | Edge Function `planz-ai` |
| `ai_list_conversations` | `AiAgent.gs:428` | 30 percakapan terakhir + status kuota | PostgREST `ai_conversations` |
| `ai_get_conversation` | `AiAgent.gs:446` | 1 percakapan + semua pesannya | PostgREST `ai_conversations` + `ai_messages` |
| `ai_delete_conversation` | `AiAgent.gs:475` | Hapus percakapan + semua pesannya (hanya milik user) | PostgREST (delete cascade) |
| `inbox_list` | `Inbox.gs:169` | Daftar UNIFIED_INBOX ternormalisasi (19 kolom, `is_read` boolean) | PostgREST `unified_inbox` |
| `inbox_thread` | `Inbox.gs:180` | 1 item + rantai induk (maks 10) + balasan | PostgREST `unified_inbox` (self-FK `parent_id`) |
| `inbox_mark_read` / `inbox_mark_unread` / `inbox_mark_all_read` | `Inbox.gs:225–238` | Set `is_read='1'/'0'` (status tidak disentuh) | PostgREST `unified_inbox` |
| `inbox_moderate` | `Inbox.gs:308` | **Server-side saja** — set `is_hidden`/`is_deleted`/`reported`/`like_count`/`reply_count` | Edge Function `inbox-server` (service-role only; jangan lewat proxy browser) |
| `inbox_sync_batch` | `Inbox.gs:259` | Versi baru `sync_inbox_batch` (19 kolom) | Edge Function `inbox-server` |
| `inbox_save_reply` | `Inbox.gs` | Simpan balasan + `platform_reply_id` | Edge Function `inbox-server` |
| `inbox_ai_draft` | `Inbox.gs` | Draf balasan AI (kuota Planz AI) | Edge Function `inbox-ai-draft` |
| `get_projects` / `create_task` / `update_task` / `move_task` / `link_post` / `unlink_post` / `submit_for_approval` / `approve_task` / `request_changes` / `add_comment` / `delete_task` | `Projects.gs` | Kanban: task + komentar + approval (`submit→pending→approved/changes_requested`); `link_post` auto-`Scheduled` | PostgREST `project_tasks` + `project_comments`; transisi approval sebagai Postgres Function (cek status, hindari race) |

Catatan: `AiAgent.gs`, `Inbox.gs`, `Projects.gs` adalah DRAFT repo yang **belum di-deploy live saat ditulis** — tidak diketahui apakah sekarang sudah live. Bila belum live, frontend memanggil action yang tidak ada (gagal) — perlu cek live.

### 2.4 Aksi LIVE yang TIDAK ADA di repo `gas/` (hanya diketahui dari pemanggil Vercel)

| # | Action | Pemanggil | Yang diketahui | Pengganti di arsitektur baru |
|---|---|---|---|---|
| L1 | `mark_publish_result` | `lib/youtubePublish.js`, `api/cron-publish.js`, `api/publish.js`, `api/youtube-direct-complete.js`, `scripts/youtube-large-upload.js` | Tandai hasil 1 postingan: `Published` / `Failed` (permanen) / `Retry` (+`next_retry_at` +1 jam); naikkan `publish_attempts` | Postgres Function `mark_publish_result(content_id, status, …)` — update bersyarat + counter harus atomik |
| L2 | `mark_large_upload` | `lib/youtubePublish.js` | Tandai `large_upload=true` supaya worker mengambilnya | PostgREST `PATCH contents SET large_upload=true` / Postgres Function |
| L3 | `get_large_upload_queue` | `scripts/youtube-large-upload.js` | Antrean video besar, maks 5, tertua dulu | Postgres Function `get_large_upload_queue()` (`… WHERE large_upload AND status='Ready' ORDER BY created_at LIMIT 5`, klaim atomik `FOR UPDATE SKIP LOCKED`) |
| L4 | `claim_large_upload` | `scripts/youtube-large-upload.js` | Klaim 1 job untuk 1 run worker (`run_id`); gagal klaim → run dilewati | Postgres Function `claim_large_upload(content_id, run_id)` — cek-dan-set atomik |
| L5 | `mark_upload_progress` | `scripts/youtube-large-upload.js` | Simpan progres upload resumable (hanya saat status `Uploading`) | PostgREST `PATCH contents (upload_session_uri, uploaded_bytes)` |
| L6 | `get_youtube_source` | `lib/youtubePublish.js`, `scripts/youtube-large-upload.js` | Sumber video privat dari Drive: `downloadUrl` + `accessToken` OAuth Apps Script + `fileSize` + `mimeType` | **HILANG bila video pindah ke Supabase Storage/R2** (Worker/cron baca langsung dari bucket dengan kredensial server); bila masih Drive, Cloudflare Worker `youtube-source` |
| L7 | `get_youtube_access_token` | `scripts/youtube-large-upload.js` | Access token YouTube saat ini untuk 1 brand/channel; worker TIDAK PERNAH refresh via GAS | Edge Function `youtube-token` (service-role; baca Vault, refresh via Google OAuth bila perlu) |
| L8 | `init_drive_upload` | `public/js/composer.js:1020` | Init upload resumable Drive: session URI + fileId | Cloudflare Worker + Supabase Storage Resumable Upload (atau R2 multipart) |
| L9 | `finalize_drive_upload` | `public/js/composer.js:1041` | Finalisasi upload resumable Drive | Sama dengan L8 (catat `file_id`/`video_url`) |
| L10 | `get_best_time` | Tidak ada pemanggil di repo HEAD | BestTime.gs live v15: sync IG Graph `/me/media` → CONTENT_METRICS; best day + best hour + heatmap 7×24 (engagement = likes+comments, rata-rata per bucket); min sampel 10; Asia/Jakarta | Edge Function `best-time` + tabel `content_metrics` (agregat `GROUP BY` hari/jam); sync IG via Edge Function terjadwal (cron) |
| L11 | `save_content_metrics` | Tidak ada pemanggil di repo HEAD | Route BestTime.gs, server-to-server saja, simpan hasil sync IG ke CONTENT_METRICS | Sama dengan L10 |

Tidak ditemukan di mana pun di repo: `getDuePostsForCron` dan `getSecureOAuthTokensForServer` — kemungkinan nama helper Vercel, bukan action GAS. Jangan buat route dengan nama itu sebelum cek live. Padanan fungsionalnya: `due_posts` (Postgres Function) dan `oauth_tokens` (Edge Function service-role).

### 2.5 Fungsi GAS tanpa pemanggil / dead code (grep repo-wide)

| Fungsi | File | Keputusan migrasi yang diusulkan |
|---|---|---|
| `refreshOAuthToken` | `BleamFeatures.gs:315` | JANGAN hapus diam-diam — tentukan pemicunya dulu (cron refresh proaktif vs on-demand saat 401), lalu Edge Function `refresh-oauth-token` (service-role) |
| `scheduleContent` | `BleamFeatures.gs:213` | Bila aturan "maks 3/hari + harus cocok slot" masih diinginkan → cek di Edge Function `save-composer-post`; bila tidak → hapus |
| `learnBrandStyle` | `BleamFeatures.gs:119` | Mati (alias POST dialihkan ke `generateAIContent`); jadikan bagian `brand_context` atau hapus |
| `createNotification` | `BleamFeatures.gs:399` | Pertahankan sebagai helper Edge Function bila notifikasi masih dibuat server-side; bila tidak → hapus |
| `deleteMediaFile` | `Media.gs:98` | Tidak ada route hapus media — tambahkan endpoint hapus (Storage delete + hapus baris `media_library`) bila frontend butuh; bila tidak → hapus |
| `DB_read`, `getConfig` | `Database.gs`, `Config.gs` | Hapus — digantikan PostgREST + Edge Function secrets + tabel `settings` |
| `authDeactivateUser` | `Auth.gs:312` | Gantikan manajemen user Supabase Auth (ban / `is_active=false` di `profiles` + revoke sesi) |
| `generateContentSuggestions` | `BleamFeatures.gs` | Kemungkinan dead code — putuskan: bagian Edge Function `generate-content` atau hapus |
| `onOpen`, `seedDefaultData` | `Setup.gs` | Tidak ada padanan (menu spreadsheet hilang); JANGAN bawa seed "Bacon Files" ke produksi |
| `authCreateUser` / `createFirstAdminUser` | `Auth.gs` | Gantikan pembuatan user Supabase Auth (dashboard/CLI) — bukan endpoint publik |

**Duplikat semantik yang harus dipilih satu saat migrasi:** `markInboxItemRead` (tulis `status='Read'`, bug) vs `inboxMarkRead` (tulis `is_read='1'`) — pakai yang kedua. `syncInboxBatch_` vs `inboxSyncBatch_`; `replyInbox_` vs `inboxSaveReply` — pakai versi `Inbox.gs`. `publishContent` (stub yang selalu gagal) BUKAN implementasi publish — jangan migrasikan sebagai "fungsi publish".

---

## 3. SKEMA SHEETS → SUPABASE

### 3.1 Daftar tab (repo, 22 tab + Sheet1 live)

| # | Tab | Kolom (repo) | Keterangan |
|---|---|---|---|
| 1 | SETTINGS | 4 | key-value |
| 2 | ACCOUNTS | 14 | akun sosmed per brand |
| 3 | CONTENTS | 27 | **Live: 40 kolom (lihat §3.2)** |
| 4 | CONTENT_METRICS | 9 | **Live: 14 kolom (lihat §3.2)** |
| 5 | ACCOUNT_METRICS | 6 | |
| 6 | CAMPAIGNS | 5 | |
| 7 | MEDIA_LIBRARY | 6 | |
| 8 | IMPORT_LOG | 5 | Tidak ada pemakaian di `gas/` selain header — perlu verifikasi live apakah masih dipakai |
| 9 | ACTIVITY_LOG | 4 | `timestamp, action, details, actor` (header live terverifikasi 27 Nov 2026) |
| 10 | NOTIFICATIONS | 5 | |
| 11 | SCHEDULE_SLOTS | 11 | |
| 12 | BRAND_CONTEXT | 13 | |
| 13 | OAUTH_CONNECTIONS | 10 | Kolom token TIDAK pernah diisi di Sheet (repo) |
| 14 | UNIFIED_INBOX | 10 (Config) / 19 (Inbox.gs) | Inbox.gs menambah 9 kolom di akhir |
| 15 | USERS | 8 | Login — digantikan Supabase Auth |
| 16 | SESSIONS | 5 | Sesi login — digantikan JWT Supabase Auth |
| 17 | FEED_LAYOUT | 5 | Urutan feed |
| 18 | AI_CONVERSATIONS | 6 | Planz AI (DRAFT, belum live saat ditulis) |
| 19 | AI_MESSAGES | 7 | Planz AI (DRAFT, belum live saat ditulis) |
| 20 | AI_QUOTA | 4 | Planz AI (DRAFT, belum live saat ditulis) |
| 21 | PROJECT_TASKS | 13 | Kanban (DRAFT, belum live saat ditulis) |
| 22 | PROJECT_COMMENTS | 6 | Kanban (DRAFT, belum live saat ditulis) |
| — | Sheet1 | tidak diketahui | Live, bukan bagian CONFIG; **isi tidak diketahui — perlu cek live, jangan hapus tanpa cek Ferry** |

`setupContentPlan()` membuat 17 tab (no. 1–17). Catatan `AiAgent.gs`: "18 tab live per 3 Des 2026: Sheet1 + 17 tab" — konsisten (PROJECT_* dan AI_* belum live saat itu).

Konvensi tipe Postgres: `uuid` untuk ID (GAS memakai `Utilities.getUuid()`), `timestamptz` untuk semua tanggal ISO, `text` untuk string bebas, `boolean` untuk flag `'TRUE'/'FALSE'`/`'1'/'0'`, `integer`/`numeric` untuk angka, `jsonb` untuk kolom JSON-string. Semua tabel di schema `public`, RLS aktif di semua tabel.

### 3.2 Per-tab: kolom repo → tabel Supabase yang diusulkan

- **settings** — `setting_key text PK, setting_value text, description text, updated_at timestamptz`. Kolom repo: `setting_key, setting_value, description, updated_at`.
- **accounts** — `account_id uuid PK, brand_name text NOT NULL, platform text NOT NULL, account_name text, username text, profile_url text, niche text, account_type text, target_followers integer, current_followers integer, account_status text, notes text, created_at timestamptz, updated_at timestamptz`; index `(brand_name, platform)`.
- **contents** — repo 27 kolom: `content_id, brand_name, account_id, platform, campaign_id, content_title, content_description, content_pillar, content_type, content_format, content_category, caption, hashtag, script, content_reference, production_date, scheduled_date, scheduled_time, published_date, content_status, priority, responsible_person, video_url, thumbnail_url, notes, created_at, updated_at` → `contents(content_id uuid PK, brand_name text NOT NULL, account_id uuid FK→accounts.account_id, platform text, campaign_id uuid FK→campaigns.campaign_id, content_title text, content_description text, content_pillar text, content_type text, content_format text, content_category text, caption text, hashtag text, script text, content_reference text, production_date date, scheduled_date date, scheduled_time text, published_date timestamptz, content_status text, priority text, responsible_person text, video_url text, thumbnail_url text, notes text, created_at timestamptz, updated_at timestamptz)`; index `(brand_name, scheduled_date, scheduled_time)`, `(content_status)`.
  - **SELISIH LIVE:** CONTENTS live **40 kolom**, `youtube_conn_id` kolom ke-40 (GAS v17, 8 Des 2026). 13 kolom live tidak ada di header repo. Yang TERBUKTI dipakai Vercel (8 kolom): `youtube_conn_id` (text, FK→oauth_connections.conn_id), `platform_post_id` (text), `publish_attempts` (integer), `publish_error` (text), `next_retry_at` (timestamptz), `large_upload` (boolean), `upload_session_uri` (text), `uploaded_bytes` (bigint). **5 kolom sisanya tidak diketahui — perlu cek live.** Urutan kolom 28–40 juga tidak diketahui.
- **content_metrics** — repo 9 kolom: `content_id, brand_name, platform, views, likes, comments, shares, engagement_rate, recorded_at` → `content_metrics(id uuid PK DEFAULT gen_random_uuid(), content_id uuid FK→contents.content_id, brand_name text, platform text, views integer, likes integer, comments integer, shares numeric, engagement_rate numeric, recorded_at timestamptz)`; index `(content_id, recorded_at)`.
  - **SELISIH LIVE:** CONTENT_METRICS live **14 kolom** (GAS v15, 4 Des 2026). **5 kolom tambahan tidak diketahui namanya dari repo — perlu cek live.** (Kandidat yang masuk akal — HANYA tebakan, JANGAN dipakai tanpa cek live: `post_id`/`media_id`, `saves`, `reach`, `impressions`, `posted_at`.)
- **account_metrics** — `id uuid PK DEFAULT gen_random_uuid(), account_id uuid FK→accounts.account_id, brand_name text, platform text, followers integer, views integer, recorded_at timestamptz`. Kolom repo: `account_id, brand_name, platform, followers, views, recorded_at`.
- **campaigns** — `campaign_id uuid PK, name text NOT NULL, start_date date, end_date date, status text`.
- **media_library** — `file_id text PK` (ID file Drive/Storage, bukan UUID)`, file_name text, mime_type text, file_url text, brand_name text, uploaded_at timestamptz`; file biner pindah ke Supabase Storage, `file_url` jadi path Storage.
- **import_log** — `id uuid PK DEFAULT gen_random_uuid(), imported_at timestamptz, source text, rows_imported integer, status text, notes text`.
- **activity_log** — `id uuid PK DEFAULT gen_random_uuid(), timestamp timestamptz NOT NULL, action text NOT NULL, details text, actor text`; index `(action, timestamp)`. Catatan: `Auth.gs` mencatat `login_failed`/`login_ok`/`create_user`; `authCountRecentFailures_` membaca kolom `details` dengan fallback `detail` (header lama) — saat migrasi pastikan 1 nama kolom saja.
- **notifications** — `notification_id uuid PK, brand_name text, message text, is_read boolean DEFAULT false, created_at timestamptz`.
- **schedule_slots** — `slot_id uuid PK, brand_name text NOT NULL, time_slot text NOT NULL` (format `HH:MM`), `mon boolean, tue boolean, wed boolean, thu boolean, fri boolean, sat boolean, sun boolean, is_active boolean`; index `(brand_name, is_active)`.
- **brand_context** — `brand_id uuid PK, brand_name text NOT NULL UNIQUE, niche text, target_audience text, tone_of_voice text, product_or_core_hook text, updated_at timestamptz, mood text, guidelines text, narrative_style text, hook_formulas text, learned_patterns text, pillar_learning text`.
- **oauth_connections** — `conn_id uuid PK, brand_name text NOT NULL, platform text NOT NULL, platform_user_id text, username text, expires_at timestamptz, status text, connected_at timestamptz` — **TANPA `access_token`/`refresh_token`** (token pindah ke Vault, §6). UNIQUE `(brand_name, platform, platform_user_id)` — penting untuk multi-channel YouTube. `contents.youtube_conn_id` FK ke sini.
- **unified_inbox** — `msg_id text PK` (ID dari platform, bukan UUID)`, brand_name text, platform text, post_id text, post_title text, sender_username text, comment_text text, received_at timestamptz, status text` (`Unreplied`/`Replied`), `reply_text text, msg_type text` (`comment`/`dm`), `parent_id text FK→unified_inbox.msg_id, is_read boolean DEFAULT false, like_count integer DEFAULT 0, reply_count integer DEFAULT 0, is_hidden boolean DEFAULT false, is_deleted boolean DEFAULT false, reported boolean DEFAULT false, platform_reply_id text`; index `(brand_name, is_read)`, `(parent_id)`.
- **users → digantikan Supabase Auth** (`auth.users`) + `profiles(user_id uuid PK FK→auth.users.id, username text UNIQUE, role text, is_active boolean, created_at timestamptz, updated_at timestamptz)`. Kolom `password_hash`/`salt` TIDAK dipindah.
- **sessions → digantikan Supabase Auth (JWT + refresh token)** — tidak ada tabel `sessions` di arsitektur baru.
- **feed_layout** — `layout_id uuid PK, brand_name text NOT NULL, platform text NOT NULL, ordered_ids jsonb NOT NULL DEFAULT '[]'::jsonb, updated_at timestamptz`; UNIQUE `(brand_name, platform)`.
- **ai_conversations** — `conversation_id uuid PK, user_id uuid FK→auth.users.id, username text, brand_name text, title text, created_at timestamptz, updated_at timestamptz`; index `(username, updated_at DESC)`.
- **ai_messages** — `message_id uuid PK, conversation_id uuid FK→ai_conversations.conversation_id ON DELETE CASCADE, role text, content text, tool text, tool_data jsonb, created_at timestamptz`; index `(conversation_id, created_at)`.
- **ai_quota** — `username text PK, user_id uuid FK→auth.users.id, window_start timestamptz, request_count integer DEFAULT 0, updated_at timestamptz`; limit 60 / 24 jam rolling.
- **project_tasks** — `task_id uuid PK, brand_name text, title text NOT NULL, description text, image_url text, assignee text, status text CHECK (status IN ('Draft','In Review','Scheduled')), approval_status text CHECK (approval_status IN ('none','pending','approved','changes_requested')), due_date date, linked_content_ids jsonb DEFAULT '[]'::jsonb, created_by text, created_at timestamptz, updated_at timestamptz`; index `(brand_name, status)`.
- **project_comments** — `comment_id uuid PK, task_id uuid FK→project_tasks.task_id ON DELETE CASCADE, author text, comment_text text, comment_type text CHECK (comment_type IN ('comment','review')), created_at timestamptz`; index `(task_id, created_at)`.

### 3.3 Relasi antar tabel

`contents.account_id → accounts.account_id`; `contents.campaign_id → campaigns.campaign_id`; `contents.youtube_conn_id → oauth_connections.conn_id`; `content_metrics.content_id → contents.content_id`; `account_metrics.account_id → accounts.account_id`; `unified_inbox.parent_id → unified_inbox.msg_id` (self-FK); `ai_messages.conversation_id → ai_conversations.conversation_id`; `project_comments.task_id → project_tasks.task_id`; `project_tasks.linked_content_ids` (jsonb array) merujuk `contents.content_id` (tanpa FK formal — validasi di aplikasi/fungsi SQL).

---

## 4. INVENTARIS API VERCEL + LIB + WORKER + CRON

Konvensi umum: semua handler ESM `export default handler(req, res)`; respons JSON `{success, ...}`. Token/secret TIDAK PERNAH dikembalikan ke klien atau ditulis ke log. Tidak ada `package.json` di root — `api/` + `lib/` ESM tanpa dependensi eksternal (hanya `fetch` global + Node built-in); worker CommonJS hanya built-in Node.

### 4.1 Endpoint (8 handler + 1 modul config)

| File | Method | Input | GAS yang dipanggil | Env var (nama saja) | Pengganti di arsitektur baru |
|---|---|---|---|---|---|
| `api/gas-proxy.js` (183 baris) | GET (hanya `api=bootstrap`) / POST (36 action allowlist) | `{action, session_token, ...}`; `login`/`logout`/`validate_session` tanpa cek sesi; aksi lain wajib sesi valid (cek `validate_session` ke GAS dulu, tanpa cache); field `secret` dari klien selalu dibuang; action server-side (`save_oauth_connection`, `oauth_tokens`, `due_posts`, `mark_publish_result`, dsb.) DITOLAK 403 | GET `?api=bootstrap&secret=…`; POST `{action, …rest, secret}` | `GAS_WEB_APP_URL`, `GAS_API_SECRET` | Cloudflare Worker route `/api/gas-proxy` (→ `/api/db-proxy`) + Supabase Auth — façade sementara: terima `{action, session_token}` yang sama, teruskan ke Supabase alih-alih GAS. Jangka panjang: pecah per domain (`/api/bootstrap`, `/api/posts`, …) dan hapus façade |
| `api/oauth.js` (342 baris) | GET connect + GET callback | connect: `action=connect&platform∈{Instagram,Threads,TikTok,YouTube}&brand`; callback: `code` + `state` JSON `{platform, brand, nonce, exp +15 mnt}` | POST `save_oauth_connection` (token HANYA server-side) | `META_APP_ID`, `META_IG_CONFIG_ID`, `META_APP_SECRET`, `THREADS_APP_ID`, `THREADS_APP_SECRET`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GAS_WEB_APP_URL`, `GAS_API_SECRET` | Cloudflare Worker route `/api/oauth` — redirect + tukar code server-side + simpan token terenkripsi ke Supabase dalam 1 request singkat |
| `api/publish.js` (436 baris) | POST | `{session_token, platform∈{YouTube,TikTok,Instagram,Threads}, brand_name, content_id, caption, content_title, video_url, thumbnail_url, youtube_privacy, made_for_kids, youtube_conn_id?, platform_post_id, publish_attempts}` | `validate_session`; GET `oauth_tokens`; `save_oauth_connection` (simpan token hasil refresh, best-effort); `mark_publish_result`; `get_youtube_source` (video Drive untuk TikTok/IG) | `GAS_WEB_APP_URL`, `GAS_API_SECRET`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `META_APP_ID`, `META_APP_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (via lib) | Cloudflare Worker route `/api/publish` — sinkron, dipicu klik pengguna, memakai ulang lib publish; budget internal ≤55 dtk |
| `api/cron-publish.js` (235 baris) | GET/POST | Header `Authorization: Bearer <CRON_SECRET>` atau `x-cron-secret` (wajib bila `CRON_SECRET` diset; bila belum diset endpoint tetap jalan + `warning`); waktu "sekarang" dihitung sebagai WIB (UTC+7) | GET `due_posts?date&hour` (2x percobaan); GET `oauth_tokens`; per posting `publishPost()` lalu `mark_publish_result` | `GAS_WEB_APP_URL`, `GAS_API_SECRET`, `CRON_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `YT_PUBLISH_BUDGET_MS` (opsional) | Cloudflare Cron Trigger → Cloudflare Worker — cron + dispatcher dalam 1 deployment; tambahkan klaim/lock per posting di Supabase (saat ini tidak ada lock) |
| `api/social-sync.js` (1.108 baris) | GET/POST | `mode` + `brand` (+ `platform`, `msgId`, `replyText`, `rootId`, `action`); mode: `feeds`, `analytics`, `sync_inbox`, `fetch_thread`, `send_reply`, `inbox_action` | GET `oauth_tokens`; `inbox_sync_batch` / `inbox_save_reply` / `inbox_moderate` | `GAS_WEB_APP_URL`, `GAS_API_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`, `META_APP_ID`, `META_APP_SECRET` | Cloudflare Worker route `/api/social-sync` + Edge Function untuk pekerjaan berat — **WAJIB ditambah auth** (saat ini TANPA cek sesi dan TANPA `CRON_SECRET` — siapa pun yang tahu URL bisa memanggilnya; celah yang harus ditutup saat migrasi) |
| `api/apify.js` (411 baris) + `api/apify-actors.js` (439 baris, modul config, BUKAN endpoint) | GET (health + poll `runId`) / POST (start run) | `{platform, query, days∈{7,14,30}}`; actor per platform (TikTok `clockworks/free-tiktok-scraper`, IG `apify/instagram-scraper`, YouTube `streamers/youtube-scraper`, Threads `futurizerush/meta-threads-scraper`); pola async START+POLL (run Apify menit vs fungsi Vercel ~10 dtk) | — (TIDAK ADA akses GAS/token OAuth) | `APIFY_API_TOKEN` | Cloudflare Worker route `/api/apify` — murni proxy + normalisasi JSON; pola START+POLL tetap; cache opsional hasil SUCCEEDED di Supabase |
| `api/youtube-direct-session.js` (223 baris) | POST | `{session_token, brand_name, youtube_conn_id?, content_id, title, description, privacyStatus, made_for_kids, file_name, file_size>0, mime_type, platform_post_id?}` (bila sudah ada → tolak `already_published`) | `validate_session`; GET `oauth_tokens` (2x); refresh via `lib/refreshToken.js` | `GAS_WEB_APP_URL`, `GAS_API_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Cloudflare Worker route `/api/youtube-direct-session` — hanya metadata + init sesi resumable, tanpa byte video |
| `api/youtube-direct-complete.js` (125 baris) | POST | `{session_token, content_id, video_id (11 karakter `[A-Za-z0-9_-]`), title}` | `validate_session`; POST `mark_publish_result` LANGSUNG via fetch (respons dicek eksplisit; bila penandaan gagal, video id TETAP dikembalikan + error jelas) | `GAS_WEB_APP_URL`, `GAS_API_SECRET` | Cloudflare Worker route `/api/youtube-direct-complete` — satu tulis status Published ke Supabase (bisa digabung 1 Worker dengan `-session`) |

Perilaku kunci `publish.js`: YouTube → `publishYouTubeNow()`; Threads → `publishThreadsPost()` (media harus URL publik); TikTok → `publishTikTokVideo()`, `privacyLevel: "SELF_ONLY"` hardcoded (client belum lolos audit TikTok); Instagram → `publishInstagramPost()` (IMAGE butuh `thumbnail_url` publik; REELS dari `video_url` publik atau Drive via `get_youtube_source`). Refresh token inline (TikTok/Threads/Instagram, timeout 3,5 dtk, gagal refresh TIDAK menggagalkan publish). `cron-publish.js`: hanya YouTube yang benar-benar diterbitkan dispatcher (platform lain → skip `publish_belum_diimplementasikan`); video >100 MB → `mark_large_upload` + `large_video_queued`.

### 4.2 Helper `lib/*.js`

| File | Fungsi export | Dipakai oleh | Pengganti di arsitektur baru |
|---|---|---|---|
| `lib/refreshToken.js` (139 baris) | `isTokenExpiring`, `saveRefreshedConnection`, `refreshYouTubeToken`, `ensureFreshToken` (+ default) — refresh token **YouTube saja** | `api/youtube-direct-session.js`, `lib/youtubePublish.js` | Modul bersama di Worker (dipakai cron + publish + direct) |
| `lib/youtubePublish.js` (675 baris) | `fetchYouTubeTokens` (`{byKey, byConnId}`, multi-channel), `markPublishResult`, `markLargeUpload`, `resolveYouTubeSource`, `initiateYouTubeUpload`, `publishYouTube`, `publishPost`, `publishYouTubeNow`, `parseDriveFileId`, `buildYouTubeMetadata`, `isRetryable`, `fetchJsonWithTimeout`; konstanta `CHUNK_SIZE` 8 MB, `LARGE_VIDEO_BYTES` 100 MB, budget 45 dtk | `api/cron-publish.js`, `api/publish.js`, `api/youtube-direct-session.js` | Modul bersama di Worker — sudah dirancang mandiri; pindahkan apa adanya, ganti pemanggilan GAS dengan Supabase client |
| `lib/threadsPublish.js` (249 baris) | `publishThreadsPost` (teks maks 500 karakter; media: container → poll maks ~40 dtk → publish) | `api/publish.js` | Modul bersama di Worker |
| `lib/tiktokPublish.js` (780 baris) | `publishTikTokVideo`, `queryTikTokCreatorInfo`, `computeChunkPlan` (chunk 5–64 MB, video maks 4 GB), `fetchTikTokPublishStatus`, `TikTokPublishError` | `api/publish.js` | Modul bersama di Worker |
| `lib/instagramPublish.js` (596 baris) | `publishInstagramPost`, `InstagramPublishError` (Graph v21.0; resumable via `rupload.facebook.com`, chunk 8 MB; poll 12×5 dtk) | `api/publish.js` | Modul bersama di Worker |

Dependensi antar-lib: hanya `youtubePublish.js` → `refreshToken.js`. Duplikasi yang harus disatukan saat migrasi: refresh token TikTok/Threads/Instagram ada 2–3 salinan (`api/social-sync.js`, `api/publish.js`, `lib/refreshToken.js` hanya YouTube); `isSessionValid`/`forwardToGas`/`fetchWithTimeout` disalin di `gas-proxy.js`, `publish.js`, `youtube-direct-session.js`, `youtube-direct-complete.js`.

### 4.3 Worker YouTube besar (GitHub Actions — video >100 MB)

- **Workflow** `.github/workflows/youtube-large-upload.yml` (36 baris): trigger `schedule: "*/30 * * * *"` + `workflow_dispatch`; `concurrency: group youtube-large-upload, cancel-in-progress: false`; job `ubuntu-latest`, `timeout-minutes: 300`; langkah checkout → setup-node 20 → `node scripts/youtube-large-upload.js` dengan secrets `GAS_WEB_APP_URL`, `GAS_API_SECRET`. Komentar workflow menyebut file ini HARUS dibuat lewat GitHub web UI (GitHub App push tidak punya scope workflow) — tidak diketahui apakah masih berlaku, perlu cek live.
- **Script** `scripts/youtube-large-upload.js` (784 baris, CommonJS, hanya built-in Node): 1 video besar per run; exit 0 = published / antrean kosong / safety-valve video kecil; exit 1 = gagal. Alur: `get_large_upload_queue` (maks 5) → `claim_large_upload {content_id, run_id}` → `get_youtube_source {fileId}` → safety valve (≤100 MB → `Retry`, kembalikan ke dispatcher) → `get_youtube_access_token` (worker TIDAK PERNAH refresh via GAS — `GOOGLE_CLIENT_ID`/`SECRET` tidak ada di Script Properties; token dijaga segar oleh refresh Vercel tiap jam; 401 → refresh SEKALI per chunk) → resume/init sesi (query 308/404/410) → unduh Drive ke file temp (streaming, maks 5 GB) → upload chunk 8 MB (308 parsial kirim ulang ekor maks 3x; 5xx/429/408 backoff 2/4/8 dtk maks 3x; `quotaExceeded` permanen; budget 270 mnt) → `mark_publish_result`.
- **Pengganti di arsitektur baru = TETAP GitHub Actions terjadwal (tiap 30 mnt), tapi memanggil Supabase, bukan GAS** — ganti `gasPost()` dengan Supabase client (service-role key dari repo secrets) untuk antrean/klaim/progress/hasil; ambil token YouTube dari Vault Supabase. Alasan: butuh runtime sampai 4,5 jam + file temp sampai 5 GB + resume antar-run — TIDAK muat di Cloudflare Worker (limit CPU/waktu/memory, tanpa filesystem persisten antar-run). Alternatif yang dipertimbangkan dan DITOLAK: Cloudflare Worker + cron — Worker tidak punya disk temp 5 GB dan eksekusi jam-an; R2 + Durable Object pun tidak menyelesaikan batas waktu eksekusi. Bila suatu saat video besar mau lewat jalur browser (seperti `youtube-direct-*`), worker ini bisa dipensiunkan — itu keputusan produk, bukan migrasi 1:1.

### 4.4 Cron publish

Pemicu konkret: **GitHub Actions terjadwal** — workflow `cron-publish.yml`: `schedule: "0 * * * *"` (tiap jam, menit 0) + `workflow_dispatch`; job hanya `curl https://contentplanz.vercel.app/api/cron-publish` dengan header `Authorization: Bearer ${{ secrets.CRON_SECRET }}`. Selain itu README/komentar menyebut **layanan cron eksternal** (pilihan Ferry) — apakah layanan eksternal ini benar-benar aktif berdampingan dengan GHA, atau hanya rencana cadangan, **tidak diketahui, perlu cek live** (risiko double-trigger: tidak ada klaim/lock di handler cron; idempotensi hanya mengandalkan `platform_post_id` + `publish_attempts`).
- **Pengganti = Cloudflare Cron Trigger (per jam) → Cloudflare Worker** — satu penjadwal bawaan, hapus GHA `cron-publish.yml` dan layanan cron eksternal sekaligus; secret diganti binding internal Cron Trigger (bukan HTTP publik). Tambahkan klaim/lock per posting di Supabase. Alternatif: Supabase `pg_cron` + Edge Function — layak bila logika antrean sudah di Postgres.

### 4.5 Env var (NAMA SAJA — tanpa nilai)

| Nama | Dipakai di | Status pasca-migrasi |
|---|---|---|
| `GAS_WEB_APP_URL` | `api/*` (semua kecuali `apify.js`), `lib/youtubePublish.js`, `lib/refreshToken.js`, `scripts/youtube-large-upload.js` | HILANG (diganti Supabase URL + keys) |
| `GAS_API_SECRET` | sama seperti di atas | HILANG |
| `CRON_SECRET` | `api/cron-publish.js`, workflow `cron-publish.yml` | HILANG (diganti Cron Trigger internal) |
| `APIFY_API_TOKEN` | `api/apify.js` | TETAP |
| `META_APP_ID` / `META_APP_SECRET` / `META_IG_CONFIG_ID` | `api/oauth.js`, `api/publish.js`, `api/social-sync.js` | TETAP |
| `THREADS_APP_ID` / `THREADS_APP_SECRET` | `api/oauth.js` | TETAP |
| `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET` | `api/oauth.js`, `api/publish.js`, `api/social-sync.js` | TETAP |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `api/oauth.js`, `api/social-sync.js`, `lib/refreshToken.js`, `lib/youtubePublish.js` | TETAP |
| `YT_PUBLISH_BUDGET_MS` (opsional, default 45000) | `lib/youtubePublish.js` | TETAP (atau jadi konstanta Worker) |
| `YT_LARGE_CHUNK_MB` (default 8) / `YT_LARGE_BUDGET_MIN` (default 270) / `RUNNER_TEMP` / `GITHUB_RUN_ID` | `scripts/youtube-large-upload.js` | TETAP (worker GHA) |

Total 18 nama. Yang BARU dibutuhkan (nama pastinya diputuskan saat setup): Supabase URL + anon/service-role key, Cloudflare account/zone bindings.

### 4.6 `vercel.json` (625 byte) → padanan Cloudflare

| Bagian | Isi | Padanan Cloudflare |
|---|---|---|
| `functions` | 4 file `{maxDuration: 60}`: `cron-publish`, `publish`, `youtube-direct-complete`, `youtube-direct-session` (5 file lain pakai default ~10 dtk Hobby) | **Tidak ada padanan 1:1.** Workers tidak punya `maxDuration` per route; batasnya CPU time (10 ms gratis / 30 dtk paid per request; hingga 15 mnt dengan Durable Object). Route yang butuh >30 dtk CPU harus dipecah: init sesi di Worker + byte lewat browser (pola `youtube-direct-*` yang sudah ada), atau tetap di GHA worker |
| `headers` (`/(.*)`) | `X-Content-Type-Options: nosniff`; `Content-Security-Policy: frame-ancestors 'self' https://muse.ai`; `Referrer-Policy: strict-origin-when-cross-origin`; `Permissions-Policy: camera=(), microphone=(), geolocation=()` | Header yang sama di Worker middleware atau Cloudflare Pages `_headers` / Transform Rules. `frame-ancestors … muse.ai` perlu ditinjau ulang — bila dashboard tidak lagi di-embed Muse, hapus/sesuaikan |
| `rewrites` | `/api/(.)` → `/api/$1`; `/(.)` → `/index.html` (SPA fallback) | Cloudflare Pages `_redirects` / `wrangler.toml` Pages routing + SPA fallback (`not_found_handling = "single-page-application"`); atau 1 Worker dengan router yang melayani `/api/*` + fallback `index.html` |
| (tidak ada) | Tidak ada `crons`, `redirects`, `env` | Cron pindah ke `triggers.crons` di `wrangler.toml` |

### 4.7 Batasan platform yang relevan (dari kode/config)

- Body Vercel Functions 4,5 MB (efektif ~3,3 MB) — alasan byte video TIDAK PERNAH lewat fungsi: YouTube/TikTok streaming dari Drive, IG resumable dari byte yang sudah diunduh (risiko menabrak batas untuk video besar), `youtube-direct-*` memindahkan byte ke browser → Google langsung.
- Batas 12 function Hobby — TIDAK terlihat di kode; 8 endpoint masih di bawah 12.
- Timeout internal yang meniru batas platform: `GAS_TIMEOUT_MS` 10 dtk, `UPLOAD_TIMEOUT_MS` 20 dtk/chunk, budget publish 45 dtk, TikTok budget total 55 dtk/polling 45 dtk, Threads poll kontainer maks ~40 dtk, Instagram poll 12×5 dtk (maks ~60 dtk — paling mepet dengan `maxDuration` 60; celah laten).
- Batas API platform (dari komentar lib): Threads teks 500 karakter, gambar ≤8 MB, video ≤5 mnt/1 GB; TikTok video ≤4 GB, chunk 5–64 MB (terakhir ≤128 MB), judul ≤2200; Instagram caption ≤2200, container kedaluwarsa 24 jam, ~50–100 postingan API/akun/24 jam; YouTube video besar >100 MB dialihkan ke worker.
- Apify Free: kredit $5/bulan; `RESULTS_PER_PAGE = 25`; dataset maks 100 item.

---

## 5. INVENTARIS FRONTEND

### 5.1 Temuan kunci

1. **Frontend TIDAK PERNAH memanggil GAS secara langsung** — 0 hasil untuk `script.google.com` / `GAS_URL` di `public/js/*.js` maupun `index.html`. Semua akses data lewat **satu pintu**: `POST/GET /api/gas-proxy` (Vercel Function) yang meneruskan ke GAS server-to-server.
2. **Satu-satunya jalur baca data adalah `apiGet('bootstrap')`** (core.js:233). Semua state aplikasi (brands, slots, contents, assets, connections, inbox, metrik) datang dari satu respons bootstrap.
3. **Auth = `session_token` di `sessionStorage`** (kunci `contentplan_session`), dikirim sebagai field JSON body (POST) atau query param (GET). Token OAuth platform TIDAK PERNAH ke browser.
4. **7 endpoint `/api/*` dipakai frontend:** `gas-proxy`, `oauth`, `publish`, `social-sync`, `apify`, `youtube-direct-session`, `youtube-direct-complete`. Ditambah 2× PUT langsung ke URL sesi Google (YouTube & Drive) yang URL-nya selalu berasal dari server.
5. **Panggilan `/api/social-sync` dan `/api/apify` TIDAK mengirim `session_token` sama sekali** — harus diputuskan di arsitektur baru (apakah Worker tetap mengizinkan tanpa token, atau frontend harus mulai mengirim token).
6. **Tidak ada lagi domain yang di-hardcode di frontend.** Satu-satunya hardcode (`https://contentplanz.vercel.app/` di privacy.html:82) sudah diperbaiki jadi tautan relatif `/` di commit `f9aeb8b`. Semua `/api/*` adalah path relatif — migrasi domain relatif aman.
7. **Dependensi pihak ketiga:** Tailwind Play CDN, Phosphor Icons, Chart.js, Google Fonts Inter, CSS lokal `/css/app.css`. Tidak ada SDK Google/Firebase/Supabase di frontend. 15 file JS lokal (`/js/*.js`, classic script + `defer`, bukan ES module; urutan core → auth → oauth → feeds → inbox → analytics → ideas → calendar → swipe → composer → assets → settings → brand → projects → ai-assistant; inline `onclick` butuh fungsi global — jangan ubah ke module tanpa refactor).

### 5.2 Tabel panggilan backend (21 titik fetch/navigasi)

| # | File:baris | Metode + URL | Tujuan | Pengganti di arsitektur baru |
|---|---|---|---|---|
| 1 | `js/auth.js:18` | `POST /api/gas-proxy` `{action:'validate_session', session_token}` | Validasi sesi saat gate login | Worker `/api/gas-proxy` (façade) → Supabase Auth |
| 2 | `js/auth.js:81` | `POST /api/gas-proxy` `{action:'login', username, password}` | Login; respons `session_token` + `username` | Supabase Auth |
| 3 | `js/auth.js:117` | `POST /api/gas-proxy` `{action:'logout', session_token}` | Logout server-side (fire-and-forget) | Supabase Auth sign-out |
| 4 | `js/core.js:79` | `GET /api/gas-proxy?api=<endpoint>&session_token=…` | `apiGet()` — satu-satunya GET; di praktik hanya `api='bootstrap'` | Worker `/api/gas-proxy` → Edge Function `bootstrap` |
| 5 | `js/core.js:91` | `POST /api/gas-proxy` `{action, …bodyObj, session_token}` | `apiPost()` — SEMUA aksi tulis/baca GAS (lihat §5.3) | Worker façade → Supabase |
| 6 | `js/core.js:175` | Navigasi `/api/oauth?code=…&state=…` | Teruskan callback OAuth ke server | Worker `/api/oauth` (redirect_uri baru `contentplanz.cv`) |
| 7 | `js/oauth.js:26` | Navigasi `/api/oauth?action=connect&platform=…&brand=…` | Mulai OAuth connect / hubungkan ulang | Worker `/api/oauth` |
| 8 | `js/composer.js:452` | `POST /api/publish` `{…payload, session_token}` | Terbitkan Sekarang (semua platform; video ≤100 MB / dari Drive) | Worker `/api/publish` |
| 9 | `js/composer.js:757` | `PUT <sessionUrl>` header `Content-Range`, body `file.slice()` | Satu chunk upload resumable langsung ke YouTube (direct-path) | TIDAK BERUBAH (bukan endpoint aplikasi) |
| 10 | `js/composer.js:812` | `POST /api/youtube-direct-session` `{session_token, brand_name, youtube_conn_id, content_id, platform_post_id, title, description, privacyStatus, made_for_kids, file_name, file_size, mime_type}` | Minta session URL upload resumable YouTube (token tetap di server) | Worker `/api/youtube-direct-session` |
| 11 | `js/composer.js:854` | `POST /api/youtube-direct-complete` `{session_token, content_id, video_id, title}` | Tandai post sebagai Published setelah video terbit | Worker `/api/youtube-direct-complete` |
| 12 | `js/composer.js:970` | `PUT <uploadUrl>` (dari `init_drive_upload`), header `Content-Range` | Satu chunk upload resumable langsung ke Google Drive (aset >3 MB) | Supabase Storage resumable upload (URL dari Worker) |
| 13 | `js/analytics.js:225` | `GET /api/social-sync?mode=analytics&brand=…` | Tarik analitik live per platform (sekaligus sumber status OAuth live) | Worker `/api/social-sync` (+ tambah auth) |
| 14 | `js/feeds.js:148` | `GET /api/social-sync?mode=feeds&brand=…&platform=…` | Tarik feeds live per platform | Worker `/api/social-sync` (+ tambah auth) |
| 15 | `js/ideas.js:190` | `GET /api/apify` | Health check Apify | Worker `/api/apify` (+ tambah auth) |
| 16 | `js/ideas.js:277` | `POST /api/apify` `{platform, query, days}` | Start run actor Apify | Worker `/api/apify` |
| 17 | `js/ideas.js:322` | `GET /api/apify?runId=…&days=…&platform=…` | Poll hasil run Apify | Worker `/api/apify` |
| 18 | `js/inbox.js:184` | `GET /api/social-sync?mode=sync_inbox&brand=…` | Sinkron komentar masuk dari API platform | Worker `/api/social-sync` (+ tambah auth) |
| 19 | `js/inbox.js:213` | `POST /api/social-sync` `{mode:'fetch_thread', msgId, platform, brand}` | Muat balasan satu thread (lazy) | Worker `/api/social-sync` (+ tambah auth) |
| 20 | `js/inbox.js:658` | `POST /api/social-sync` `{mode:'send_reply', msgId, rootId, platform, brand, replyText}` | Balas komentar ke platform | Worker `/api/social-sync` (+ tambah auth) |
| 21 | `js/inbox.js:785` | `POST /api/social-sync` `{mode:'inbox_action', msgId, platform, brand, action}` | Moderasi komentar (like/unlike/hide/delete/report) | Worker `/api/social-sync` (+ tambah auth) |

Tidak ada panggilan ke `/api/cron-publish` atau `/api/apify-actors` dari frontend. Cron publish dipicu eksternal (GitHub Actions), bukan frontend.

### 5.3 Aksi lewat `apiPost()` → `POST /api/gas-proxy` (36 action berbeda)

`save_composer_post` (composer.js:340, ideas.js:444, ai-assistant.js:314), `delete_post` (composer.js:152), `ai_caption` (composer.js:280), `upload_asset` (composer.js:949), `init_drive_upload` (composer.js:1020), `finalize_drive_upload` (composer.js:1041), `save_brand_context` (brand.js:117), `delete_brand_context` (brand.js:151), `learn_brand_style` (brand.js:163), `toggle_slot` / `delete_slot` / `add_slot` (settings.js:39/47/56), `save_feed_order` (feeds.js:97), `generate_batch` (swipe.js:144), `disconnect_oauth` (oauth.js:93), `inbox_list` (inbox.js:151), `inbox_mark_read` (inbox.js:500,724), `inbox_mark_unread` (inbox.js:735), `inbox_mark_all_read` (inbox.js:746), `inbox_ai_draft` (inbox.js:697), `ai_list_conversations` / `ai_get_conversation` / `ai_delete_conversation` / `ai_chat` / `ai_improve` (ai-assistant.js:135/154/173/264/390), `get_projects` / `move_task` / `update_task` / `create_task` / `add_comment` / `submit_for_approval` / `approve_task` / `request_changes` / `link_post` / `unlink_post` / `delete_task` (projects.js), `validate_session` / `login` / `logout` (auth.js), + GET `bootstrap` (core.js:233, satu-satunya GET).

### 5.4 Auth frontend (auth.js + core.js + oauth.js)

- Token di `sessionStorage` (kunci `contentplan_session`), BUKAN `localStorage`/cookie — hilang saat tab/browser ditutup. Flash-fix inline di `index.html:1064-1076`.
- Login: form `#login-form` → `POST /api/gas-proxy {action:'login'}` (timeout 30 dtk, cegah klik ganda) → simpan token → `showApp(username)`. Pesan error selalu umum.
- Gate saat load: `?code&state` → redirect ke `/api/oauth`; `?oauth_success`/`?oauth_error` → banner lalu bersihkan query; `validateSession()` → `showApp` atau `showLogin`. Tidak ada data yang dimuat sebelum login.
- `apiGet`: token sebagai query param; `apiPost`/`publish`/direct: token sebagai field JSON body. Logout: hapus token dulu, lalu `logout` fire-and-forget.
- Status "Terhubung" TIDAK diambil dari Sheet — dari hasil pemeriksaan terakhir `/api/social-sync?mode=analytics` → `state.liveAnalytics.byPlatform[p].connected`. Sebelum ada pemeriksaan: "Belum diperiksa". Token kedaluwarsa → "Perlu hubungkan ulang".
- OAuth UI: Instagram, TikTok, Threads, YouTube; multi-channel: satu kartu per koneksi.

### 5.5 Upload langsung YouTube — direct-path (composer.js)

Pemicu: file video lokal, platform YouTube, ukuran **> 100 MB** (`DIRECT_YT_LARGE_BYTES = 100 * 1024 * 1024`, composer.js:673; sama dengan `LARGE_VIDEO_BYTES` server). File ≤100 MB / video dari Drive tetap lewat `POST /api/publish` lama.
1. `POST /api/youtube-direct-session` → `{success, session_url, channel?}`. **Token OAuth YouTube tetap di server.**
2. `PUT <session_url>` chunk **8 MB** dengan header `Content-Range`, body `file.slice()`; tanpa header Authorization. Respons `200/201` + JSON `{id}` = chunk terakhir → `videoId`; `308` + header `Range` = lanjut dari offset. Retry maks 3x per chunk (hanya gagal jaringan/5xx/429/408). Progress bar per chunk.
3. `POST /api/youtube-direct-complete` `{session_token, content_id, video_id, title}`. Bila langkah ini gagal padahal video sudah terbit, toast menampilkan `videoId` dan meminta cek YouTube Studio.
4. Sukses: `composerDirectVideoFile = null`, dropdown reset, `bootstrapApp()`.

Yang harus tetap sama di arsitektur baru: session URL dibuat server-side dengan token yang tidak pernah ke browser; protokol 200/201/308 + header `Range` dipertahankan (protokol resumable upload Google); endpoint `complete` terpisah dengan penanganan "video sudah terbit tapi penandaan gagal"; ambang 100 MB dan chunk 8 MB dipertahankan.

Jalur aset Drive paralel (composer.js:893–1089): file ≤3 MB base64 → `upload_asset`; file >3 MB → `init_drive_upload` → session URI → chunk PUT 8 MB ke `googleapis.com` → `finalize_drive_upload` (tulis MEDIA_LIBRARY). Retry init/finalize maks 3x (gagal jaringan/502/503/504, GAS cold start). PUT lintas origin memakai header `Content-Range` (preflight CORS); bila preflight ditolak, jalur ini gagal total dan fallback-nya chunk via GAS (belum teruji live).

### 5.6 Fitur per file JS

| File | Modul | Backend yang disentuh |
|---|---|---|
| `core.js` (459) | State global, `apiGet`/`apiPost`, `bootstrapApp()`, navigasi, toast/dialog, gate OAuth + sesi | `GET /api/gas-proxy?api=bootstrap`; `POST /api/gas-proxy`; redirect `/api/oauth` |
| `auth.js` (124) | Login/logout/validasi sesi, `sessionStorage`, `showLogin`/`showApp` | `POST /api/gas-proxy` (login, validate_session, logout) |
| `oauth.js` (246) | Panel koneksi OAuth sidebar + Pengaturan, status live per platform | Navigasi `/api/oauth?action=connect`; `disconnect_oauth`; status dari `state.liveAnalytics` |
| `composer.js` (1.089) | Buat/edit post, live preview, AI caption, publish semua platform, direct-path YouTube >100 MB, upload aset Drive | gas-proxy (save/delete/ai/upload/init/finalize); `POST /api/publish`; direct session/complete; PUT session URL |
| `calendar.js` (113) | Render kalender bulanan; murni render dari `state.contents` | Tidak ada |
| `feeds.js` (687) | Feeds & Grid live, urutan drag-and-drop, preview feed HP | `GET /api/social-sync?mode=feeds`; `save_feed_order` |
| `inbox.js` (811) | Inbox gabungan komentar, filter/thread/balas/moderasi, draf AI, badge belum dibalas | `inbox_*` (gas-proxy); `GET/POST /api/social-sync` |
| `analytics.js` (541) | Dashboard analitik, top posts, kartu "Best Time to Post" (dari `state.contentMetrics`), status OAuth live | `GET /api/social-sync?mode=analytics`; data Sheet dari bootstrap |
| `ideas.js` (604) | Ide & Tren via Apify, skor outlier (views/median), simpan tren jadi Draft | `GET/POST /api/apify`; `save_composer_post` |
| `assets.js` (38) | Galeri Perpustakaan Aset (render dari `state.assets`) | Tidak ada (upload ditangani composer.js) |
| `brand.js` (173) | Kartu Brand DNA | `save/delete_brand_context`, `learn_brand_style` |
| `settings.js` (60) | Matriks slot jam posting | `toggle/delete/add_slot` |
| `projects.js` (566) | Board Projects Kanban, komentar, approval, tautkan post | `get_projects`, `move/create/update/delete_task`, `add_comment`, approval, `link/unlink_post` |
| `swipe.js` (160) | Swipe (Batch AI), riwayat batch di `localStorage` per brand (satu-satunya `localStorage` di frontend) | `generate_batch` |
| `ai-assistant.js` (405) | Planz AI: percakapan, kirim pesan, simpan draf, perbaiki tulisan | `ai_*`, `save_composer_post` |

### 5.7 Tautan login + footer (keadaan per HEAD `f9aeb8b`)

- Halaman login (`#view-login`, index.html:133–146): form username + password + tombol "Masuk", elemen error tersembunyi. **Tautan legal SUDAH ADA — index.html:145:** *"Dengan masuk, Anda menyetujui [Syarat & Ketentuan](/terms.html) dan [Kebijakan Privasi](/privacy.html) kami."* (tautan relatif). Tidak ada tautan lain di halaman login (tidak ada "lupa password", situs luar, atau sosmed).
- **Tidak ada elemen `<footer>` di `index.html`** (grep 0 hasil). Kaki sidebar (index.html:66–76) hanya berisi indikator sync (teks awal "Vercel Edge Live" — kosmetik, ubah labelnya mis. "Cloudflare Live" supaya tidak menyesatkan), tombol "Coba lagi" (`bootstrapApp()`), dan label versi `v3.5`. Tidak ada tautan di sini.
- Navigasi sidebar semuanya `onclick="navigate('...')"` internal. Tidak ada tautan ke halaman luar/sosmed di mana pun di frontend (satu-satunya URL luar: CDN §5.1 dan `mailto:` di halaman legal).
- Hardcode yang tersisa: `index.html:67` teks "Vercel Edge Live" (kosmetik); `composer.js:491,508` format URL aset Drive `https://drive.google.com/file/d/<id>/view` diasumsikan sebagai nilai `file_url`/`video_url` — bila aset pindah ke Supabase Storage, semua parser `file_url` harus diperbarui (frontend + server).

---

## 6. AUTH & TOKEN

### 6.1 Cara kerja sekarang (GAS + Vercel)

- **Login user:** tab USERS (`user_id, username, password_hash, salt, role, is_active, created_at, updated_at`). Hash = SHA-256 hex(salt + ':' + password); salt per user `UUID + '-' + timestamp`; perbandingan constant-time. Rate limit 5 gagal/15 mnt/username dari ACTIVITY_LOG. Pesan error selalu generik. Tidak ada password default; akun pertama (`ferrydwn`) dibuat Ferry dari editor via `createFirstAdminUser()`.
- **Sesi:** tab SESSIONS (`session_id, user_id, username, expires_at, created_at`). Token = UUID, berlaku 24 jam, **tidak ada perpanjangan otomatis** — login ulang setelah 24 jam. Validasi: cari `session_id`, cek `expires_at` (lewat → hapus baris + tidak valid), cek user `is_active`. Logout = hapus baris. `authPurgeExpiredSessions_()` tiap login berhasil. Risiko yang dicatat di file: siapa pun yang bisa membaca Sheet bisa membaca token sesi yang masih berlaku.
- **Secret server-ke-server:** `GAS_API_SECRET` hanya dari Script Properties, dibandingkan constant-time; dicek di setiap request GET/POST kecuali 3 aksi auth. `SPREADSHEET_ID` dari Script Properties (atau spreadsheet aktif).
- **Token OAuth:** disimpan di **Script Properties, bukan Sheet**. Fungsi `_tokenKey_`/`_storeToken_`/`_readToken_`/`_deleteToken_` (`BleamFeatures.gs`). Format key repo: `oauth_<brand lowercase, spasi→_>_<platform lowercase>` — nilai JSON `{access_token, refresh_token, platform_user_id, expires_at}`. **Repo TIDAK menyertakan `user_id` di key** — bertentangan dengan kebutuhan multi-channel (2 channel YouTube/brand saling menimpa). Live v17 pasti memakai skema berbeda — perlu cek live (kemungkinan key menyertakan `conn_id`/`platform_user_id`). Sheet OAUTH_CONNECTIONS hanya metadata; kolom token sengaja dikosongkan. Satu-satunya jalur token: `oauth_tokens` (GET, server-ke-server, butuh secret).
- **Refresh token (`refreshOAuthToken`, `BleamFeatures.gs:315`):** Google via `oauth2.googleapis.com/token`; TikTok via `open.tiktokapis.com/v2/oauth/token/`; Instagram/Meta/Threads via `graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token`; LinkedIn/X → error "belum diverifikasi". **Fungsi ini TIDAK punya pemanggil di repo.** Catatan riwayat: `GOOGLE_CLIENT_ID`/`SECRET` **tidak ada di GAS Script Properties live** (per 4–7 Des 2026) — bila benar, refresh YouTube via GAS live tidak bisa jalan; perlu cek live.
- **Token lain di Script Properties (nama saja):** `GAS_API_SECRET`, `SPREADSHEET_ID`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `META_APP_ID`, `META_APP_SECRET`, `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`. `GEMINI_API_KEY` pernah dikonfirmasi masih kosong (Planz AI belum bisa menjawab) — tidak diketahui apakah sekarang sudah terisi; cek ada/tidaknya saja, jangan baca nilainya.

### 6.2 Yang harus dipindah / dienkripsi di Supabase

| Barang | Tujuan | Catatan |
|---|---|---|
| Akun login (USERS) | Supabase Auth (`auth.users`) + tabel `profiles` | Hash SHA-256 lama tidak dapat dikonversi — rencanakan reset password sekali, atau mode kompatibilitas sementara (Edge Function cek hash lama → buat user Auth). `role`/`is_active` ke `profiles` + JWT claims |
| Sesi (SESSIONS) | HAPUS — gantikan JWT Supabase Auth (access token pendek + refresh token); `validate_session` = `auth.getUser()` | Bila perlu audit/revoke, pakai `auth.sessions` bawaan atau tabel sesi opsional; jangan jadikan tabel sesi sumber kebenaran lagi |
| `GAS_API_SECRET` | HAPUS konsepnya — gantikan service-role key + RLS | Service-role key hanya di server (Edge Function/Worker/cron), tidak pernah ke browser. Browser memakai JWT user + RLS |
| Token OAuth per koneksi | Supabase Vault (`vault.secrets`) — 1 secret per `conn_id`, nama `oauth_<conn_id>`; metadata di `oauth_connections` | Vault terenkripsi di rest; baca hanya dari Edge Function service-role (`oauth-tokens`, `youtube-token`, refresh). JANGAN simpan token di tabel biasa/kolom `access_token`. Kunci harus per-koneksi (multi-channel), bukan per brand+platform |
| `GEMINI_API_KEY` | Supabase Edge Function secret | Hanya dibaca Edge Function `planz-ai`/`generate-content`; tidak pernah ke browser |
| `GOOGLE_CLIENT_ID/SECRET`, `META_APP_ID/SECRET`, `TIKTOK_CLIENT_KEY/SECRET` | Supabase Edge Function secrets (+ secrets Cloudflare Worker bila refresh jalan di Worker) | Hanya server-side. Pastikan nilai-nilai ini memang ada sebelum cutover |
| `SPREADSHEET_ID` | TIDAK dipindah | Tidak ada Sheets lagi |
| Media (folder Drive `ContentPlan_Assets`) | Supabase Storage (bucket privat + signed URL, atau publik bila `sharePublic`) | Metadata di `media_library`; file dipindah dari Drive ke Storage saat migrasi data |

**JANGAN baca atau tulis nilai token/secret apa pun selama migrasi** — verifikasi hanya ada/tidaknya dan lewat panggilan live yang tidak berbahaya (mis. token masih valid untuk akun yang benar).

---

## 7. DATA & VOLUME

- **Jumlah baris per tab: TIDAK DIKETAHUI dari repo** — tidak ada data live di repo. Harus dihitung dari Sheets live saat migrasi data (Fase 1): `CONTENTS`, `OAUTH_CONNECTIONS`, `MEDIA_LIBRARY`, `UNIFIED_INBOX`, `CONTENT_METRICS`, `ACCOUNT_METRICS`, dan 16 tab lainnya. Catat jumlah baris + ukuran file sebelum impor; kriteria Fase 1: jumlah baris Supabase = jumlah baris Sheets per tab.
- **File video / aset:** ada di Google Drive (folder `ContentPlan_Assets` untuk aset yang diunggah lewat `upload_media`; video konten berupa `video_url` Drive). Keputusan yang harus dibuat saat Fase 1: (a) pindahkan file ke **Supabase Storage** (disarankan — `file_url`/`video_url` berubah format, semua parser Drive harus diperbarui), atau (b) tetap di Drive dan Worker/cron membaca via Drive API (lebih sedikit perubahan, tapi tetap bergantung ke Google + `get_youtube_source` tetap hidup). Opsi (a) adalah arah yang diusulkan di inventaris ini.
- **Data yang TIDAK ikut pindah:** seed "Bacon Files" (data contoh `Setup.gs`) — jangan bawa ke produksi. `Sheet1` live — isi tidak diketahui; putuskan setelah dibaca (bila berisi data penting, migrasikan; bila sampah, buang dengan persetujuan Ferry).
- **Token/secret:** bukan "data" yang diimpor mentah — dipindah lewat Vault/secrets dengan enkripsi ulang (lihat §6.2). Token OAuth yang sudah kedaluwarsa/tidak valid sebaiknya TIDAK dipindah; koneksi yang bersangkutan dihubungkan ulang oleh Ferry setelah cutover.
- **File tes di workspace (bukan data produksi):** `~/workspace/test-yt-small.mp4` (2,2 MB), `~/workspace/test-yt-large.mp4` (152 MB) — dipakai untuk tes live; tidak ikut migrasi. File `test-yt-large.mp4` juga ada di Drive Ferry (diunggah 9 Des untuk tes) — hapus setelah tes selesai.

---

## 8. HALAMAN LEGAL — Kebijakan Privasi + Syarat & Ketentuan

- **Keadaan sekarang (HEAD `f9aeb8b`, live di Vercel):** `public/privacy.html` (86 baris, 9 pasal, ada sejak 4 Des 2026) + `public/terms.html` (104 baris, 13 pasal, baru 11 Des 2026). Keduanya halaman statis mandiri (CSS inline, tanpa JS/CDN); kontak `mailto:ferrydwn25@gmail.com`; tombol kembali relatif `/`. Ditautkan dari layar login (index.html:145). URL saat ini `/privacy.html` dan `/terms.html`.
- **Lokasi di monorepo (usulan):** `apps/web/public/privacy.html` + `apps/web/public/terms.html` — alasan: file statis yang disajikan bersama aplikasi oleh Cloudflare Pages/Workers Static Assets; tautan relatif dari login tetap berfungsi tanpa perubahan; URL bersih `/privacy` dan `/terms` otomatis memetakan ke file `.html` tersebut. Alternatif (folder `legal/` terpisah) DITOLAK — memisahkan file dari aplikasi justru menambah satu deployment lagi untuk halaman yang wajib selalu live bersama aplikasi.
- **URL setelah migrasi:** `https://contentplanz.cv/privacy` dan `https://contentplanz.cv/terms`.
- **Konteks bisnis — BUKAN hiasan:** URL kebijakan privasi yang live dibutuhkan untuk **App Review Meta** dan **audit TikTok/YouTube** — jadi halaman ini prasyarat distribusi. Di rencana cutover (Fase 4): SEBELUM DNS `contentplanz.cv` dialihkan, verifikasi `https://contentplanz.cv/privacy` dan `https://contentplanz.cv/terms` sudah menjawab 200 (dan tautan login masih mengarah ke sana); jangan ada jendela di mana aplikasi baru sudah live tapi halaman legal 404, karena itu bisa menggagalkan review/audit yang sedang berjalan. Isi pasal tidak perlu diubah kecuali ada perubahan alamat/domain di teks kebijakan (saat ini tidak ada domain yang disebut di badan pasal, hanya tautan kembali yang sudah relatif).

---

## 9. USULAN TATA LETAK MONOREPO

**Prinsip:** satu repo = satu-satunya sumber kebenaran. Tidak ada lagi kode yang hanya hidup di GAS editor, di snapshot working copy, atau di staging worker. Repo yang diusulkan tetap `ferrydwn25/contentplan` (bila Ferry menyetujui — lihat pertanyaan terbuka §12.1) dengan struktur baru; riwayat git tetap dipertahankan.

### 9.1 Struktur folder yang diusulkan

```
contentplan/                  # monorepo (repo yang sama, struktur baru)
├── apps/
│   ├── web/                  # frontend — dari public/ sekarang
│   │   ├── public/           # index.html, css/, js/ (nanti di-refactor ke src/)
│   │   │   ├── privacy.html  # ← public/privacy.html (legal, §8)
│   │   │   └── terms.html    # ← public/terms.html (legal, §8)
│   │   ├── src/              # (opsional, saat refactor JS ke module)
│   │   └── wrangler.toml     # Cloudflare Pages config (gantikan vercel.json)
│   └── api/                  # backend Cloudflare Worker(s) — dari api/ + lib/
│       ├── src/
│       │   ├── routes/       # gas-proxy, oauth, publish, social-sync, apify,
│       │   │                 #   youtube-direct-session, youtube-direct-complete
│       │   └── lib/          # publish modules (dari lib/): youtubePublish,
│       │                     #   tiktokPublish, threadsPublish, instagramPublish,
│       │                     #   refreshToken
│       └── wrangler.toml     # routes /api/*, triggers.crons, vars/secrets
├── supabase/
│   ├── migrations/           # skema §3, satu file per tabel/perubahan (versioned)
│   ├── functions/            # Supabase Edge Functions: bootstrap, planz-ai,
│   │                         #   generate-content, oauth-tokens, oauth-connections,
│   │                         #   youtube-token, refresh-oauth-token, best-time,
│   │                         #   inbox-server, inbox-ai-draft, save-composer-post
│   ├── seed/                 # seed data produksi (BUKAN "Bacon Files")
│   └── config.toml
├── workers/
│   └── youtube-large-upload/ # dari scripts/youtube-large-upload.js
│       ├── index.js          # (tetap CommonJS Node; dipanggil GHA, bukan Worker CF)
│       └── README.md         # cara kerja + secrets yang dibutuhkan
├── packages/
│   └── shared/               # kode bersama: konstanta (ambang 100 MB, chunk 8 MB),
│                             #   error codes/reasons, tipe payload, helper tanggal WIB
├── .github/
│   └── workflows/
│       ├── cron-publish.yml        # DIHAPUS saat Cloudflare Cron Trigger aktif (Fase 4)
│       └── youtube-large-upload.yml # TETAP (tiap 30 mnt, memanggil Supabase)
├── gas-archive/              # ARSIP READ-ONLY (bukan sumber kebenaran):
│   ├── README.md             # "Salinan verbatim GAS live v17, dibaca <tanggal>.
│   │                         #  JANGAN diedit; sumber kebenaran adalah supabase/ + apps/api/"
│   └── live-v17/             # 13 file .gs live, disalin verbatim dari editor
│                             #   (hanya SETELAH dibaca live — saat ini belum ada)
├── docs/
│   ├── MIGRATION-INVENTORY.md  # dokumen ini
│   ├── ARCHITECTURE.md         # arsitektur target (diagram + kontrak API)
│   └── RUNBOOK.md              # cutover + rollback + tes live per fase
├── vercel.json               # DIHAPUS saat cutover (Fase 4); sampai saat itu tetap ada
└── README.md                 # diperbarui: cara jalanin monorepo, deploy, tes
```

### 9.2 Peta tiap artefak SEKARANG → lokasi barunya

| Artefak sekarang | Lokasi sekarang | Lokasi baru di monorepo | Catatan |
|---|---|---|---|
| Frontend (`index.html`, `js/`, `css/`) | `public/` di repo | `apps/web/public/` (lalu `apps/web/src/` saat refactor) | Tidak ada perubahan perilaku di Fase 0; base URL API tetap `/api/*` (relatif) |
| Halaman legal | `public/privacy.html`, `public/terms.html` | `apps/web/public/privacy.html`, `apps/web/public/terms.html` | Tautan login relatif — tetap berfungsi; URL bersih `/privacy`, `/terms` di Cloudflare Pages |
| Endpoint Vercel | `api/*.js` (9 file) | `apps/api/src/routes/` | Satu Worker dengan router (atau beberapa Worker per domain — putuskan saat implementasi; rekomendasi awal: 1 Worker `api` dengan router) |
| Helper publish/refresh | `lib/*.js` (5 file) | `apps/api/src/lib/` | Pindahkan apa adanya; ganti pemanggilan GAS dengan Supabase client; satukan duplikasi refresh token |
| GAS repo (11 file .gs DRAFT) | `gas/` di repo | `gas-archive/repo-draft/` (arsip) + logika dipindah ke `supabase/functions/` + `apps/api/` | `gas/` DIHAPUS dari jalur aktif setelah migrasi; simpan sebagai arsip bersejarah saja |
| GAS live (13 file, v17) | Hanya di editor Google | `gas-archive/live-v17/` (salinan verbatim, read-only) | **Langkah pertama Fase 0:** baca verbatim dari editor dan salin ke sini — ini yang menutup selisih repo-vs-live |
| Worker YouTube besar | `scripts/youtube-large-upload.js` di repo | `workers/youtube-large-upload/index.js` | Tetap dipanggil GitHub Actions; ganti `gasPost()` → Supabase client |
| Workflow cron-publish | `.github/workflows/cron-publish.yml` | DIHAPUS saat Cloudflare Cron Trigger aktif | Sampai saat itu tetap jalan memanggil Vercel |
| Workflow worker | `.github/workflows/youtube-large-upload.yml` | `.github/workflows/youtube-large-upload.yml` (tetap) | Hanya secrets yang berubah (GAS → Supabase) |
| Snapshot backend | `~/workspace/contentplan-hardening` | DIHAPUS setelah monorepo jadi | Bukan sumber kebenaran; jangan ada lagi snapshot di luar repo |
| Snapshot frontend | `~/workspace/contentplan-hardening/frontend-split` | DIHAPUS setelah monorepo jadi | Sama seperti di atas |
| Staging worker | `~/workspace/contentplan-hardening/youtube-large-worker/push` | DIHAPUS setelah monorepo jadi | Sama seperti di atas |
| Vercel (3 proyek: contentplan, contentplanz, contentplan-qhjs) | Dashboard Vercel (deploy dari repo yang sama) | Digantikan Cloudflare Pages + Workers di `contentplanz.cv` | Tetap jalan sampai cutover terbukti; dimatikan di Fase 5 |
| Google Sheets "Content Plan - Database" | Google Drive | Supabase Postgres (`supabase/migrations/`) | Tetap jalan (baca-saja) sampai cutover; dimatikan di Fase 5 |
| Folder Drive `ContentPlan_Assets` | Google Drive | Supabase Storage (bucket `media`) | Lihat keputusan §7 (opsi a disarankan) |
| Test video | `~/workspace/test-yt-small.mp4`, `~/workspace/test-yt-large.mp4` + salinan di Drive | Tidak ikut monorepo (tetap di workspace/Drive, hapus setelah tes) | Bukan artefak aplikasi |
| `vercel.json` | root repo | DIHAPUS saat cutover | Digantikan `wrangler.toml` (Pages + Workers) |
| File sync record snapshot | `*.muse-github-snapshot-sync.json` di workspace | DIHAPUS setelah monorepo jadi | Tidak relevan lagi bila tidak ada snapshot |

### 9.3 Aturan monorepo (agar tidak kembali tersebar)

1. **Tidak ada kode di luar repo** — GAS editor, snapshot, dan staging worker bukan tempat menyimpan kode. Yang ada di editor GAS setelah migrasi hanya arsip yang sudah dimatikan.
2. **Satu perintah build/test per app** — `apps/web` dan `apps/api` masing-masing bisa diuji sendiri (`node --check`, smoke test), tanpa build lokal `@vercel/node` terhadap checkout asli (aturan lama tetap berlaku: script itu TERBUKTI memotong file jadi 0 byte).
3. **Secrets tidak pernah di repo** — hanya nama env var di `wrangler.toml`/`.env.example`; nilai di Supabase secrets / Cloudflare secrets / GitHub repo secrets.
4. **Migrasi skema versioned** — semua perubahan tabel lewat `supabase/migrations/` (satu file per perubahan, berurutan), bukan edit manual di dashboard.
5. **Kontrak API didokumentasikan** — `docs/ARCHITECTURE.md` mencatat tiap route, input/output, dan penggantinya (§2/§4 dokumen ini adalah benihnya).

---

## 10. RENCANA FASE (usulan)

Urutan dirancang supaya **aplikasi lama tetap jalan sampai yang baru terbukti**, dan setiap fase bisa berhenti/rollback tanpa merusak yang sudah jalan.

### Fase 0 — Rapikan repo jadi monorepo (TANPA mengubah perilaku)

- **Yang dilakukan:** (0a) Baca verbatim 13 file GAS live dari editor → salin ke `gas-archive/live-v17/` (read-only) + baca header SEMUA tab Sheets live → catat selisih dengan §3 dokumen ini. (0b) Buat struktur monorepo di branch `monorepo` (bukan main): pindah `public/` → `apps/web/public/`, `api/`+`lib/` → `apps/api/src/` (perbaiki import, seperti pemindahan `api/lib/` → `lib/` sebelumnya), `scripts/` → `workers/youtube-large-upload/`, `docs/` baru; hapus snapshot/staging dari alur kerja (tetap ada di disk sampai Fase 5, tapi bukan sumber kebenaran). (0c) Tambahkan `packages/shared/` berisi konstanta yang saat ini duplikat (ambang 100 MB, chunk 8 MB, daftar error/reason permanen) dan pakai dari kedua sisi.
- **Batasan penting:** Vercel mengharapkan `api/` di root dan `public/` di root. Selama Fase 0, JANGAN ubah layout di `main` — kerjakan di branch `monorepo` dan validasi lewat Vercel Preview Deploy (atur `rootDirectory` proyek preview ke folder baru bila perlu). Bila preview deploy terbukti bermasalah, alternatifnya: Fase 0 hanya memindahkan yang TIDAK memengaruhi Vercel (`docs/`, `workers/`, `packages/shared/`, `gas-archive/`, `supabase/` skeleton), dan pemindahan `apps/web` + `apps/api` dilakukan atomik BERSAMA migrasi Cloudflare (Fase 4) — dengan kata lain, monorepo penuh dan cutover Cloudflare menjadi satu langkah yang divalidasi di preview.
- **Kriteria "siap lanjut":** `node --check` lolos semua file JS yang import-nya berubah; `git diff` branch vs main HANYA berisi pindah file + perbaiki import (tidak ada perubahan logika); Vercel Preview Deploy dari branch `monorepo` berstatus Ready; smoke test di preview: login + bootstrap tampil + 1 simpan postingan Draft berhasil.
- **Yang diuji live:** preview URL (bukan domain produksi): login sebagai Ferry, bootstrap memuat, simpan 1 postingan Draft, hapus lagi. TIDAK ada publish dari preview.

### Fase 1 — Supabase schema + migrasi data (baca-saja dulu)

- **Yang dilakukan:** tulis `supabase/migrations/` dari §3 — TAPI finalisasi kolom dari header Sheets live yang dibaca di Fase 0a (bukan dari `Config.gs` repo): 40 kolom CONTENTS, 14 kolom CONTENT_METRICS, isi Sheet1, status live AI/Inbox/Projects. Buat proyek Supabase + tabel + RLS + Vault (struktur saja, token belum diisi). Impor data Sheets → Supabase (script impor satu kali, idempotent, bisa diulang). Token OAuth TIDAK diimpor mentah — dipindah per `conn_id` ke Vault dengan enkripsi ulang, setelah format key live dipastikan.
- **Kriteria "siap lanjut":** jumlah baris per tabel Supabase = jumlah baris Sheets live per tab (dicatat dan dibandingkan); Edge Function `bootstrap` (baca-saja) mengembalikan JSON yang sama bentuknya dengan GAS (termasuk dual keys yang dipetakan); tidak ada token di tabel biasa (cek: `SELECT` kolom token di `oauth_connections` = tidak ada).
- **Yang diuji live:** bandingkan respons `bootstrap` lama (GAS) vs baru (Supabase) berdampingan di staging — field per field; login staging memakai Supabase Auth (akun Ferry dibuat baru; password lama tidak bisa dipindah — lihat §6.1).

### Fase 2 — API baru berjalan paralel (staging)

- **Yang dilakukan:** bangun Cloudflare Worker `apps/api` (routes §4.1 + lib §4.2) + Edge Functions (§2) di proyek staging; Worker GHA besar dialihkan ke Supabase (staging) — antrean/klaim/progress/hasil via Supabase client; cron staging via Cloudflare Cron Trigger (staging, jadwal terpisah atau dimatikan — JANGAN sampai cron staging menerbitkan konten produksi).
- **Kriteria "siap lanjut":** contract test lolos per endpoint (status + bentuk respons sama dengan Vercel); `social-sync` + `apify` kini MEMINTA auth (celah §4.1 ditutup); tidak ada lagi pemanggilan ke GAS dari API staging (grep `GAS_WEB_APP_URL` di `apps/api` + `supabase/functions` = 0).
- **Yang diuji live (staging):** publish video kecil ke Babol Global sebagai Private via Worker baru (lalu hapus); OAuth connect ulang 1 platform di staging (redirect_uri staging); cron staging memproses 1 postingan Ready dummy (lalu hapus).

### Fase 3 — Frontend ganti endpoint (staging)

- **Yang dilakukan:** frontend staging menunjuk ke `apps/api` (base URL tetap `/api/*` relatif — yang berubah adalah host); `session_token` diganti JWT Supabase Auth (atau dipertahankan lewat façade bila diputuskan demikian — putuskan di awal fase ini, jangan di tengah); label "Vercel Edge Live" → "Cloudflare Live"; parser URL Drive diganti parser Storage bila aset pindah (§5.7).
- **Kriteria "siap lanjut":** seluruh 21 titik panggilan (§5.2) + 36 action (§5.3) lolos regression checklist di staging (login, bootstrap, simpan post, publish kecil, inbox, analitik, ide, projects, AI, slot, brand); halaman legal menjawab 200 di staging (`/privacy`, `/terms`).
- **Yang diuji live (staging):** tes upload langsung 152 MB yang TERTUNDA sejak 9 Des — jalankan di staging dari browser Ferry sendiri (Private ke Babol Global, lalu hapus + hapus postingan); ini penutup utang tes lama. Regresi video kecil via `/api/publish` baru.

### Fase 4 — Cutover DNS (contentplanz.cv)

- **Yang dilakukan (berurutan, dalam satu jendela yang direncanakan):** (1) Verifikasi `https://contentplanz.cv/privacy` dan `/terms` menjawab 200 di Cloudflare SEBELUM DNS dialihkan. (2) Daftarkan ulang `redirect_uri` OAuth ke `https://contentplanz.cv/api/oauth` di Meta, TikTok, Google developer console (IG/Threads/TikTok/YouTube). (3) Alihkan DNS `contentplanz.cv` → Cloudflare (Pages + Worker routes). (4) Matikan pemicu cron lama (GHA `cron-publish.yml` + layanan cron eksternal bila aktif) BERSAMAAN dengan mengaktifkan Cloudflare Cron Trigger — jangan ada jendela double-trigger. (5) Bekukan penulisan ke Sheets/GAS (tulis terakhir dicatat; baca tetap jalan sebagai cadangan).
- **Kriteria "siap cutover":** semua kriteria Fase 1–3 terpenuhi; OAuth redirect_uri baru sudah terdaftar di keempat console; halaman legal live di domain baru; rencana rollback tertulis (lihat bawah).
- **Yang diuji live (produksi, segera setelah cutover):** login Ferry di `contentplanz.cv`; bootstrap memuat; simpan 1 postingan Draft + hapus; publish video kecil Private ke Babol (lalu hapus); 1 cron run terjadwal berikutnya dipantau (tidak double-publish).
- **Rollback:** DNS kembali ke Vercel (`contentplanz.vercel.app` tetap deploy dari main lama) + cron lama diaktifkan kembali; data yang masuk ke Supabase selama jendela cutover diekspor kembali ke Sheets bila perlu (prosedur ditulis di `docs/RUNBOOK.md` sebelum cutover, bukan saat kejadian).

### Fase 5 — Matikan Vercel + GAS (setelah masa rendam)

- **Yang dilakukan:** setelah 7–14 hari stabil di Cloudflare (tidak ada error publish, tidak ada komplain login, cron jalan normal): nonaktifkan deployment Vercel (jangan hapus proyek dulu — nonaktifkan), cabut eksekusi GAS (deployment tetap ada sebagai arsip, tidak dipanggil), hapus snapshot `contentplan-hardening` + staging worker dari disk, hapus `gas/` dari jalur aktif (pindah ke `gas-archive/`), hapus `vercel.json`.
- **Kriteria "siap matikan":** 7–14 hari tanpa insiden; tidak ada lagi pemanggilan ke GAS/Vercel di log Cloudflare (grep 0 selama masa rendam); backup Sheets + GAS live sudah diarsipkan (`gas-archive/` + ekspor Sheets).
- **Yang diuji live:** 1 minggu penuh operasi normal (publish terjadwal, publish manual, direct upload, inbox, analitik) tanpa Vercel/GAS.

---

## 11. RISIKO

### 11.1 Tiga risiko terbesar

1. **Repo GAS ≠ live GAS — skema/kontrak bisa salah bila dibangun dari repo saja.** Repo adalah DRAFT rekonstruksi; 2 file hilang; dual keys bootstrap tidak diketahui; 13 kolom CONTENTS + 5 kolom CONTENT_METRICS tidak diketahui namanya; `Sheet1` tidak diketahui isinya; 25 action belum tentu ter-route live. Dampak: Edge Function `bootstrap` dan migrasi data bisa salah bentuk → frontend rusak saat cutover. Mitigasi: Fase 0a (baca live verbatim) adalah PRASYARAT mutlak sebelum Fase 1; jangan tulis migrasi final sebelum itu.
2. **Migrasi auth: password tidak bisa dipindah + token harus di-key ulang.** Hash SHA-256 satu arah → Ferry harus reset password sekali (atau mode kompatibilitas sementara yang menambah kerumitan). Token OAuth harus dipindah per `conn_id` ke Vault; format key live belum diketahui; `GOOGLE_CLIENT_ID`/`SECRET` dilaporkan tidak ada di GAS live → refresh YouTube bisa gagal di arsitektur baru bila kredensial ini tidak disiapkan. Mitigasi: siapkan kredensial + uji refresh 1 koneksi YouTube di staging sebelum cutover; komunikasikan reset password ke Ferry di awal, bukan saat cutover.
3. **Pekerjaan berdurasi panjang tidak muat di Workers + risiko double-trigger cron.** Worker besar (5 GB temp, 4,5 jam) harus tetap di GitHub Actions — bila dipaksakan ke Worker akan gagal. Cron lama punya DUA pemicu yang mungkin aktif bersamaan (GHA + layanan eksternal) tanpa lock — bila keduanya tidak dimatikan bersamaan saat cutover, posting bisa terbit ganda. Mitigasi: worker tetap GHA (keputusan di §4.3); saat cutover, matikan KEDUA pemicu lama dalam satu langkah yang sama dengan mengaktifkan Cron Trigger; tambahkan klaim/lock per posting di Supabase.

### 11.2 Risiko lain

- **Celah auth yang ikut pindah bila tidak disengaja:** `social-sync.js` tanpa cek sesi; `CRON_SECRET` opsional (endpoint jalan tanpa secret). Keduanya harus ditutup di arsitektur baru (auth di social-sync; Cron Trigger internal bukan HTTP publik).
- **OAuth redirect_uri harus didaftar ulang** di Meta/TikTok/Google — bila satu console terlewat, connect platform itu gagal setelah cutover. Mitigasi: checklist per console di Fase 4; uji connect ulang 1 platform per console di staging dulu.
- **URL video/aset Drive berubah format** bila pindah ke Storage — semua parser `file_url` (frontend + server + worker) harus diperbarui; konten lama dengan `video_url` Drive harus dipetakan/dipindah.
- **Polling Instagram maks ~60 dtk** (12×5 dtk) mepet dengan batas Worker — di arsitektur baru polling panjang harus dipecah (async/polling dari frontend seperti pola Apify) atau dipindah ke Edge Function/queue.
- **Apify kuota habis (403 per 9 Des 2026)** — riset tren via Apify tidak jalan sampai kuota reset/naik tier; bukan blocker migrasi, tapi fitur Ideas akan tetap gagal di arsitektur baru sampai kuota ada.
- **TikTok belum lolos audit (SELF_ONLY) + IG tester invite masih pending + Threads badge kuning** — masalah platform ini TIDAK selesai oleh migrasi; jangan janjikan perbaikan dari migrasi.
- **Planz AI tidak bisa menjawab bila `GEMINI_API_KEY` masih kosong** — pastikan key terisi di Edge Function secrets sebelum cutover (cek ada/tidaknya, jangan baca nilainya).
- **Monorepo branch vs main:** bila Fase 0 dikerjakan di branch lama tanpa sinkronisasi, main (yang terus bergerak — commit legal `f9aeb8b` masuk di tengah inventaris ini) akan diverge. Mitigasi: rebase branch `monorepo` ke main secara berkala; Fase 0 dibuat sekecil mungkin dan cepat.
- **Vercel + GAS dimatikan terlalu cepat:** masa rendam 7–14 hari wajib; rollback butuh Vercel tetap deploy-able dari main lama.

---

## 12. PERTANYAAN TERBUKA (hanya Ferry yang bisa jawab)

### 12.1 Tentang akun, domain, dan repo

1. Apakah Ferry SUDAH punya akun/proyek Supabase? Bila sudah: nama proyek + region + apakah boleh dipakai untuk migrasi ini? Bila belum: siapa yang membuat proyeknya (Ferry atau asisten)?
2. Apakah Ferry SUDAH punya akun Cloudflare? Bila sudah: email akun + apakah domain `contentplanz.cv` sudah ditambahkan ke akun itu? Bila belum: siapa yang membuat akunnya?
3. Di mana domain `contentplanz.cv` didaftarkan (registrar)? Di mana DNS-nya dikelola sekarang (registrar / Cloudflare / tempat lain)? Apakah Ferry yang memegang akses DNS-nya?
4. Monorepo: tetap memakai repo `ferrydwn25/contentplan` (riwayat dipertahankan, struktur diubah) atau repo BARU (nama apa)? Bila repo baru: apa yang terjadi dengan repo lama (arsip/dihapus)?
5. Apakah asisten BOLEH membaca verbatim 13 file GAS live dari editor + header SEMUA tab Sheets live sekarang (Fase 0a)? Ini prasyarat sebelum skema final ditulis. (Akses editor GAS sudah diizinkan Ferry 27 Nov 2026, tapi konfirmasi ulang untuk pembacaan menyeluruh ini.)

### 12.2 Tentang auth dan data

6. Login baru (Supabase Auth): apakah Ferry bersedia reset password sekali (hash lama tidak bisa dipindah)? Atau harus ada mode kompatibilitas sementara (Edge Function cek hash lama → buat user Auth)?
7. Apakah ada user login lain selain `ferrydwn` di tab USERS? (Bila ada, mereka juga harus reset password / dibuatkan akun Auth.)
8. Isi `Sheet1` live: bolehkah dibaca — dan bila berisi data penting, ikut dimigrasikan atau dibuang?
9. File video/aset: pindah ke Supabase Storage (disarankan, URL berubah) atau tetap di Google Drive (lebih sedikit perubahan, tetap bergantung ke Google)?

### 12.3 Tentang operasional lama

10. Apakah layanan cron eksternal (selain GitHub Actions `cron-publish.yml`) benar-benar aktif memicu `/api/cron-publish` tiap jam? Bila ya: layanan apa + jadwalnya — supaya bisa dimatikan bersamaan saat cutover (hindari double-publish).
11. Apakah workflow `youtube-large-upload.yml` benar ter-deploy di GitHub dan secret `GAS_WEB_APP_URL`/`GAS_API_SECRET`/`CRON_SECRET` sudah ada di repo secrets? (Komentar workflow menyebut harus dibuat lewat web UI.)
12. Apakah `GEMINI_API_KEY` sudah terisi sekarang (di GAS Script Properties)? Cukup jawab ada/tidak — jangan kirim nilainya.
13. Apakah `GOOGLE_CLIENT_ID`/`SECRET` ada di GAS Script Properties live sekarang? (Riwayat mencatat tidak ada per 4–7 Des 2026 — bila masih tidak ada, refresh YouTube harus disiapkan dari tempat lain sebelum cutover.)
14. Apakah Ferry setuju worker video besar TETAP di GitHub Actions (tiap 30 mnt, memanggil Supabase) — bukan dipindah ke Cloudflare Worker? (Alasan teknis di §4.3.)
15. Setelah cutover stabil: bolehkah Vercel + GAS dimatikan (Fase 5), atau Ferry ingin Vercel dipertahankan sebagai fallback lebih lama?

### 12.4 Tentang halaman legal

16. URL legal setelah migrasi sudah ditetapkan `https://contentplanz.cv/privacy` dan `/terms` — apakah Ferry setuju (atau mau path lain, mis. tetap `/privacy.html`)?
17. Apakah isi pasal privacy/terms sudah final (13 pasal terms baru saja ditulis 11 Des)? Bila ada perubahan (mis. nama/domain di teks), kapan finalnya — sebelum atau sesudah cutover?

---

## 13. SUMBER & CATATAN AKHIR

- **Repo yang dibaca:** `ferrydwn25/contentplan`, HEAD `f9aeb8b` (11 Des 2026). File kerja peneliti (detail lengkap): `/tmp/mig-gas.md` (401 baris), `/tmp/mig-api.md` (311 baris), `/tmp/mig-frontend.md` (281 baris) — file `/tmp` bersifat sementara; dokumen ini adalah ringkasan yang menetap.
- **Yang TIDAK dilakukan dalam inventaris ini:** tidak ada kode yang diubah; tidak ada akun/proyek Supabase/Cloudflare yang dibuat; tidak ada akses ke GAS editor, Sheets live, dashboard Vercel, atau GitHub Actions live; tidak ada nilai token/secret/env var yang dibaca atau ditulis (hanya nama).
- **Status arsitektur lama saat dokumen ini ditulis:** Vercel + GAS tetap jalan (deploy live commit `90b919d`, legal `f9aeb8b`); tes live upload langsung 152 MB masih belum terbukti dan harus diulang di arsitektur baru (Fase 3).
- **Aturan yang tetap berlaku selama migrasi:** JANGAN jalankan script build lokal `@vercel/node` terhadap checkout asli (TERBUKTI memotong 36 file jadi 0 byte — verifikasi cukup `node --check` + deploy); JANGAN deploy repo `gas/VercelBridge.gs` apa adanya (dual keys live harus dipertahankan); secrets tidak pernah ditulis di repo/chat.
