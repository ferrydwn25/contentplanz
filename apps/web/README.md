# ContentPlanz Web — frontend

Fase 3 migrasi (12 Des 2026): frontend disesuaikan untuk API baru
(Cloudflare Worker, `apps/api-worker`) + login Supabase Auth.
**Belum di-deploy.** Produksi tetap Vercel + GAS + Sheets sampai
cutover disetujui Ferry.

## Konfigurasi

Satu tempat: `js/config.js` (`window.CONTENTPLANZ_CONFIG`), dimuat
pertama sebelum `core.js`.

| Kunci | Arti |
|---|---|
| `apiBase` | Basis API. Default relatif `/api` (Worker yang sama menyajikan frontend + API). Staging beda origin: isi URL absolut Worker, mis. `https://contentplanz-api.<subdomain>.workers.dev/api`. |
| `supabaseUrl` | URL proyek Supabase (bukan rahasia). |
| `supabasePublishableKey` | Publishable key Supabase. **Placeholder kosong di repo**; diisi saat staging/cutover. Tanpa key ini login tidak akan jalan. |

Semua panggilan API lewat `apiUrl(path)` + header
`Authorization: Bearer <access_token>` (`authHeaders()` di
`js/auth.js`). Bentuk body `{action, ...}` sama seperti lama.

## Login (Supabase Auth)

Keputusan Ferry 12 Des 2026: kata sandi baru sekali, bukan mode
kompatibilitas. Form login email + kata sandi memanggil
`POST {supabaseUrl}/auth/v1/token?grant_type=password`. Sesi
`{access_token, refresh_token, expires_at, user}` disimpan di
localStorage (`contentplanz_auth_session`), di-refresh otomatis
sebelum kedaluwarsa (`grant_type=refresh_token`), logout memanggil
`/auth/v1/logout`. Username chip header diambil dari action
`get_profile` (tabel `profiles`), fallback bagian depan email.

Tautan undangan/reset kata sandi Supabase (hash
`type=invite|recovery` + `access_token`) membuka kartu
`view-set-password`; simpan memanggil `PUT /auth/v1/user` dengan
token tautan itu, lalu kembali ke login. Ini jalur Ferry membuat
kata sandi barunya sekali — user Supabase Auth-nya harus dibuat dan
tautan dikirim saat staging siap.

## Data Postgres

Frontend dikeraskan terhadap nilai asli Postgres (pengganti string
Sheets): `null` untuk kosong, boolean asli, angka asli, jsonb
array/objek. Helper di `js/config.js`: `isTruthyDb`, `asIdArray`,
`asJsonObject`. `scheduled_time` selalu dinormalisasi `HH:MM` dua
digit saat simpan (`cleanTimeStr`).

## Halaman legal

`privacy.html` yang berlaku masih menyebut Vercel + Google
Sheets/GAS karena produksi lama masih jalan — jangan diubah sebelum
cutover supaya halaman legal produksi tidak berbohong.
`privacy-next.html` adalah versi arsitektur baru (Cloudflare +
Supabase); saat cutover ganti isi `privacy.html` dengan file itu
lalu hapus `privacy-next.html`. `terms.html` tidak menyebut
infrastruktur spesifik, tidak perlu diubah.

## Tes

```
npm run check   # node --check semua file js + test
npm test        # node --test, helper murni, tanpa panggilan live
```

## Menunggu sebelum cutover

- Deploy staging Worker + frontend, isi `supabasePublishableKey`
  dan secret Worker (lihat `apps/api-worker/README.md`).
- Buat user Supabase Auth Ferry + kirim tautan undangan; Ferry
  atur kata sandi baru sekali.
- Tes live upload video besar 152 MB di arsitektur baru.
- Tukar `privacy-next.html` menjadi `privacy.html`.
