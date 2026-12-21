# ContentPlanz API — Cloudflare Worker

Fase 2 migrasi (12 Des 2026): API baru menggantikan Google Apps Script +
handler Vercel. **Belum di-deploy.** Produksi tetap Vercel + GAS + Sheets
sampai cutover disetujui Ferry. Jangan `wrangler deploy` sebelum itu.

## Bentuk API

Meniru permukaan lama supaya perubahan frontend saat cutover minimal:

| Rute | Pengganti lama | Auth |
|---|---|---|
| `POST /api`, `POST /api/gas-proxy` `{action, ...}` | GAS doPost via gas-proxy | JWT pengguna atau secret server |
| `GET /api?api=<action>&...` | GAS doGet | JWT pengguna atau secret server |
| `POST /api/publish` | Vercel `api/publish.js` | JWT pengguna |
| `POST /api/youtube-direct-session` / `-complete` | Vercel youtube-direct-* | JWT pengguna |
| `GET /api/oauth?action=connect...` + callback | Vercel `api/oauth.js` | state OAuth (alur browser) |
| `GET\|POST /api/social-sync?mode=...` | Vercel `api/social-sync.js` | JWT pengguna |
| `GET\|POST /api/apify` | Vercel `api/apify.js` + `apify-actors.js` | JWT pengguna |
| `POST /api/cron-publish` | Vercel `api/cron-publish.js` | secret server |
| cron `0 * * * *` (wrangler.toml) | pemicu eksternal cron lama | internal Worker |

Auth: JWT Supabase Auth (`Authorization: Bearer ...`, diverifikasi ke
`/auth/v1/user`) untuk pengguna; header `x-api-secret` =
`WORKER_API_SECRET` (atau `body.secret`, kompatibel worker video besar
lama) untuk server-ke-server. Data lewat PostgREST dengan secret key;
token OAuth hanya dari tabel `oauth_tokens` (server-only).

## Struktur

```
src/index.js            entry fetch + scheduled (dispatcher cron)
src/router.js           registry action, SERVER_ONLY, NOT_PORTED, auth
src/lib/util.js         json, timeout, normalizeTime, backoff, Jakarta
src/lib/supabase.js     klien PostgREST + RPC + verifikasi JWT
src/lib/tokens.js       oauth_connections/oauth_tokens, resolusi conn_id
src/lib/gas-bridge.js   jembatan GAS transisi (Drive privat, Fase 6)
src/actions/data.js     bootstrap, CRUD, composer, slot, media, profil
src/actions/inbox.js    unified inbox
src/actions/projects.js kanban proyek + approval
src/actions/publish.js  action publish + endpoint publish/direct upload
src/actions/oauth.js    koneksi OAuth + alur connect/callback
src/actions/ai.js       Planz AI (Gemini) + generate_batch
src/actions/besttime.js Best Time to Post + save_content_metrics
src/actions/social.js   social-sync + Apify
src/publish/*.js        youtube, threads, instagram, tiktok, refresh,
                        dispatcher (cron publish 4 platform)
test/*.test.js          node:test, db palsu, tanpa panggilan live
```

RPC Postgres di `supabase/migrations/0002_rpc.sql` (sudah diterapkan):
`due_posts`, `claim_large_upload` (atomik), `mark_publish_result`
(backoff 5/15/30/60, Failed pada percobaan ke-5), plus kolom aditif
`contents.published_url/worker_progress/worker_error/last_attempt_at`.

## Cakupan action

67 action POST + 14 action GET GAS = 81 nama lama. Hasilnya sejak
Fase 6 (13 Des 2026): **78 terimplementasi, 0 stub, 3 sengaja tidak
diport**, ditambah 2 action baru (`get_profile`,
`import_oauth_tokens_from_gas`). Total terdaftar di router: 80.
Tidak ada action yang hilang diam-diam.

### Terimplementasi (75)

Data/bootstrap: `get_data`, `get_dashboard_data`, `get_stats`,
`get_brand_context`, `get_media_files`, `get_notifications`,
`get_campaigns`, `get_full_vercel_bootstrap_data`, `bootstrap`,
`analytics`, `save_composer_post`, `delete_post`, `save_brand_context`,
`delete_brand_context`, `add_slot`, `toggle_slot`, `delete_slot`,
`upload_asset` (Supabase Storage bila bucket dikonfigurasi, selain itu
gagal jujur), `init_drive_upload`/`finalize_drive_upload` (proxy
jembatan GAS, cap 5 GB; finalize juga upsert `media_library`
Supabase), `delete_asset`, `create`, `update`, `delete` (CRUD
generik dengan allowlist; tabel sensitif ditolak), `mark_notification_read`,
`save_campaign`, `save_feed_order`, `get_feed_order`.

Inbox: `get_unified_inbox`, `sync_inbox_batch`, `reply_inbox`,
`inbox_list`, `inbox_thread`, `inbox_mark_read`, `inbox_mark_unread`,
`inbox_mark_all_read`, `inbox_moderate`, `inbox_sync_batch`,
`inbox_save_reply`, `mark_inbox_item_read`.

Projects: `get_projects`, `create_task`, `update_task`, `move_task`,
`link_post`, `unlink_post`, `submit_for_approval`, `approve_task`,
`request_changes`, `add_comment`, `delete_task`.

Publish (server-only ditandai *): `publish_content`,
`mark_publish_result`*, `get_youtube_source`*, `get_large_upload_queue`*,
`claim_large_upload`*, `mark_large_upload`*, `mark_upload_progress`*,
`get_youtube_access_token`*, `mark_published_by_cron`*, `due_posts`*,
`oauth_tokens`*.

OAuth: `get_oauth_connections`, `save_oauth_connection`*,
`disconnect_oauth`, `delete_oauth_connection`.

AI: `ai_caption`, `ai_chat`, `ai_improve`, `ai_list_conversations`,
`ai_get_conversation`, `ai_delete_conversation`, `generate_ai_content`,
`generate_batch`, `learn_brand_style` (pola gaya dari caption brand:
Gemini bila key ada, ringkasan statistik jujur bila tidak; <3 caption
gagal belum cukup data), `inbox_ai_draft`.

BestTime: `get_best_time`, `save_content_metrics`*.

Baru: `get_profile` (profil dari tabel `profiles`),
`import_oauth_tokens_from_gas`* (impor token dari GAS, lihat bawah);
mode
`sync_metrics` di social-sync (direncanakan BestTime.gs, belum pernah
ada di lama).

### Jembatan GAS (Fase 6, transisi sampai Fase 10)

Worker tidak punya kredensial Drive Ferry, jadi tiga jalur masih
meminjam GAS produksi lama lewat `src/lib/gas-bridge.js`
(`GAS_EXEC_URL` + `GAS_API_SECRET`, pasangan env yang sama dengan
impor token): `get_youtube_source` untuk Drive privat (mode large +
downloadUrl + accessToken, atau base64), byte TikTok/IG dari Drive
privat, dan `init_drive_upload`/`finalize_drive_upload`. Jembatan
gagal = error jelas retryable, bukan sukses kosong. Fase 10 mencabut
env ini; sebelum itu pengganti Drive langsung harus siap.

### Sengaja tidak diport (3)

| Action | Alasan |
|---|---|
| `login`, `logout`, `validate_session` | Auth pindah ke Supabase Auth (hash SHA-256 lama tidak bisa diimpor). Router menjawab 410 dengan penjelasan. |

## Env yang harus diisi saat cutover (nama saja)

Di `wrangler.toml` `[vars]` (non-rahasia, sudah terisi): `SUPABASE_URL`,
`SUPABASE_PUBLISHABLE_KEY`, `GEMINI_MODEL`, `PUBLIC_BASE_URL`,
`META_APP_ID`, `META_IG_CONFIG_ID`, `GAS_EXEC_URL` (exec GAS v17,
untuk impor token saat cutover).

Secret via `wrangler secret put` (belum ada nilainya di repo):

| Env | Untuk |
|---|---|
| `SUPABASE_PUBLISHABLE_KEY` | verifikasi JWT pengguna |
| `SUPABASE_SECRET_KEY` | akses data PostgREST (secret key proyek) |
| `WORKER_API_SECRET` | auth server-ke-server (worker video besar, dispatcher manual) |
| `PUBLIC_BASE_URL` | origin dashboard+API (rencana `https://contentplanz.cv`), redirect OAuth |
| `GEMINI_API_KEY` | Planz AI |
| `META_APP_ID`, `META_APP_SECRET`, `META_IG_CONFIG_ID` | Instagram/Meta OAuth + publish |
| `THREADS_APP_ID`, `THREADS_APP_SECRET` | Threads OAuth (scope termasuk `threads_manage_insights`) |
| `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET` | TikTok OAuth + publish push_by_file |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | YouTube OAuth + refresh token (tidak ada di GAS live, harus disiapkan) |
| `APIFY_API_TOKEN` | riset Apify |
| `GAS_API_SECRET` | impor token OAuth dari GAS produksi (`import_oauth_tokens_from_gas`); nilai sama dengan Script Property GAS, diisi Ferry sebagai Secret |

## Impor token OAuth dari GAS (cutover)

Token produksi hidup di Script Properties GAS. Action server-only
`import_oauth_tokens_from_gas` memindahkannya server-ke-server ke
tabel `oauth_tokens` tanpa nilai token lewat chat/log/file/respons:

1. Ferry mengisi `GAS_API_SECRET` sebagai Secret di Worker (staging
   dulu untuk uji, lalu produksi). `GAS_EXEC_URL` sudah ada di vars.
2. Panggil `POST /api {action:"import_oauth_tokens_from_gas"}` dengan
   header `x-api-secret`. Worker mengambil
   `GET <GAS_EXEC_URL>?api=oauth_tokens&secret=...` (kontrak GAS v17),
   memetakan per `conn_id`, lalu brand+platform+`platform_user_id`,
   legacy tanpa user id hanya bila kandidat tunggal.
3. Respons hanya hitungan (`received/mapped/imported/unmapped_count/
   skipped_*`) + daftar `unmapped` berisi brand/platform/userId/alasan.
   Yang ambigu tidak ditebak: hubungkan ulang manual akun itu.
4. Idempoten, aman dijalankan ulang. Baris `oauth_tokens` yang lebih
   baru dari awal impor tidak ditimpa; token kosong dari GAS tidak
   menimpa nilai lama.
5. Urutan cutover: sinkronisasi data final, impor token, verifikasi
   badge koneksi hijau di staging, baru DNS + cron dialihkan dan
   GAS/Vercel dimatikan setelah masa soak.

`SUPABASE_STORAGE_BUCKET=contentplanz-assets` (upload_asset ke Storage;
bucket private, file_url berupa signed URL), `TIKTOK_PRIVACY_LEVEL` (default SELF_ONLY sampai
app diaudit), `YT_PUBLISH_BUDGET_MS`.

Redirect URI yang wajib didaftarkan ulang di portal platform saat
cutover: Threads/TikTok/YouTube `<PUBLIC_BASE_URL>/api/oauth`;
Instagram `<PUBLIC_BASE_URL>/` (root).

## Batas yang diketahui (belum terbukti / gap cutover)

- Byte Drive privat bergantung jembatan GAS (lihat di atas) sampai
  Fase 10. Worker video besar GitHub Actions sudah diarahkan ke API
  ini (`CONTENTPLANZ_API_URL` + `WORKER_API_SECRET`, fallback GAS
  lama); antrean menghormati jadwal Asia/Jakarta + `next_retry_at`
  (job masa depan tidak di-claim lebih awal). Workflow root-nya
  dispatch-only sampai cutover cron Fase 8.
- `autoQueue` pada `save_composer_post` SENGAJA tidak dibalik seperti
  router GAS arsip (`!body.autoQueue`): `true` (tombol antre) = cari
  slot kosong berikutnya, `false` (tombol manual) = tidak
  menjadwalkan. Keputusan Fase 6; membaliknya membuat label tombol
  berlawanan dengan perilaku. Dibuktikan tes unit.
- Upload aset kecil (<=3 MB, base64 `upload_asset`) memakai bucket
  private `contentplanz-assets`; file >3 MB memakai resumable Drive
  (cap 5 GB) lewat jembatan GAS.
- Frontend belum diuji terhadap null/boolean asli Postgres (pengganti
  `''`/`'TRUE'` Sheets) dan JWT Supabase Auth.

## Tes

```
npm run check   # node --check semua file src+test
npm test        # node --test, db palsu/mock fetch, tanpa panggilan live
```
