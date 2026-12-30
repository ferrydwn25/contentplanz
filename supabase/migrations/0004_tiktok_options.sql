-- Panel TikTok composer sesuai TikTok Direct Post Content Sharing
-- Guidelines (30 Des 2026): pilihan manual user per konten disimpan
-- sebagai satu objek jsonb supaya dispatcher meneruskan persis
-- pilihan itu ke post_info, bukan default publik diam-diam.
-- Bentuk: {privacy_level, allow_comment, allow_duet, allow_stitch,
-- commercial_disclosure, brand_organic, brand_content, conn_id?,
-- video_duration_sec?}. NULL = baris lama sebelum panel ini ada;
-- baris lama tetap jalur legacy (env/default lama) supaya antrean
-- yang sudah terjadwal tidak rusak.

alter table public.contents
  add column if not exists tiktok_options jsonb;

alter table public.contents
  drop constraint if exists contents_tiktok_options_object;

alter table public.contents
  add constraint contents_tiktok_options_object
  check (tiktok_options is null
         or jsonb_typeof(tiktok_options) = 'object');

comment on column public.contents.tiktok_options is
  'Pilihan panel TikTok composer (privacy manual, allow comment/duet/stitch, commercial disclosure brand_organic/brand_content, conn_id). NULL = baris lama jalur legacy.';
