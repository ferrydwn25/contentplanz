# ContentPlanz

ContentPlanz adalah aplikasi perencanaan dan penerbitan konten media sosial
(YouTube, TikTok, Instagram, Threads) milik Ferry Dwi Nurrochman
(FullCircle Digital). Repositori ini adalah monorepo hasil migrasi:
seluruh artefak aplikasi tinggal di satu tempat.

## Layout

- `apps/web/` — frontend dashboard (HTML/CSS/JS), termasuk halaman
  Kebijakan Privasi dan Syarat & Ketentuan.
- `apps/api/` — backend API (`api/` handler + `lib/` modul publish
  per platform).
- `workers/youtube-large-upload/` — worker upload video besar YouTube
  (GitHub Actions), diarahkan ke API baru sejak Fase 6
  (`CONTENTPLANZ_API_URL` + `WORKER_API_SECRET`). Workflow root
  dispatch-only sampai cutover cron Fase 8; template + instruksi
  pemasangan ada di folder worker.
- `gas-archive/` — arsip read-only kode Google Apps Script live dan
  header Google Sheets per 11 Desember 2026 (sumber kebenaran perilaku
  produksi lama). Lihat README di folder itu.
- `docs/` — dokumen migrasi, termasuk inventaris lengkapnya.
- `supabase/` — skema database Supabase (menyusul setelah proyek
  Supabase dibuat).

## Status migrasi

Migrasi berjalan bertahap: database Google Sheets + Google Apps Script
pindah ke Supabase, hosting pindah ke Cloudflare di domain
contentplanz.cv. Selama cutover belum terbukti, produksi tetap berjalan
dari repositori lama (ferrydwn25/contentplan) di Vercel + GAS + Sheets.
Repositori ini belum menjadi sumber deploy apa pun.
