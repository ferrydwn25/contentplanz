#!/usr/bin/env node
/**
 * YOUTUBE LARGE UPLOAD — GitHub Actions worker (ContentPlanz)
 *
 * Mengunggah SATU video besar (>100 MB, atau baris large_upload
 * eksplisit berapa pun ukurannya) per run ke YouTube via resumable
 * upload, lalu menandai hasilnya di API ContentPlanz.
 *
 * KONTRAK (Fase 6, 13 Des 2026 — API baru contentplanz.cv):
 * - LARGE_VIDEO_BYTES = 100 MB. Video di atas itu ditangani worker
 *   ini; dispatcher tidak pernah menyentuhnya.
 * - Actions (POST {secret, action, ...} + header Authorization
 *   Bearer, server-to-server saja): get_large_upload_queue,
 *   claim_large_upload, get_youtube_source {fileId, content_id},
 *   get_youtube_access_token, mark_upload_progress,
 *   mark_publish_result. Antrean hanya berisi job yang sudah
 *   waktunya (jadwal Asia/Jakarta + next_retry_at dihormati API).
 * - get_youtube_source menerima tiga bentuk sumber:
 *   mode large + downloadUrl + accessToken (Drive privat via
 *   jembatan GAS di API), mode large + downloadUrl saja (URL
 *   publik), dan mode base64 (file kecil; di-decode ke file temp).
 * - Worker TIDAK PERNAH me-refresh token YouTube sendiri; token
 *   diambil dari get_youtube_access_token (API me-refresh bila perlu).
 * - Metadata, parse id Drive, dan penanganan 308: title fallback
 *   (content_title / baris pertama caption / "Video ContentPlan",
 *   maks 100), description caption + hashtag maks 5000, tags total
 *   maks 500, privacy default private, madeForKids boolean.
 *   Tanpa categoryId, tanpa thumbnail.
 *
 * ENV (dari GitHub repo secrets, TIDAK PERNAH di-hardcode):
 *   CONTENTPLANZ_API_URL (mis. https://contentplanz.cv/api) +
 *   WORKER_API_SECRET — jalur utama Fase 6.
 *   Fallback lama: GAS_WEB_APP_URL + GAS_API_SECRET (kontrak GAS,
 *   bentuk action sama) bila env baru belum diisi.
 *   YT_LARGE_CHUNK_MB (opsional, default 8; kelipatan 256 KB)
 *   YT_LARGE_BUDGET_MIN (opsional, default 270 = 4,5 jam)
 *
 * KELUAR (exit code):
 *   0 = published, ATAU antrean kosong, ATAU claim gagal/belum
 *       waktunya (run berikutnya boleh mencoba lagi).
 *   1 = job gagal (retryable/permanen) atau error infrastruktur.
 *
 * KEAMANAN LOG: token, secret, session URI, dan URL API TIDAK
 * PERNAH ditulis ke log — log hanya content_id, ukuran, offset,
 * dan reason.
 *
 * DISK: video diunduh/di-decode dulu ke SATU file temp (streaming,
 * tidak pernah dibuffer utuh di memori; base64 memang sudah utuh di
 * memori dari respons API). Runner GitHub-hosted muat satu file
 * temp sampai 5 GB; file temp SELALU dihapus di finally.
 *
 * Node.js 20, hanya built-in (fetch/fs/stream/os/path) — tanpa
 * dependensi. CommonJS (require).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/* Ambang video besar — sama dengan MAX_MEDIA_BYTES di Config.gs GAS. */
const LARGE_VIDEO_BYTES = 100 * 1024 * 1024;
/* Chunk YouTube harus kelipatan 256 KB. */
const MIN_CHUNK_BYTES = 256 * 1024;
const DEFAULT_CHUNK_MB = 8;
const DEFAULT_BUDGET_MIN = 270; // 4,5 jam (di bawah timeout job 300 mnt)
/* Tandai progress tiap 64 MB ATAU tiap 5 menit (mana dulu). */
const PROGRESS_BYTES = 64 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 5 * 60 * 1000;
/* Timeout: GAS 30 dtk, PUT chunk 120 dtk, query sesi 30 dtk. */
const GAS_TIMEOUT_MS = 30000;
const CHUNK_TIMEOUT_MS = 120000;
const SESSION_QUERY_TIMEOUT_MS = 30000;
/* Retry per chunk untuk 5xx/429/408/timeout: backoff 2s/4s/8s, maks 3x. */
const MAX_CHUNK_RETRIES = 3;
const BACKOFF_MS = [2000, 4000, 8000];
/* Retry berikutnya selalu +1 jam (mark_publish_result GAS). */
const RETRY_AFTER_MS = 60 * 60 * 1000;
const YT_UPLOAD_ENDPOINT = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';

/* Diisi main() dari env setelah validasi. */
let API_URL = '';
let API_SECRET = '';

function truncate(str, max) {
  const s = String(str == null ? '' : str);
  return s.length > max ? s.slice(0, max) : s;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fmtSize(bytes) {
  const n = Number(bytes || 0);
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = String(totalSec % 60).padStart(2, '0');
  return m + 'm' + s + 's';
}

/* Error upload dengan reason mesin + apakah boleh di-retry. */
class UploadError extends Error {
  constructor(reason, detail, retryable) {
    super(reason + (detail ? ': ' + detail : ''));
    this.reason = reason;
    this.detail = detail || '';
    this.retryable = !!retryable;
  }
}

/* fetch + timeout (AbortController). */
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/* POST satu action API. Auth ganda: header Bearer + body.secret
 * (API baru menerima keduanya; GAS lama membaca body.secret).
 * Lempar Error bila HTTP gagal / success:false. */
async function apiPost(action, payload) {
  const res = await fetchWithTimeout(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + API_SECRET
    },
    body: JSON.stringify({ secret: API_SECRET, action, ...(payload || {}) })
  }, GAS_TIMEOUT_MS);
  const data = await readJson(res);
  if (!res.ok || !data || data.success === false) {
    const msg = (data && data.error) ? String(data.error) : ('HTTP ' + res.status);
    throw new Error('API ' + action + ' gagal: ' + msg);
  }
  return data;
}

/* Tandai progress (best-effort: gagal menandai tidak menggagalkan job).
 * Hanya dipanggil saat status masih 'Uploading' — GAS hanya menyimpan
 * progress dalam status itu. */
async function markProgress(contentId, sessionUri, uploadedBytes, runId) {
  try {
    await apiPost('mark_upload_progress', {
      content_id: contentId,
      ...(sessionUri ? { session_uri: sessionUri } : {}),
      uploaded_bytes: uploadedBytes,
      run_id: runId
    });
  } catch (e) {
    console.error(`[yt-large] mark_upload_progress gagal ${contentId}: ${e.message}`);
  }
}

/* Tandai hasil akhir (best-effort). publish_attempts dinaikkan API.
 * success/error eksplisit disertakan supaya API baru dan GAS lama
 * sama-sama membaca maksudnya tanpa menebak dari status. */
async function markResult(contentId, status, extra) {
  try {
    await apiPost('mark_publish_result', {
      content_id: contentId,
      status,
      success: status === 'Published',
      ...((extra && extra.publish_error) ? { error: extra.publish_error } : {}),
      ...(extra || {})
    });
  } catch (e) {
    console.error(`[yt-large] mark_publish_result gagal ${contentId}: ${e.message}`);
  }
}

/* Ambil id file Drive dari video_url. Menerima (mirror dispatcher):
 * - https://drive.google.com/file/d/<id>/view (dan /file/d/<id> apa pun)
 * - uc?id=<id> / open?id=<id>
 * - id mentah (bare id). */
function parseDriveFileId(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  let m = s.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  m = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return '';
}

/* Metadata YouTube dari baris CONTENTS (mirror dispatcher).
 * Kolom hashtag di Sheet bernama "hashtag" (singular); "hashtags"
 * diterima sebagai fallback. */
function buildYouTubeMetadata(post) {
  const caption = String(post.caption || '');
  const rawTitle = String(post.content_title || '').trim();
  const firstLine = caption.split(/\r?\n/)[0].trim();
  const title = (rawTitle || firstLine || 'Video ContentPlan').slice(0, 100);

  const hashtagStr = String(post.hashtag || post.hashtags || '').trim();
  let description = caption;
  if (hashtagStr && !caption.includes(hashtagStr)) {
    description = (description ? description + '\n\n' : '') + hashtagStr;
  }
  description = description.slice(0, 5000);

  /* Tag: buang "#", pisah spasi/koma; total (termasuk pemisah) <= 500 karakter. */
  const tags = [];
  let total = 0;
  for (const raw of hashtagStr.split(/[\s,]+/)) {
    const tag = raw.replace(/^#+/, '').trim();
    if (!tag) continue;
    const add = (tags.length ? 1 : 0) + tag.length;
    if (total + add > 500) break;
    tags.push(tag);
    total += add;
  }

  const privacyRaw = String(post.youtube_privacy || '').toLowerCase();
  const privacyStatus = ['private', 'unlisted', 'public'].includes(privacyRaw) ? privacyRaw : 'private';
  const madeForKids = post.made_for_kids === true || post.made_for_kids === 'true';
  return { title, description, tags, privacyStatus, madeForKids };
}

/* Baca satu chunk dari file temp pada offset tertentu. */
async function readFileChunk(fh, start, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, start);
  if (bytesRead !== len) {
    throw new UploadError(
      'gagal_membaca_file_video',
      `Hanya terbaca ${bytesRead} dari ${len} byte pada offset ${start}.`,
      true
    );
  }
  return buf;
}

/* Buka sesi resumable upload YouTube (mirror dispatcher initiate).
 * SENGAJA tanpa categoryId. */
async function initiateYouTubeUpload(token, meta, mimeType, fileSize) {
  let res;
  try {
    res = await fetchWithTimeout(YT_UPLOAD_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(fileSize)
      },
      body: JSON.stringify({
        snippet: { title: meta.title, description: meta.description, tags: meta.tags },
        status: { privacyStatus: meta.privacyStatus, selfDeclaredMadeForKids: meta.madeForKids }
      })
    }, CHUNK_TIMEOUT_MS);
  } catch (e) {
    return {
      ok: false,
      reason: 'gagal_memulai_upload_youtube',
      detail: truncate(e.name === 'AbortError' ? 'timeout saat membuka sesi resumable' : e.message, 300),
      retryable: true
    };
  }
  const text = await res.text();
  if (res.status === 200) {
    const sessionUri = res.headers.get('location');
    if (!sessionUri) {
      return { ok: false, reason: 'gagal_memulai_upload_youtube', detail: 'Google tidak mengembalikan session URI.', retryable: true };
    }
    return { ok: true, sessionUri };
  }
  if ((res.status === 400 || res.status === 403) && text.includes('quotaExceeded')) {
    return { ok: false, reason: 'kuota_youtube_habis', detail: truncate(text, 300), retryable: false };
  }
  if (res.status === 401) {
    return { ok: false, reason: 'token_youtube_ditolak', detail: truncate(text, 300), retryable: true };
  }
  if (res.status >= 500 || res.status === 429 || res.status === 408) {
    return { ok: false, reason: 'gagal_memulai_upload_youtube', detail: truncate('HTTP ' + res.status + ' ' + text, 300), retryable: true };
  }
  return { ok: false, reason: 'youtube_menolak_metadata', detail: truncate('HTTP ' + res.status + ' ' + text, 300), retryable: false };
}

/* Tanya server berapa byte yang sudah diterima sesi ini (PUT kosong,
 * Content-Range: bytes * /<total>).
 * -> { ok, offset } | { ok, dead } (404/410: sesi mati, mulai baru)
 *    | { ok, complete, videoId } (sesi ternyata sudah selesai)
 *    | { ok:false, reason, detail, retryable } */
async function querySession(sessionUri, token, total) {
  let res;
  try {
    res = await fetchWithTimeout(sessionUri, {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Range': 'bytes */' + total,
        'Content-Length': '0'
      },
      body: ''
    }, SESSION_QUERY_TIMEOUT_MS);
  } catch (e) {
    return {
      ok: false,
      reason: 'gagal_memeriksa_sesi_upload',
      detail: truncate(e.name === 'AbortError' ? 'timeout saat memeriksa sesi' : e.message, 300),
      retryable: true
    };
  }
  if (res.status === 404 || res.status === 410) return { ok: true, dead: true };
  if (res.status === 200 || res.status === 201) {
    let videoId = '';
    try { videoId = JSON.parse(await res.text()).id || ''; } catch (e) { videoId = ''; }
    return { ok: true, complete: true, videoId };
  }
  if (res.status === 308) {
    const rangeHeader = res.headers.get('range');
    const m = rangeHeader ? String(rangeHeader).match(/bytes=0-(\d+)/) : null;
    return { ok: true, offset: m ? Number(m[1]) + 1 : 0 };
  }
  return { ok: false, reason: 'gagal_memeriksa_sesi_upload', detail: 'HTTP ' + res.status, retryable: true };
}

/* SATU percobaan PUT chunk. Lempar (throw) hanya untuk error jaringan /
 * timeout; hasil HTTP dikembalikan sebagai objek supaya pemanggil bisa
 * memutuskan retry/backoff/refresh token.
 * -> { done, videoId } | { nextOffset } (308) | { fail:{reason,detail,retryable} }
 *
 * BEDA DENGAN DISPATCHER: PUT chunk di sini menyertakan header
 * Authorization (dispatcher tidak). Sesi resumable YouTube menerima
 * keduanya; dengan header ini, 401 benar-benar berarti token mati
 * sehingga alur refresh token di bawah menjadi bermakna. */
async function putChunkOnce(sessionUri, token, buf, start, total) {
  const end = start + buf.length - 1;
  const res = await fetchWithTimeout(sessionUri, {
    method: 'PUT',
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': String(buf.length)
    },
    body: buf
  }, CHUNK_TIMEOUT_MS);
  const text = await res.text();
  if (res.status === 200 || res.status === 201) {
    let videoId = '';
    try { videoId = JSON.parse(text).id || ''; } catch (e) { videoId = ''; }
    if (!videoId) {
      return { fail: { reason: 'gagal_upload_video_youtube', detail: 'YouTube tidak mengembalikan id video.', retryable: true } };
    }
    return { done: true, videoId };
  }
  if (res.status === 308) {
    const rangeHeader = res.headers.get('range');
    const m = rangeHeader ? String(rangeHeader).match(/bytes=0-(\d+)/) : null;
    const next = m ? Number(m[1]) + 1 : end + 1;
    return { nextOffset: next };
  }
  if (res.status === 401) {
    return { fail: { reason: 'token_youtube_ditolak', detail: truncate(text, 300), retryable: true } };
  }
  if ((res.status === 400 || res.status === 403) && text.includes('quotaExceeded')) {
    return { fail: { reason: 'kuota_youtube_habis', detail: truncate(text, 300), retryable: false } };
  }
  if (res.status >= 500 || res.status === 429 || res.status === 408) {
    return { fail: { reason: 'gagal_upload_video_youtube', detail: truncate('HTTP ' + res.status + ' ' + text, 300), retryable: true } };
  }
  return { fail: { reason: 'youtube_menolak_upload', detail: truncate('HTTP ' + res.status + ' ' + text, 300), retryable: false } };
}

/* PUT satu chunk dengan penanganan lengkap (mirror logika 308 dispatcher):
 * - 308 + Range parsial -> kirim ulang hanya ekor yang belum diterima (maks 3x).
 * - 308 tanpa Range / next == end+1 -> chunk diterima penuh.
 * - 401 -> refresh token SEKALI per chunk, kirim ulang chunk; 401 kedua -> gagal retryable.
 * - 5xx/429/408/timeout jaringan -> backoff 2s/4s/8s, maks 3x per chunk.
 * - 400/403 quotaExceeded -> gagal PERMANEN kuota_youtube_habis.
 * - 4xx lain -> gagal PERMANEN youtube_menolak_upload.
 * tokenState: { token, refresh: async () => boolean }.
 * -> { done, videoId } | { done:false, nextOffset } */
async function uploadChunk(sessionUri, tokenState, fh, start, chunkLen, total) {
  let curStart = start;
  let curBuf = await readFileChunk(fh, start, chunkLen);
  let partialSends = 0;
  let backoffTries = 0;
  let refreshed = false;
  for (;;) {
    let r;
    try {
      r = await putChunkOnce(sessionUri, tokenState.token, curBuf, curStart, total);
    } catch (e) {
      /* Error jaringan / timeout PUT. */
      if (backoffTries < MAX_CHUNK_RETRIES) {
        await sleep(BACKOFF_MS[backoffTries]);
        backoffTries++;
        continue;
      }
      throw new UploadError(
        'gagal_upload_video_youtube',
        truncate(e.name === 'AbortError' ? 'timeout PUT chunk' : e.message, 300),
        true
      );
    }
    if (r.done) return { done: true, videoId: r.videoId };
    if (r.nextOffset !== undefined) {
      if (r.nextOffset >= total) {
        throw new UploadError(
          'gagal_upload_video_youtube',
          'Seluruh byte diterima server tapi YouTube tidak mengonfirmasi video.',
          true
        );
      }
      if (r.nextOffset >= curStart + curBuf.length) return { done: false, nextOffset: r.nextOffset };
      /* NOTE (koordinator, 4 Des): server bisa lebih dari satu chunk di
       * depan (sesi lama yang progress-nya tertinggal di Sheet) — dalam
       * hal itu JANGAN kirim ulang ekor (subarray kosong = PUT
       * malformed), melainkan kembalikan nextOffset apa adanya; pemanggil
       * membaca ulang chunk berikutnya dari file temp pada offset itu. */
      if (r.nextOffset <= curStart) {
        throw new UploadError(
          'gagal_upload_video_youtube',
          'Server tidak menerima chunk (Range tidak maju).',
          true
        );
      }
      /* Parsial: kirim ulang hanya ekor chunk yang belum diterima. */
      partialSends++;
      if (partialSends > 3) {
        throw new UploadError('gagal_upload_video_youtube', 'Chunk ditolak berulang oleh server.', true);
      }
      curBuf = curBuf.subarray(r.nextOffset - curStart);
      curStart = r.nextOffset;
      continue;
    }
    const f = r.fail;
    if (f.reason === 'token_youtube_ditolak' && !refreshed) {
      refreshed = true;
      const ok = await tokenState.refresh();
      if (ok) continue; /* kirim ulang chunk dengan token baru */
      throw new UploadError('token_youtube_ditolak', f.detail, true);
    }
    if (f.retryable && backoffTries < MAX_CHUNK_RETRIES) {
      await sleep(BACKOFF_MS[backoffTries]);
      backoffTries++;
      continue;
    }
    throw new UploadError(f.reason, f.detail, f.retryable);
  }
}

/* Unduh sumber video ke file temp (streaming; tidak pernah dibuffer
 * utuh). Token opsional: Drive privat membutuhkannya, URL publik
 * tidak. Lempar UploadError retryable bila ukuran akhir tidak sama
 * dengan fileSize. */
async function downloadSourceFile(downloadUrl, accessToken, destPath, expectedSize, onProgress) {
  let res;
  try {
    res = await fetch(downloadUrl, {
      headers: accessToken ? { Authorization: 'Bearer ' + accessToken } : {},
      redirect: 'follow'
    });
  } catch (e) {
    throw new UploadError(
      'gagal_mengambil_video_dari_drive',
      truncate(e.name === 'AbortError' ? 'timeout saat mengunduh dari Drive' : e.message, 300),
      true
    );
  }
  if (!res.ok || !res.body) {
    throw new UploadError('gagal_mengambil_video_dari_drive', 'Drive mengembalikan HTTP ' + res.status, true);
  }
  const ws = fs.createWriteStream(destPath);
  let written = 0;
  try {
    for await (const chunk of res.body) {
      const buf = Buffer.from(chunk);
      written += buf.length;
      await new Promise((resolve, reject) => {
        ws.write(buf, (err) => (err ? reject(err) : resolve()));
      });
      if (onProgress) onProgress(written);
    }
  } catch (e) {
    if (e instanceof UploadError) throw e;
    throw new UploadError('gagal_mengambil_video_dari_drive', truncate(e.message, 300), true);
  } finally {
    await new Promise((resolve) => ws.end(resolve));
  }
  if (written !== expectedSize) {
    throw new UploadError(
      'gagal_mengambil_video_dari_drive',
      `Ukuran unduhan ${written} byte tidak sama dengan fileSize ${expectedSize} byte.`,
      true
    );
  }
  return written;
}

function logProgress(uploaded, total, startedAt) {
  const pct = ((uploaded / total) * 100).toFixed(1);
  const elapsedMs = Date.now() - startedAt;
  const elapsedSec = Math.max(1, Math.floor(elapsedMs / 1000));
  const rate = uploaded / elapsedSec; /* byte/detik */
  const etaMs = rate > 0 ? ((total - uploaded) / rate) * 1000 : 0;
  console.log(
    `[yt-large] ${fmtSize(uploaded)} / ${fmtSize(total)} (${pct}%) — ` +
    `berlalu ${fmtDuration(elapsedMs)}, ETA ~${fmtDuration(etaMs)}`
  );
}

async function main() {
  const startedAt = Date.now();

  /* 1. Env — jalur utama API baru, fallback kontrak GAS lama.
   * Fail fast bila keduanya belum diset. */
  API_URL = process.env.CONTENTPLANZ_API_URL || process.env.GAS_WEB_APP_URL || '';
  API_SECRET = process.env.WORKER_API_SECRET || process.env.GAS_API_SECRET || '';
  if (!API_URL || !API_SECRET) {
    console.error('[yt-large] CONTENTPLANZ_API_URL + WORKER_API_SECRET (atau fallback GAS_WEB_APP_URL + GAS_API_SECRET) wajib diisi lewat GitHub repo secrets (tidak boleh di-hardcode).');
    return 1;
  }
  console.log('[yt-large] API: ' + (process.env.CONTENTPLANZ_API_URL ? 'ContentPlanz baru' : 'GAS lama (fallback)'));

  /* Chunk: harus kelipatan 256 KB; dibulatkan ke bawah bila perlu. */
  let chunkMb = Number(process.env.YT_LARGE_CHUNK_MB || DEFAULT_CHUNK_MB);
  if (!isFinite(chunkMb) || chunkMb <= 0) chunkMb = DEFAULT_CHUNK_MB;
  let chunkSize = Math.floor((chunkMb * 1024 * 1024) / MIN_CHUNK_BYTES) * MIN_CHUNK_BYTES;
  if (chunkSize < MIN_CHUNK_BYTES) chunkSize = MIN_CHUNK_BYTES;
  if (chunkSize !== chunkMb * 1024 * 1024) {
    console.log(`[yt-large] chunk disesuaikan ke ${fmtSize(chunkSize)} (harus kelipatan 256 KB).`);
  }
  let budgetMin = Number(process.env.YT_LARGE_BUDGET_MIN || DEFAULT_BUDGET_MIN);
  if (!isFinite(budgetMin) || budgetMin <= 0) budgetMin = DEFAULT_BUDGET_MIN;
  const deadline = startedAt + budgetMin * 60 * 1000;
  const runId = 'gha-' + (process.env.GITHUB_RUN_ID || String(Date.now()));

  /* 2. Ambil antrean (maks 5, tertua dulu — diurutkan GAS). */
  let queueData;
  try {
    queueData = await apiPost('get_large_upload_queue', {});
  } catch (e) {
    console.error('[yt-large] tidak bisa mengambil antrean dari API: ' + e.message);
    return 1;
  }
  const queue = Array.isArray(queueData.queue) ? queueData.queue : [];
  if (queue.length === 0) {
    console.log('[yt-large] no large uploads queued');
    return 0;
  }

  /* 3. SATU video per run: job pertama saja. */
  const job = queue[0];
  const contentId = String(job.content_id || '');
  if (!contentId) {
    console.error('[yt-large] job pertama antrean tidak punya content_id.');
    return 1;
  }
  console.log(`[yt-large] job ${contentId} (brand ${String(job.brand_name || '')}, antrean ${queue.length}) run ${runId}`);
  try {
    await apiPost('claim_large_upload', { content_id: contentId, run_id: runId });
  } catch (e) {
    /* Claim gagal (sudah diklaim run lain / belum waktunya) -> lewati run ini. */
    console.log(`[yt-large] claim gagal untuk ${contentId}: ${e.message} — lewati run ini.`);
    return 0;
  }
  console.log(`[yt-large] diklaim ${contentId} (run ${runId})`);

  /* Sisa alur job ini: UploadError -> tandai Retry/Failed + exit 1;
   * error tak terduga -> best-effort Retry + exit 1; temp selalu dihapus. */
  let tempPath = null;
  let sessionUri = String(job.upload_session_uri || '');
  let uploadedBytes = Number(job.uploaded_bytes || 0);
  if (!isFinite(uploadedBytes) || uploadedBytes < 0) uploadedBytes = 0;
  try {
    /* 4. Id file Drive dari video_url (boleh kosong untuk URL
     * publik: API menyelesaikan sumber dari content_id). */
    const fileId = parseDriveFileId(job.video_url);

    /* 5. Sumber video via API (Drive privat diteruskan jembatan
     * GAS di sisi API; URL publik/base64 juga diterima). */
    let source;
    try {
      source = await apiPost('get_youtube_source', { fileId, content_id: contentId });
    } catch (e) {
      throw new UploadError('gagal_mengambil_video_dari_drive', truncate(e.message, 300), true);
    }
    const isBase64 = source.mode === 'base64' && typeof source.base64 === 'string' && source.base64.length > 0;
    let fileSize = Number(source.fileSize || 0);
    if (isBase64 && (!fileSize || !isFinite(fileSize) || fileSize <= 0)) {
      fileSize = Buffer.byteLength(source.base64, 'base64');
    }
    if (!fileSize || !isFinite(fileSize) || fileSize <= 0 || (!source.downloadUrl && !isBase64)) {
      throw new UploadError('gagal_mengambil_video_dari_drive', 'API tidak mengembalikan sumber video yang valid (fileSize + downloadUrl/base64).', true);
    }
    console.log(`[yt-large] sumber: ${String(source.fileName || '')} (${fmtSize(fileSize)}, ${String(source.mimeType || '')})`);

    /* Tanpa safety valve ukuran: baris yang sampai ke worker sudah
     * ditandai large_upload=true secara eksplisit (dispatcher melewatinya
     * sebagai large_video_queued), jadi worker mengunggahnya berapa pun
     * ukurannya. Ini juga jalur cadangan yang kokoh (chunk 8 MB + retry
     * per chunk) saat jalur dispatcher terus terminated pada file kecil
     * (kasus TJR Clipper batch A, 12 Des 2026: Clip Vault Daily + The
     * Daily Cut gagal 2-3x di dispatcher). Valve lama justru membuat
     * baris kecil yang ter-flag berputar selamanya: worker mengembalikan
     * ke dispatcher, dispatcher melewatinya lagi. */
    if (fileSize <= LARGE_VIDEO_BYTES) {
      console.log(`[yt-large] ${contentId}: ukuran ${fmtSize(fileSize)} <= 100 MB — tetap diunggah worker (large_upload eksplisit).`);
    }

    /* 6. Token akses YouTube saat ini dari API (refresh di sisi API). */
    let ytToken;
    const fetchYouTubeToken = async () => {
      let data;
      try {
        data = await apiPost('get_youtube_access_token', { brand_name: job.brand_name, youtube_conn_id: job.youtube_conn_id || '', content_id: contentId });
      } catch (e) {
        throw new UploadError('token_fetch_failed', truncate(e.message, 300), true);
      }
      if (!data.access_token) {
        throw new UploadError('token_fetch_failed', 'API tidak mengembalikan access token YouTube.', true);
      }
      return String(data.access_token);
    };
    ytToken = await fetchYouTubeToken();
    const tokenState = {
      get token() { return ytToken; },
      refresh: async () => {
        try {
          ytToken = await fetchYouTubeToken();
          console.log(`[yt-large] token YouTube diperbarui untuk ${contentId}`);
          return true;
        } catch (e) {
          console.error(`[yt-large] refresh token YouTube gagal untuk ${contentId}: ${e.message}`);
          return false;
        }
      }
    };

    /* 7. Resume atau initiate sesi resumable. */
    const meta = buildYouTubeMetadata(job);
    let offset = uploadedBytes;
    if (sessionUri && offset > 0) {
      const q = await querySession(sessionUri, ytToken, fileSize);
      if (!q.ok) throw new UploadError(q.reason, q.detail, q.retryable);
      if (q.dead) {
        console.log(`[yt-large] sesi lama ${contentId} mati (404/410) — mulai sesi baru.`);
        sessionUri = '';
        offset = 0;
      } else if (q.complete) {
        if (q.videoId) {
          /* Run sebelumnya ternyata sudah selesai mengunggah tapi belum
           * sempat menandai — tandai Published sekarang. */
          console.log(`[yt-large] sesi ${contentId} ternyata sudah selesai di run sebelumnya.`);
          await markResult(contentId, 'Published', { platform_post_id: q.videoId });
          console.log(`[yt-large] Published ${contentId} video ${q.videoId} (resume sesi selesai)`);
          return 0;
        }
        console.log(`[yt-large] sesi ${contentId} selesai tanpa id video — mulai sesi baru.`);
        sessionUri = '';
        offset = 0;
      } else {
        offset = q.offset;
        console.log(`[yt-large] lanjutkan sesi ${contentId} dari ${fmtSize(offset)} (server sudah menerima ${fmtSize(offset)}).`);
      }
    }
    if (!sessionUri) {
      let init = await initiateYouTubeUpload(ytToken, meta, source.mimeType || 'video/mp4', fileSize);
      if (!init.ok && init.reason === 'token_youtube_ditolak') {
        const ok = await tokenState.refresh();
        if (ok) init = await initiateYouTubeUpload(ytToken, meta, source.mimeType || 'video/mp4', fileSize);
      }
      if (!init.ok) throw new UploadError(init.reason, init.detail, init.retryable);
      sessionUri = init.sessionUri;
      offset = 0;
      console.log(`[yt-large] sesi resumable baru dibuka untuk ${contentId}`);
    }
    /* Simpan sesi + offset segera (juga saat resume, supaya API tahu
     * offset yang dikonfirmasi server). */
    uploadedBytes = offset;
    await markProgress(contentId, sessionUri, uploadedBytes, runId);

    /* 8. Siapkan file temp dari sumber (unduh streaming / decode base64). */
    const tmpDir = process.env.RUNNER_TEMP || os.tmpdir();
    const safeId = contentId.replace(/[^A-Za-z0-9_-]/g, '_');
    tempPath = path.join(tmpDir, `yt-large-${safeId}-${runId}.tmp`);
    if (isBase64) {
      console.log('[yt-large] sumber mode base64 — decode ke file temp ...');
      const bytes = Buffer.from(source.base64, 'base64');
      if (bytes.length !== fileSize) {
        throw new UploadError(
          'gagal_mengambil_video_dari_drive',
          `Ukuran base64 ter-decode ${bytes.length} byte tidak sama dengan fileSize ${fileSize} byte.`,
          true
        );
      }
      await fs.promises.writeFile(tempPath, bytes);
    } else {
      console.log(`[yt-large] mengunduh ke file temp (satu file, maks 5 GB di runner) ...`);
      let lastDlLog = 0;
      await downloadSourceFile(source.downloadUrl, source.accessToken, tempPath, fileSize, (written) => {
        if (written - lastDlLog >= 256 * 1024 * 1024 || written === fileSize) {
          lastDlLog = written;
          console.log(`[yt-large] unduh ${fmtSize(written)} / ${fmtSize(fileSize)}`);
        }
      });
    }
    console.log(`[yt-large] sumber siap di file temp, ukuran terverifikasi ${fmtSize(fileSize)}`);

    /* 9–11. Upload per chunk dari file temp, dengan budget keseluruhan. */
    if (Date.now() > deadline) {
      throw new UploadError(
        'batas_waktu_worker',
        `Budget ${budgetMin} menit habis sebelum upload dimulai; sesi + offset tersimpan, lanjut di run berikutnya.`,
        true
      );
    }
    const fh = await fs.promises.open(tempPath, 'r');
    const uploadStartedAt = Date.now();
    let lastProgressMark = Date.now();
    let lastProgressBytes = offset;
    try {
      let uploaded = offset;
      while (uploaded < fileSize) {
        /* 11. Budget: jangan mulai chunk baru setelah batas. */
        if (Date.now() > deadline) {
          throw new UploadError(
            'batas_waktu_worker',
            `Budget ${budgetMin} menit habis pada ${fmtSize(uploaded)} / ${fmtSize(fileSize)}; sesi + offset tersimpan, lanjut di run berikutnya.`,
            true
          );
        }
        const chunkLen = Math.min(chunkSize, fileSize - uploaded);
        const r = await uploadChunk(sessionUri, tokenState, fh, uploaded, chunkLen, fileSize);
        if (r.done) {
          uploaded = fileSize;
          uploadedBytes = uploaded;
          await markProgress(contentId, sessionUri, uploadedBytes, runId);
          logProgress(uploaded, fileSize, uploadStartedAt);
          /* 12. Sukses: hanya id video asli YouTube yang menandai Published. */
          await markResult(contentId, 'Published', { platform_post_id: r.videoId });
          console.log(`[yt-large] Published ${contentId} video ${r.videoId}`);
          return 0;
        }
        uploaded = r.nextOffset;
        uploadedBytes = uploaded;
        logProgress(uploaded, fileSize, uploadStartedAt);
        /* 10. Progress tiap 64 MB ATAU tiap 5 menit. */
        if (uploaded - lastProgressBytes >= PROGRESS_BYTES || Date.now() - lastProgressMark >= PROGRESS_INTERVAL_MS) {
          await markProgress(contentId, sessionUri, uploadedBytes, runId);
          lastProgressBytes = uploaded;
          lastProgressMark = Date.now();
        }
      }
      throw new UploadError(
        'gagal_upload_video_youtube',
        'Seluruh byte terkirim tapi YouTube tidak mengonfirmasi video.',
        true
      );
    } finally {
      await fh.close();
    }
  } catch (e) {
    if (e instanceof UploadError) {
      const detail = e.detail ? `${e.reason}: ${e.detail}` : e.reason;
      console.error(`[yt-large] gagal ${contentId}: ${detail}`);
      /* 10. Simpan progress terakhir dulu (status masih Uploading),
       * baru tandai hasil — supaya run berikutnya bisa resume. */
      if (sessionUri || uploadedBytes > 0) {
        await markProgress(contentId, sessionUri || undefined, uploadedBytes, runId);
      }
      if (e.retryable) {
        await markResult(contentId, 'Retry', {
          publish_error: truncate(detail, 500),
          next_retry_at: new Date(Date.now() + RETRY_AFTER_MS).toISOString()
        });
      } else {
        await markResult(contentId, 'Failed', { publish_error: truncate(detail, 500) });
      }
      return 1;
    }
    console.error(`[yt-large] error tak terduga ${contentId}: ${(e && e.stack) || e}`);
    if (sessionUri || uploadedBytes > 0) {
      await markProgress(contentId, sessionUri || undefined, uploadedBytes, runId);
    }
    await markResult(contentId, 'Retry', {
      publish_error: truncate('error_tak_terduga: ' + ((e && e.message) || String(e)), 500),
      next_retry_at: new Date(Date.now() + RETRY_AFTER_MS).toISOString()
    });
    return 1;
  } finally {
    /* 12. File temp SELALU dihapus (sukses maupun gagal). */
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath);
        console.log('[yt-large] file temp dihapus');
      } catch (err) {
        console.error('[yt-large] gagal menghapus file temp: ' + err.message);
      }
    }
  }
}

main().then((code) => {
  process.exitCode = code;
}).catch((e) => {
  console.error('[yt-large] fatal: ' + ((e && e.stack) || e));
  process.exitCode = 1;
});
