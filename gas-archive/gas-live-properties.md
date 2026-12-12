# Batch E — Script Properties + Deployment + Dead Code (live GAS)
Dibaca 11 Des 2026, 13:07–13:11 WIB via browser (read-only, tanpa nilai secret).

## Script Properties — 23 key (NAMA saja, tanpa nilai)
- ADA: GAS_API_SECRET, GEMINI_API_KEY
- TIDAK ADA: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, APIFY_TOKEN, THREADS_APP_SECRET
- Lainnya: CONTENTPLAN, VERCEL_API_SECRET + 19 key oauth_* (token per-koneksi):
  oauth_babol_|_football_talk_youtube, oauth_babol_|_football_talk_youtube_UCVdcT_k4GnFZqbyN9VMg4OA,
  oauth_babol_|_football_talk_youtube_UCXTvyI_bquQShRJ4HN0F3oQ, oauth_creating_&_thinking_youtube,
  oauth_creating_&_thinking_youtube_UCNFX3dMKcATM7Svfd2HfB-A, oauth_ferblamee_youtube_UCYj9gFnjRo0WHLf8G7FVZnA,
  oauth_ferry_threads_29009834052048620, oauth_ferry_tiktok, oauth_ferry_tiktok_-000Du_ZdKGPYfTGfvE2FENBRywLX5deC-QF,
  oauth_retravia_threads, oauth_retravia_threads_29009834052048620, oauth_retravia_threads_29806131535677551,
  oauth_retravia_tiktok, oauth_retravia_tiktok_-000ibWqqKdaybdlJRQEGLBOXw9CapDxffnF, oauth_retravia_youtube,
  oauth_retravia_youtube_UCVdcT_k4GnFZqbyN9VMg4OA, oauth_retravia_youtube_UCYj9gFnjRo0WHLf8G7FVZnA,
  oauth_retravia_youtube_UCjfKEutmsVe9lplDmz5ys7A, oauth_roblox_|_story_youtube.
- Setelan: timezone GMT+07:00 Jakarta, GCP Default, runtime V8. Tanpa library/layanan tambahan.

## Deployment / versi
- Aktif: v17, 8 Des 2026 11:12 WIB, deployment ID AKfycbwMPredEK3f71A_F8laeKLMpp9Z0s5vVfqfCRtq0olaOIQm4XZW-WKf9wVfE7YK0v_Hdw, exec sebagai ferrydwn25@gmail.com, akses Anyone. Deskripsi v17: multi-channel YouTube (token per-koneksi, youtube_conn_id, getYouTubeAccessToken/getDuePostsForCron/getLargeUploadQueue per-conn_id).
- HEAD (versi saat ini, belum bernomor) 8 Des 11:19 — 7 MENIT LEBIH BARU dari v17 yang ter-deploy. Ada perubahan tersimpan yang belum dijadikan versi/deployment baru.
- v16 5 Des 01:35 — MAX_MEDIA_BYTES 5 GB. v15 4 Des 16:43 — Best Time to Post v1 (BestTime.gs baru, route get_best_time + save_content_metrics). v14 4 Des 13:52 — Projects Kanban + Planz AI (AiAgent.gs baru, kuota 60/24 jam, GEMINI_MODEL gemini-3.5-flash). v13 4 Des 13:32 — Unified Inbox (Inbox.gs baru, 9 case inbox_*, mark_inbox_item_read → inboxMarkRead). v12 4 Des 13:08 — YouTube auto-publish + large-video worker. v11 28 Nov 00:20, v10 27 Nov 21:41, v9 27 Nov 10:23, v8 27 Nov 09:45, v7 27 Nov 02:54 (Draft GAS hardened), v6–v2 20–21 Nov tanpa deskripsi, v1 20 Nov 12:58 ("CEK1"). 16 deployment terarsip (v16–v1).

## Dead code / observasi
- refreshOAuthToken TERKONFIRMASI tanpa pemanggil di live (definisi BleamFeatures.gs baris 388; hanya 2 kemunculan di 13 file: komentar header baris 33 + definisi). Cabang YouTube-nya membaca GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET — kedua key TIDAK ADA di properti live.
- TEMUAN BESAR: ke-13 file .gs live membawa header DRAFT rekonstruksi ("bukan kode Apps Script asli Ferry", "BELUM DIVERIFIKASI LEWAT DEPLOY") — proyek live sendiri berisi kode draf hasil rekonstruksi. Header bertentangan dengan keadaan live: Projects/Inbox/AiAgent/BestTime menulis "belum di-deploy" padahal sudah di v13/v14/v15; Auth.gs "BELUM DITEMPEL" padahal sudah terhubung ke router (login → authLogin, logout → authLogout, validate_session → authValidateSessionAction). Catatan Inbox.gs soal redirect mark_inbox_item_read → inboxMarkRead SUDAH terpenuhi (Code.gs baris 278).
- AiAgent.gs: model repo gemini-2.0-flash vs live gemini-3.5-flash (Config.gs live GEMINI_MODEL = 'gemini-3.5-flash').
- setupContentPlan (Setup.gs) mendaftarkan 17 tab; live punya 23 tab (22 + Sheet1 kosong); header file menyebut 18 tab per 3 Des 2026.
- Konstanta Config.gs: DEFAULT_TIMEZONE 'Asia/Jakarta', DEFAULT_CURRENCY 'IDR', MAX_MEDIA_BYTES 5 GB.
- Audit dead-code menyeluruh tidak dilakukan (di luar cakupan batch ini).
