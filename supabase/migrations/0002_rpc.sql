-- ============================================================================
-- ContentPlanz — 0002_rpc.sql (Fase 2 migrasi, 12 Des 2026)
-- ============================================================================
-- Fungsi RPC Postgres untuk jalur publish terjadwal + worker upload besar,
-- menggantikan fungsi GAS v17 yang dulu membaca/menulis tab CONTENTS:
--   * due_posts(p_date, p_hour)            <- duePosts_ (VercelBridge.gs)
--   * claim_large_upload(id, run_id)       <- claimLargeUpload (v17)
--   * mark_publish_result(id, sukses, ...) <- markPublishResult (v17)
--
-- Dipanggil Worker lewat PostgREST rpc/ dengan secret key (service_role).
-- EXECUTE dicabut dari public/anon/authenticated dan hanya diberikan ke
-- service_role: ketiga fungsi ini tidak boleh dipanggil dari browser.
-- security definer TIDAK dipakai; service_role memang melewati RLS.
--
-- KOLOM ADITIF di contents (alasan per kolom):
--   published_url   : markPublishResult v17 menulis published_url ke sheet
--                     (kolom kode-saja, tidak ada di header live 40 kolom,
--                     jadi tidak masuk 0001). RPC menerima p_published_url
--                     dan butuh tempat menyimpannya; video_url adalah URL
--                     SUMBER video, bukan URL hasil terbit, jadi tidak
--                     boleh ditimpa.
--   worker_progress : markUploadProgress v17 menulis worker_progress
--                     (0-100); action mark_upload_progress di Worker
--                     membutuhkannya untuk heartbeat progres worker.
--   worker_error    : markPublishResult/markUploadProgress v17 menulis
--                     worker_error terpisah dari error_message; di skema
--                     baru publish_error adalah padanan error_message,
--                     worker_error dipertahankan sebagai error terakhir
--                     dari worker upload besar.
--   last_attempt_at : markPublishResult v17 selalu menulis last_attempt_at
--                     pada sukses maupun gagal; berguna membedakan
--                     "belum pernah dicoba" dari "gagal barusan".
-- Kolom kode-saja v17 lain SENGAJA tidak ditambahkan karena sudah ada
-- padanannya di 0001: published_at -> published_date,
-- external_post_id -> platform_post_id, error_message -> publish_error,
-- next_attempt_at -> next_retry_at.
-- ============================================================================

alter table public.contents
  add column if not exists published_url text,
  add column if not exists worker_progress integer
    check (worker_progress is null
           or (worker_progress >= 0 and worker_progress <= 100)),
  add column if not exists worker_error text,
  add column if not exists last_attempt_at timestamptz;

comment on column public.contents.published_url is
  'URL hasil terbit di platform (v17: published_url). Bukan video_url (sumber).';
comment on column public.contents.worker_progress is
  'Progres upload worker video besar 0-100 (v17: worker_progress).';
comment on column public.contents.worker_error is
  'Error terakhir worker upload besar (v17: worker_error).';
comment on column public.contents.last_attempt_at is
  'Percobaan publish terakhir, sukses/gagal (v17: last_attempt_at).';

-- Antrean retry dispatcher: cari baris Retry yang sudah jatuh tempo.
create index if not exists contents_retry_due_idx
  on public.contents (next_retry_at)
  where content_status = 'Retry';

-- ----------------------------------------------------------------------------
-- due_posts(p_date, p_hour) — konten jatuh tempo untuk dispatcher per jam.
-- Semantik duePosts_ GAS: Ready pada tanggal itu dengan jam scheduled_time
-- (dua digit 'HH:MM', yang dibandingkan dua digit pertama) sama dengan
-- p_hour, PLUS Retry dengan publish_attempts < 2 dan next_retry_at sudah
-- lewat (tanpa peduli tanggal/jam jadwal aslinya).
-- p_hour toleran: '9', '09', dan '09:00' semuanya berarti jam 09.
-- ----------------------------------------------------------------------------
create or replace function public.due_posts(p_date date, p_hour text)
returns setof public.contents
language sql
stable
set search_path = public
as $$
  select c.*
  from public.contents c
  where (
          c.content_status = 'Ready'
          and p_date is not null
          and c.scheduled_date = p_date
          and c.scheduled_time is not null
          and left(c.scheduled_time, 2)
              = left(lpad(btrim(coalesce(p_hour, '')), 2, '0'), 2)
        )
     or (
          c.content_status = 'Retry'
          and coalesce(c.publish_attempts, 0) < 2
          and c.next_retry_at is not null
          and c.next_retry_at <= now()
        )
  order by c.scheduled_date nulls last,
           c.scheduled_time nulls last,
           c.created_at;
$$;

-- ----------------------------------------------------------------------------
-- claim_large_upload(p_content_id, p_run_id) — klaim atomik satu baris
-- antrean upload besar oleh satu run worker (GitHub Actions).
-- Boleh klaim dari Ready/Retry, atau dari Uploading yang worker_last_seen
-- -nya basi > 60 menit (termasuk NULL: baris legacy tanpa heartbeat).
-- Satu UPDATE bersyarat + RETURNING, jadi dua worker yang balapan tidak
-- bisa sama-sama menang. Hasil jsonb meniru bentuk GAS:
--   {success:true, content_id, status:'Uploading', ...}
--   {success:false, error:'already_claimed'}        (sudah diklaim lain)
--   {success:false, error:'Konten tidak ditemukan.'}
-- ----------------------------------------------------------------------------
create or replace function public.claim_large_upload(
  p_content_id text,
  p_run_id text
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_row public.contents;
  v_now timestamptz := now();
begin
  if p_content_id is null or btrim(p_content_id) = '' then
    return jsonb_build_object('success', false,
                              'error', 'content_id wajib diisi.');
  end if;
  if p_run_id is null or btrim(p_run_id) = '' then
    return jsonb_build_object('success', false,
                              'error', 'run_id wajib diisi.');
  end if;

  update public.contents
     set content_status    = 'Uploading',
         worker_run_id     = p_run_id,
         worker_claimed_at = v_now,
         worker_last_seen  = v_now
   where content_id = p_content_id
     and (
           content_status in ('Ready', 'Retry')
           or (
                content_status = 'Uploading'
                and (worker_last_seen is null
                     or worker_last_seen < v_now - interval '60 minutes')
              )
         )
  returning * into v_row;

  if found then
    return jsonb_build_object(
      'success', true,
      'content_id', v_row.content_id,
      'status', 'Uploading',
      'worker_run_id', v_row.worker_run_id,
      'worker_claimed_at', v_row.worker_claimed_at
    );
  end if;

  if not exists (select 1 from public.contents
                  where content_id = p_content_id) then
    return jsonb_build_object('success', false,
                              'error', 'Konten tidak ditemukan.');
  end if;
  return jsonb_build_object('success', false, 'error', 'already_claimed');
end;
$$;

-- ----------------------------------------------------------------------------
-- mark_publish_result(...) — catat hasil satu percobaan publish.
-- Semantik markPublishResult v17, dipetakan ke kolom skema baru:
--   sukses -> Published, published_date = now(), platform_post_id dan
--             published_url diisi bila diberikan (nilai lama dipertahankan
--             bila parameter kosong, seperti v17), publish_error dan
--             worker_error dikosongkan, worker_progress = 100,
--             next_retry_at dikosongkan.
--   gagal  -> publish_attempts + 1; >= 5 menjadi Failed, selain itu Retry
--             dengan next_retry_at = now() + backoff 5/15/30/60 menit
--             (percobaan gagal ke-1..4). publish_error + worker_error
--             diisi p_error (default 'Upload gagal.' bila kosong).
--   selalu -> last_attempt_at = now().
-- Satu UPDATE atomik per cabang; counter tidak bisa hilang karena balapan.
-- ----------------------------------------------------------------------------
create or replace function public.mark_publish_result(
  p_content_id text,
  p_success boolean,
  p_published_url text,
  p_platform_post_id text,
  p_error text
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_row public.contents;
  v_now timestamptz := now();
begin
  if p_content_id is null or btrim(p_content_id) = '' then
    return jsonb_build_object('success', false,
                              'error', 'content_id wajib diisi.');
  end if;

  if coalesce(p_success, false) then
    update public.contents
       set content_status   = 'Published',
           published_date   = v_now,
           platform_post_id = coalesce(nullif(btrim(p_platform_post_id), ''),
                                       platform_post_id),
           published_url    = coalesce(nullif(btrim(p_published_url), ''),
                                       published_url),
           publish_error    = null,
           worker_error     = null,
           worker_progress  = 100,
           next_retry_at    = null,
           last_attempt_at  = v_now
     where content_id = p_content_id
    returning * into v_row;
  else
    update public.contents
       set publish_attempts = coalesce(publish_attempts, 0) + 1,
           publish_error    = coalesce(nullif(btrim(p_error), ''),
                                       'Upload gagal.'),
           worker_error     = coalesce(nullif(btrim(p_error), ''),
                                       'Upload gagal.'),
           content_status   = case
                                when coalesce(publish_attempts, 0) + 1 >= 5
                                then 'Failed' else 'Retry'
                              end,
           next_retry_at    = case
                                when coalesce(publish_attempts, 0) + 1 >= 5
                                then null
                                else v_now + (
                                  case coalesce(publish_attempts, 0) + 1
                                    when 1 then 5
                                    when 2 then 15
                                    when 3 then 30
                                    else 60
                                  end
                                ) * interval '1 minute'
                              end,
           last_attempt_at  = v_now
     where content_id = p_content_id
    returning * into v_row;
  end if;

  if not found then
    return jsonb_build_object('success', false,
                              'error', 'Konten tidak ditemukan.');
  end if;

  return jsonb_build_object(
    'success', true,
    'content_id', v_row.content_id,
    'status', v_row.content_status,
    'publish_attempts', v_row.publish_attempts,
    'next_retry_at', v_row.next_retry_at,
    'published_date', v_row.published_date
  );
end;
$$;

-- Hanya service_role (Worker dengan secret key) yang boleh memanggil.
revoke execute on function public.due_posts(date, text)
  from public, anon, authenticated;
revoke execute on function public.claim_large_upload(text, text)
  from public, anon, authenticated;
revoke execute on function public.mark_publish_result(text, boolean, text, text, text)
  from public, anon, authenticated;

grant execute on function public.due_posts(date, text) to service_role;
grant execute on function public.claim_large_upload(text, text) to service_role;
grant execute on function public.mark_publish_result(text, boolean, text, text, text)
  to service_role;
