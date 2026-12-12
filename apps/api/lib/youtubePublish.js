/**
 * ContentPlan - lib/youtubePublish.js
 *
 * Publish YouTube (dispatcher cron + endpoint manual) - diekstrak VERBATIM
 * dari api/cron-publish.js (7 Des 2026) supaya router endpoint manual
 * nanti bisa memakainya tanpa menduplikasi logika token/Drive.
 *
 * Modul ESM mandiri - hanya butuh fetch global + ./refreshToken.js.
 * Gaya mengikuti lib/refreshToken.js dan lib/threadsPublish.js.
 * Token TIDAK PERNAH ditulis ke log - log hanya content_id + reason.
 *
 * SEMANTIK (sama persis seperti di cron-publish.js):
 * - Idempotensi: post.platform_post_id sudah ada -> "already_published"
 *   (skip, tanpa percobaan, tanpa penandaan).
 * - Batas attempt: maks 2 attempt total (publish_attempts >= 2 ->
 *   "max_attempts_reached").
 * - Video > 100 MB (LARGE_VIDEO_BYTES) TIDAK PERNAH diunggah dispatcher:
 *   ditandai mark_large_upload (best effort) lalu reason
 *   "large_video_queued" - dihitung skipped (BUKAN failed) dan TIDAK
 *   memanggil mark_publish_result, supaya status tetap Ready dan worker
 *   GitHub Actions mengambilnya dari antrean GAS.
 * - Sukses HANYA bila API YouTube mengembalikan id video.
 * - Setelah SETIAP percobaan nyata, publishYouTubeNow menandai hasil
 *   via mark_publish_result: Published (berhasil), Failed (permanen),
 *   atau Retry (bisa diulang, next_retry_at = +1 jam) - cerminan persis
 *   logika penandaan handler cron-publish.js.
 * - Refresh token tetap lewat ./refreshToken.js (ensureFreshToken):
 *   refresh bila expires_at < 5 menit, invalid_grant -> "token_dicabut".
 *   TIDAK ADA logika expiry tambahan di sini (kasus Cuan 7 Des 2026:
 *   expires_at Sheet 60 hari padahal access token 1 jam - refresh
 *   diputuskan refreshToken.js, bukan file ini).
 * - Sesi resumable yang ditinggalkan (mis. budget waktu habis) TIDAK
 *   membuat video: YouTube baru membuat video saat chunk TERAKHIR
 *   diterima, jadi percobaan berikutnya mengulang upload dari nol
 *   dengan aman.
 * - Multi-channel YouTube (8 Des 2026): satu brand boleh punya >1
 *   koneksi YouTube (mis. Babol Global + Babol Indo). Postingan yang
 *   menyimpan youtube_conn_id diterbitkan ke channel itu persis;
 *   postingan tanpa field itu memakai koneksi pertama brand|youtube;
 *   conn_id yang tidak dikenal gagal permanen, bukan fallback ke
 *   channel lain. Kolom youtube_conn_id di CONTENTS + patch GAS
 *   (GAS-MULTICHANNEL-PATCH.md) yang membuatnya persisten untuk cron.
 */

import { ensureFreshToken } from "./refreshToken.js";

/* Ukuran chunk streaming upload (8 MB): paling banyak satu chunk yang
 * ditahan di memori pada satu waktu. */
const CHUNK_SIZE = 8 * 1024 * 1024;
/* Ambang video besar (100 MB, sama dengan MAX_MEDIA_BYTES di Config.gs):
 * video di atas ambang ini TIDAK PERNAH diunggah dispatcher — dispatcher
 * menandainya via mark_large_upload dan mengantrekannya ke worker
 * GitHub Actions (lihat publishYouTube langkah 6b). */
const LARGE_VIDEO_BYTES = 100 * 1024 * 1024;
/* Timeout: resolve sumber dari GAS 10 dtk, buka sesi + tiap chunk 20 dtk. */
const GAS_TIMEOUT_MS = 10000;
const UPLOAD_TIMEOUT_MS = 20000;
/* Budget waktu per posting (env YT_PUBLISH_BUDGET_MS, default 45 dtk):
 * di bawah maxDuration 60 dtk di vercel.json supaya masih ada waktu
 * untuk menandai hasil + menjawab respons. */
const DEFAULT_PUBLISH_BUDGET_MS = 45000;

function truncate(str, max) {
  const s = String(str == null ? "" : str);
  return s.length > max ? s.slice(0, max) : s;
}

/* Alasan yang TIDAK BOLEH di-retry: percobaan ulang tidak akan mengubah
 * hasilnya (token dicabut, kuota habis, metadata ditolak, dst.). Semua
 * alasan lain dianggap retryable, begitu juga HTTP 5xx / 429 / 408
 * apa pun alasannya. */
const PERMANENT_REASONS = new Set([
  "already_published",
  "max_attempts_reached",
  "video_tidak_ditemukan",
  "token_dicabut",
  "kuota_youtube_habis",
  "youtube_menolak_metadata",
  "youtube_menolak_upload",
  "youtube_conn_id_tidak_dikenal",
  "publish_belum_diimplementasikan"
]);

function isRetryable(reason, httpStatus) {
  if (typeof httpStatus === "number" && (httpStatus >= 500 || httpStatus === 429 || httpStatus === 408)) return true;
  return !PERMANENT_REASONS.has(reason);
}

/* Ambil id file Drive dari video_url. Menerima:
 * - https://drive.google.com/file/d/<id>/view (dan /file/d/<id> apa pun)
 * - uc?id=<id> / open?id=<id>
 * - id mentah (bare id). */
function parseDriveFileId(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  let m = s.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  m = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return "";
}

/* Metadata YouTube dari baris CONTENTS. Kolom hashtag di Sheet bernama
 * "hashtag" (singular); "hashtags" diterima sebagai fallback. */
function buildYouTubeMetadata(post) {
  const caption = String(post.caption || "");
  const rawTitle = String(post.content_title || "").trim();
  const firstLine = caption.split(/\r?\n/)[0].trim();
  const title = (rawTitle || firstLine || "Video ContentPlan").slice(0, 100);

  const hashtagStr = String(post.hashtag || post.hashtags || "").trim();
  let description = caption;
  if (hashtagStr && !caption.includes(hashtagStr)) {
    description = (description ? description + "\n\n" : "") + hashtagStr;
  }
  description = description.slice(0, 5000);

  /* Tag: buang "#", pisah spasi/koma; total (termasuk pemisah) <= 500 karakter. */
  const tags = [];
  let total = 0;
  for (const raw of hashtagStr.split(/[\s,]+/)) {
    const tag = raw.replace(/^#+/, "").trim();
    if (!tag) continue;
    const add = (tags.length ? 1 : 0) + tag.length;
    if (total + add > 500) break;
    tags.push(tag);
    total += add;
  }

  const privacyRaw = String(post.youtube_privacy || "").toLowerCase();
  const privacyStatus = ["private", "unlisted", "public"].includes(privacyRaw) ? privacyRaw : "private";
  const madeForKids = post.made_for_kids === true || post.made_for_kids === "true";
  return { title, description, tags, privacyStatus, madeForKids };
}

/* fetch + parse JSON (toleran terhadap respons bukan JSON -> data null). */
async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    return { res, text, data };
  } finally {
    clearTimeout(timer);
  }
}

/* Ambil SEMUA koneksi OAuth sekali per cron run; yang dipakai dispatcher
 * hanya YouTube, diindeks dua arah (8 Des 2026, multi-channel):
 * - byKey: "brand_name|youtube" (brand dinormalisasi trim + lowercase)
 *   -> koneksi PERTAMA brand itu (jalur lama, postingan tanpa pilihan
 *   channel).
 * - byConnId: conn_id -> koneksi (jalur multi-channel; postingan yang
 *   menyimpan youtube_conn_id memakai ini).
 * Dua koneksi YouTube untuk brand yang sama TIDAK PERNAH saling menimpa
 * di indeks ini — masing-masing punya entri byConnId sendiri, dan byKey
 * hanya dipakai sebagai fallback. */
async function fetchYouTubeTokens(gasUrl, apiSecret) {
  const url = `${gasUrl}?api=oauth_tokens&secret=${encodeURIComponent(apiSecret)}`;
  const { res, data } = await fetchJsonWithTimeout(url, { redirect: "follow" }, GAS_TIMEOUT_MS);
  if (!res.ok || !data || data.success === false || !Array.isArray(data.connections)) {
    throw new Error("oauth_tokens gagal: HTTP " + res.status);
  }
  const byKey = new Map();
  const byConnId = new Map();
  for (const conn of data.connections) {
    if (String(conn.platform || "").toLowerCase() !== "youtube") continue;
    const key = String(conn.brand_name || "").trim().toLowerCase() + "|youtube";
    if (!byKey.has(key)) byKey.set(key, conn);
    if (conn.conn_id && !byConnId.has(String(conn.conn_id))) byConnId.set(String(conn.conn_id), conn);
  }
  return { byKey, byConnId };
}

/* Tandai hasil SATU posting ke GAS. Gagal menandai TIDAK menggagalkan
 * cron dan TIDAK ada jalur penanda lain — hanya dicatat ke log. */
async function markPublishResult(gasUrl, apiSecret, payload) {
  try {
    const { res, data } = await fetchJsonWithTimeout(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: apiSecret, action: "mark_publish_result", ...payload })
    }, GAS_TIMEOUT_MS);
    if (!res.ok || !data || data.success === false) {
      console.error(`cron-publish mark gagal ${payload.content_id}:`, "HTTP " + res.status);
    }
  } catch (e) {
    console.error(`cron-publish mark gagal ${payload.content_id}:`, e.message);
  }
}

/* Tandai SATU posting sebagai video besar (large_upload=true) supaya
 * worker GitHub Actions mengambilnya dari antrean GAS. Best effort:
 * gagal menandai TIDAK menggagalkan cron dan TIDAK PERNAH throw —
 * hanya dicatat ke log (mirip markPublishResult). */
async function markLargeUpload(gasUrl, apiSecret, contentId) {
  try {
    const { res, data } = await fetchJsonWithTimeout(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: apiSecret, action: "mark_large_upload", content_id: contentId })
    }, GAS_TIMEOUT_MS);
    if (!res.ok || !data || data.success === false) {
      console.error(`cron-publish mark_large_upload gagal ${contentId}:`, "HTTP " + res.status);
    }
  } catch (e) {
    console.error(`cron-publish mark_large_upload gagal ${contentId}:`, e.message);
  }
}

/* Minta sumber video privat ke GAS (server-ke-server). GAS mengembalikan
 * downloadUrl + accessToken OAuth Apps Script + fileSize + mimeType. */
async function resolveYouTubeSource(gasUrl, apiSecret, fileId) {
  const fail = (detail) => ({ ok: false, reason: "gagal_mengambil_video_dari_drive", detail: truncate(detail, 300), retryable: true });
  let out;
  try {
    out = await fetchJsonWithTimeout(gasUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: apiSecret, action: "get_youtube_source", fileId })
    }, GAS_TIMEOUT_MS);
  } catch (e) {
    return fail(e.name === "AbortError" ? "timeout " + (GAS_TIMEOUT_MS / 1000) + " detik" : e.message);
  }
  const { res, data } = out;
  if (!res.ok || !data || data.success === false) {
    return fail((data && data.error) ? String(data.error) : ("HTTP " + res.status));
  }
  const fileSize = Number(data.fileSize || 0);
  if (!fileSize || !isFinite(fileSize) || fileSize <= 0 || !data.downloadUrl || !data.accessToken) {
    return fail("GAS tidak mengembalikan sumber video yang valid (fileSize/downloadUrl/accessToken).");
  }
  return {
    ok: true,
    downloadUrl: data.downloadUrl,
    accessToken: data.accessToken,
    mimeType: data.mimeType || "video/mp4",
    fileName: data.fileName || "",
    fileSize
  };
}

/* Buka sesi resumable upload YouTube. SENGAAJA tanpa categoryId. */
async function initiateYouTubeUpload(accessToken, meta, mimeType, fileSize) {
  let res;
  let text = "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      res = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + accessToken,
          "Content-Type": "application/json",
          "X-Upload-Content-Type": mimeType,
          "X-Upload-Content-Length": String(fileSize)
        },
        body: JSON.stringify({
          snippet: { title: meta.title, description: meta.description, tags: meta.tags },
          status: { privacyStatus: meta.privacyStatus, selfDeclaredMadeForKids: meta.madeForKids }
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return { ok: false, reason: "gagal_memulai_upload_youtube", detail: truncate(e.name === "AbortError" ? "timeout " + (UPLOAD_TIMEOUT_MS / 1000) + " detik" : e.message, 300), retryable: true };
  }
  try {
    text = await res.text();
  } catch (e) {
    return { ok: false, reason: "gagal_memulai_upload_youtube", detail: truncate(e.message, 300), retryable: true };
  }
  if (res.status === 200) {
    const sessionUri = res.headers.get("location");
    if (!sessionUri) {
      return { ok: false, reason: "gagal_memulai_upload_youtube", detail: "Google tidak mengembalikan session URI.", retryable: true };
    }
    return { ok: true, sessionUri };
  }
  if ((res.status === 400 || res.status === 403) && text.includes("quotaExceeded")) {
    return { ok: false, reason: "kuota_youtube_habis", detail: truncate(text, 300), retryable: false };
  }
  if (res.status === 401) {
    return { ok: false, reason: "token_youtube_ditolak", detail: truncate(text, 300), retryable: true };
  }
  if (isRetryable("gagal_memulai_upload_youtube", res.status)) {
    return { ok: false, reason: "gagal_memulai_upload_youtube", detail: truncate("HTTP " + res.status + " " + text, 300), retryable: true };
  }
  return { ok: false, reason: "youtube_menolak_metadata", detail: truncate("HTTP " + res.status + " " + text, 300), retryable: false };
}

/* PUT satu chunk ke session URI. Menangani 308 Resume Incomplete:
 * - Ada header Range "bytes=0-N" -> lanjut dari N+1; bila N+1 masih di
 *   dalam chunk yang sama, kirim ulang hanya ekor yang belum diterima
 *   (maks 3x kirim ulang per chunk).
 * - Tanpa header Range -> chunk dianggap diterima penuh (sesuai spek).
 * 200/201 = selesai, parse id video dari JSON. */
async function uploadChunk(sessionUri, chunk, start, total) {
  let curStart = start;
  let curChunk = chunk;
  for (let attempt = 0; attempt < 4; attempt++) {
    const end = curStart + curChunk.length - 1;
    let res;
    let text = "";
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
      try {
        res = await fetch(sessionUri, {
          method: "PUT",
          headers: {
            "Content-Range": `bytes ${curStart}-${end}/${total}`,
            "Content-Length": String(curChunk.length)
          },
          body: curChunk,
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      return { fail: { reason: "gagal_upload_video_youtube", detail: truncate(e.name === "AbortError" ? "timeout " + (UPLOAD_TIMEOUT_MS / 1000) + " detik per chunk" : e.message, 300), retryable: true } };
    }
    try {
      text = await res.text();
    } catch (e) {
      return { fail: { reason: "gagal_upload_video_youtube", detail: truncate(e.message, 300), retryable: true } };
    }
    if (res.status === 200 || res.status === 201) {
      let videoId = "";
      try { videoId = JSON.parse(text).id || ""; } catch (e) { videoId = ""; }
      if (!videoId) {
        return { fail: { reason: "gagal_upload_video_youtube", detail: "YouTube tidak mengembalikan id video.", retryable: true } };
      }
      return { done: true, videoId };
    }
    if (res.status === 308) {
      const rangeHeader = res.headers.get("range");
      const m = rangeHeader ? String(rangeHeader).match(/bytes=0-(\d+)/) : null;
      const next = m ? Number(m[1]) + 1 : end + 1;
      if (next >= total) {
        return { fail: { reason: "gagal_upload_video_youtube", detail: "Seluruh byte diterima server tapi YouTube tidak mengonfirmasi video.", retryable: true } };
      }
      if (next === end + 1) return { nextOffset: next };
      if (next <= curStart) {
        return { fail: { reason: "gagal_upload_video_youtube", detail: "Server tidak menerima chunk (Range tidak maju).", retryable: true } };
      }
      /* Parsial: kirim ulang hanya ekor chunk yang belum diterima. */
      curChunk = curChunk.subarray(next - curStart);
      curStart = next;
      continue;
    }
    if (res.status === 401) {
      return { fail: { reason: "token_youtube_ditolak", detail: truncate(text, 300), retryable: true } };
    }
    if ((res.status === 400 || res.status === 403) && text.includes("quotaExceeded")) {
      return { fail: { reason: "kuota_youtube_habis", detail: truncate(text, 300), retryable: false } };
    }
    if (isRetryable("gagal_upload_video_youtube", res.status)) {
      return { fail: { reason: "gagal_upload_video_youtube", detail: truncate("HTTP " + res.status + " " + text, 300), retryable: true } };
    }
    return { fail: { reason: "youtube_menolak_upload", detail: truncate("HTTP " + res.status + " " + text, 300), retryable: false } };
  }
  return { fail: { reason: "gagal_upload_video_youtube", detail: "Chunk ditolak berulang oleh server.", retryable: true } };
}

/* Baca satu read() dari stream dengan timeout sendiri — tanpa ini,
 * stream Drive yang macet bisa menggantung cron sampai maxDuration. */
function readWithTimeout(reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout membaca stream Drive (" + timeoutMs + " ms)")), timeoutMs);
    reader.read().then(
      (r) => { clearTimeout(timer); resolve(r); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/* Ambil potongan n byte pertama dari daftar buffer, sisanya tetap di daftar. */
function takeBytes(buffers, n) {
  const out = Buffer.alloc(n);
  let filled = 0;
  while (filled < n && buffers.length > 0) {
    const b = buffers[0];
    const need = n - filled;
    if (b.length <= need) {
      b.copy(out, filled);
      filled += b.length;
      buffers.shift();
    } else {
      b.copy(out, filled, 0, need);
      buffers[0] = b.subarray(need);
      filled = n;
    }
  }
  return out;
}

/* Streaming upload: GET downloadUrl (Bearer token Drive dari GAS) lalu
 * PUT per chunk 8 MB ke session URI. File TIDAK PERNAH dibuffer utuh:
 * paling banyak satu chunk (+ satu read) yang ditahan di memori.
 * Budget dicek sebelum tiap chunk — bila habis, sesi ditinggalkan;
 * sesi yang ditinggalkan tidak membuat video (lihat komentar header),
 * jadi cron berikutnya mengulang upload dari nol dengan aman. */
async function streamUploadToYouTube(source, sessionUri, budgetMs) {
  const startedAt = Date.now();
  const fail = (reason, detail, retryable) => ({ ok: false, reason, detail: truncate(detail, 300), retryable });

  let downloadRes;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    try {
      downloadRes = await fetch(source.downloadUrl, {
        headers: { Authorization: "Bearer " + source.accessToken },
        signal: controller.signal,
        redirect: "follow"
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    return fail("gagal_mengambil_video_dari_drive", e.name === "AbortError" ? "timeout " + (UPLOAD_TIMEOUT_MS / 1000) + " detik saat mengunduh dari Drive" : e.message, true);
  }
  if (!downloadRes.ok || !downloadRes.body) {
    return fail("gagal_mengambil_video_dari_drive", "Drive mengembalikan HTTP " + downloadRes.status, true);
  }

  const total = source.fileSize;
  const reader = downloadRes.body.getReader();
  const pending = [];
  let pendingLen = 0;
  let streamDone = false;
  let offset = 0;
  try {
    for (;;) {
      /* Budget per posting — dicek sebelum tiap chunk. */
      if (Date.now() - startedAt > budgetMs) {
        return fail("batas_waktu_publish", "Budget " + budgetMs + " ms terlampaui; upload dimulai ulang dari nol pada cron berikutnya.", true);
      }
      /* Isi pending sampai 1 chunk penuh atau stream habis. */
      while (pendingLen < CHUNK_SIZE && !streamDone) {
        let r;
        try {
          r = await readWithTimeout(reader, UPLOAD_TIMEOUT_MS);
        } catch (e) {
          return fail("gagal_mengambil_video_dari_drive", e.message, true);
        }
        if (r.done) {
          streamDone = true;
          break;
        }
        if (r.value && r.value.length > 0) {
          pending.push(Buffer.from(r.value));
          pendingLen += r.value.length;
        }
      }
      if (pendingLen === 0) {
        return fail("gagal_upload_video_youtube", "Stream Drive habis sebelum upload selesai.", true);
      }
      const take = Math.min(CHUNK_SIZE, pendingLen);
      const chunk = takeBytes(pending, take);
      pendingLen -= take;
      const result = await uploadChunk(sessionUri, chunk, offset, total);
      if (result.fail) return fail(result.fail.reason, result.fail.detail, result.fail.retryable);
      if (result.done) return { ok: true, platformPostId: result.videoId };
      offset = result.nextOffset;
      if (offset >= total) {
        return fail("gagal_upload_video_youtube", "Seluruh byte terkirim tapi YouTube tidak mengonfirmasi video.", true);
      }
    }
  } finally {
    try { await reader.cancel(); } catch (e) { /* stream sudah selesai / batal */ }
  }
}

/**
 * Publikasi nyata YouTube untuk satu posting.
 * Kembalikan { ok: true, platformPostId } HANYA bila API YouTube
 * benar-benar mengonfirmasi publikasi (mengembalikan id video).
 */
async function publishYouTube(post, ctx) {
  /* 1. Idempotensi: sudah punya id postingan platform -> lewati. */
  if (post.platform_post_id) {
    return { ok: false, reason: "already_published", detail: "Konten ini sudah punya platform_post_id.", retryable: false };
  }
  /* 2. Batas attempt: maks 1 retry = 2 attempt total. */
  const attempts = Number(post.publish_attempts || 0);
  if (attempts >= 2) {
    return { ok: false, reason: "max_attempts_reached", detail: "publish_attempts sudah " + attempts + " (maks 2).", retryable: false };
  }
  /* 3. Id file Drive dari video_url. */
  const fileId = parseDriveFileId(post.video_url);
  if (!fileId) {
    return { ok: false, reason: "video_tidak_ditemukan", detail: "video_url tidak berisi id file Drive yang bisa dibaca.", retryable: false };
  }
  /* 4. Metadata (dibangun sebelum koneksi dicari supaya gagal cepat
   * bila ada yang janggal — praktisnya selalu berhasil). */
  const meta = buildYouTubeMetadata(post);
  /* Token OAuth diambil sekali per cron run; bila pengambilannya gagal,
   * semua posting YouTube gagal retryable. */
  if (ctx.tokensFailed || !ctx.tokensByKey) {
    return { ok: false, reason: "token_fetch_failed", detail: "Daftar koneksi OAuth tidak bisa diambil dari GAS.", retryable: true };
  }
  /* 5. Koneksi YouTube untuk posting ini (8 Des 2026, multi-channel).
   * - Bila postingan menyimpan youtube_conn_id, pakai koneksi itu PERSIS.
   *   Conn_id yang tidak ditemukan di daftar koneksi GAGAL PERMANEN
   *   (bukan fallback diam-diam ke channel lain) — pengguna harus
   *   memilih ulang channel di composer.
   * - Bila tidak ada youtube_conn_id (postingan lama / brand 1 channel),
   *   fallback ke kunci brand|youtube seperti sebelumnya. */
  const requestedConnId = String(post.youtube_conn_id || "").trim();
  let conn = null;
  if (requestedConnId) {
    conn = (ctx.tokensByConnId && ctx.tokensByConnId.get(requestedConnId)) || null;
    if (!conn) {
      return { ok: false, reason: "youtube_conn_id_tidak_dikenal", detail: "Koneksi YouTube yang dipilih untuk postingan ini (conn_id " + requestedConnId + ") tidak ditemukan. Pilih ulang channel di composer lalu simpan lagi.", retryable: false };
    }
  } else {
    const key = String(post.brand_name || "").trim().toLowerCase() + "|youtube";
    conn = ctx.tokensByKey.get(key);
    if (!conn) {
      return { ok: false, reason: "koneksi_youtube_tidak_ditemukan", detail: "Tidak ada koneksi YouTube untuk brand " + String(post.brand_name || "") + ".", retryable: true };
    }
  }
  let accessToken;
  try {
    const refreshFn = (ctx && ctx.refreshTokenFn) || ensureFreshToken;
    accessToken = await refreshFn(conn, ctx.gasUrl, ctx.apiSecret);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/invalid_grant/i.test(msg)) {
      return { ok: false, reason: "token_dicabut", detail: truncate(msg, 300), retryable: false };
    }
    return { ok: false, reason: "token_refresh_gagal", detail: truncate(msg, 300), retryable: true };
  }
  if (!accessToken) {
    return { ok: false, reason: "token_refresh_gagal", detail: "ensureFreshToken tidak mengembalikan access token.", retryable: true };
  }
  /* 6. Sumber video privat via GAS. */
  const source = await resolveYouTubeSource(ctx.gasUrl, ctx.apiSecret, fileId);
  if (!source.ok) {
    return { ok: false, reason: source.reason, detail: source.detail, retryable: source.retryable };
  }
  /* 6b. Video besar: JANGAN coba diunggah dispatcher (fungsi Vercel
   * max 60 dtk). Tandai large_upload (best effort) lalu antrekan ke
   * worker GitHub Actions. Refresh token di langkah 5 SENGAJA sudah
   * jalan sebelum pemeriksaan ini — cron tiap jam itulah yang menjaga
   * token tetap segar untuk get_youtube_access_token worker. */
  if (source.fileSize > LARGE_VIDEO_BYTES) {
    await markLargeUpload(ctx.gasUrl, ctx.apiSecret, post.content_id);
    const mb = (source.fileSize / (1024 * 1024)).toFixed(1);
    return { ok: false, reason: "large_video_queued", detail: `Video ${mb} MB (> 100 MB) diantrekan ke worker GitHub Actions.`, retryable: false };
  }
  /* 7. Buka sesi resumable upload. */
  const init = await initiateYouTubeUpload(accessToken, meta, source.mimeType, source.fileSize);
  if (!init.ok) {
    return { ok: false, reason: init.reason, detail: init.detail, retryable: init.retryable };
  }
  /* 8. Streaming upload per chunk 8 MB. */
  const budgetMs = Number(process.env.YT_PUBLISH_BUDGET_MS || DEFAULT_PUBLISH_BUDGET_MS);
  const up = await streamUploadToYouTube(source, init.sessionUri, budgetMs);
  if (!up.ok) {
    return { ok: false, reason: up.reason, detail: up.detail, retryable: up.retryable };
  }
  /* 9. Sukses. */
  return { ok: true, platformPostId: up.platformPostId };
}

/**
 * Dispatcher publikasi nyata.
 * Kembalikan { ok: true, platformPostId } HANYA bila API platform
 * benar-benar mengonfirmasi publikasi (mis. mengembalikan ID postingan).
 */
async function publishPost(post, ctx) {
  const platform = String(post.platform || "").toLowerCase();
  if (platform === "youtube") return publishYouTube(post, ctx);
  return {
    ok: false,
    reason: "publish_belum_diimplementasikan",
    detail: `Publikasi otomatis untuk ${post.platform || "platform tidak dikenal"} belum diimplementasikan di cron-publish.js.`
  };
}

/**
 * Terbitkan SATU postingan YouTube end-to-end untuk router endpoint
 * manual (bukan cron). Meniru persis langkah handler cron-publish.js
 * per posting: ambil koneksi OAuth (2 percobaan, jeda 2 detik) ->
 * publishYouTube() -> tandai hasil via mark_publish_result, kecuali
 * yang dilewati tanpa percobaan (already_published / large_video_queued
 * - video besar sudah ditandai mark_large_upload di dalam publishYouTube).
 *
 * @param {object} post - baris CONTENTS lengkap: content_id, brand_name,
 *   platform ("youtube"), caption, content_title, video_url,
 *   youtube_privacy, made_for_kids, platform_post_id, publish_attempts.
 *   youtube_conn_id (opsional, 8 Des 2026, multi-channel): conn_id
 *   channel YouTube tujuan — bila diisi, dispatcher memakai koneksi itu
 *   persis; bila kosong, fallback ke koneksi pertama brand|youtube;
 *   bila conn_id tidak dikenal, gagal permanen (tidak fallback ke
 *   channel lain).
 * @param {object} context - { gasUrl, gasSecret, refreshTokenFn? }.
 *   gasUrl = process.env.GAS_WEB_APP_URL, gasSecret =
 *   process.env.GAS_API_SECRET. refreshTokenFn opsional: pengganti
 *   ensureFreshToken(conn, gasUrl, apiSecret) - bila tidak diisi,
 *   refresh lewat ./refreshToken.js seperti cron.
 * @returns {Promise<object>} hasil publishYouTube + { retryable, skipped }.
 *   ok:true + platformPostId HANYA bila YouTube mengonfirmasi video.
 */
export async function publishYouTubeNow(post, context) {
  const gasUrl = context && context.gasUrl;
  const apiSecret = (context && (context.gasSecret || context.apiSecret)) || "";
  if (!gasUrl || !apiSecret) {
    throw new Error("publishYouTubeNow: gasUrl dan gasSecret wajib diisi.");
  }
  /* 1b (cerminan handler cron): ambil koneksi OAuth SEKALI untuk run ini.
   * Bila gagal, posting YouTube gagal retryable "token_fetch_failed". */
  let tokens = null;
  let tokensFailed = false;
  for (let attempt = 0; attempt < 2 && !tokens; attempt++) {
    try {
      tokens = await fetchYouTubeTokens(gasUrl, apiSecret);
    } catch (e) {
      console.error(`publishYouTubeNow token fetch gagal (percobaan ${attempt + 1}/2):`, e.message);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (!tokens) tokensFailed = true;
  const ctx = { gasUrl, apiSecret, tokensByKey: tokens ? tokens.byKey : null, tokensByConnId: tokens ? tokens.byConnId : null, tokensFailed, refreshTokenFn: context.refreshTokenFn };

  const result = await publishPost(post, ctx);
  const isSkip = !result.ok && (result.reason === "already_published" || result.reason === "publish_belum_diimplementasikan" || result.reason === "large_video_queued");
  const retryable = result.ok ? false : (result.retryable === undefined ? isRetryable(result.reason) : !!result.retryable);

  /* Penandaan hasil (cerminan handler cron): skip TIDAK ditandai. */
  if (result.ok || !isSkip) {
    const status = result.ok ? "Published" : (retryable ? "Retry" : "Failed");
    const detail = result.detail ? String(result.detail) : "";
    const publishError = (result.reason + (detail ? ": " + detail : "")).slice(0, 500);
    await markPublishResult(gasUrl, apiSecret, {
      content_id: post.content_id,
      status,
      ...(result.ok ? { platform_post_id: result.platformPostId } : {}),
      ...(!result.ok ? { publish_error: publishError } : {}),
      ...(status === "Retry" ? { next_retry_at: new Date(Date.now() + 3600 * 1000).toISOString() } : {})
    });
  }
  return { ...result, retryable, skipped: isSkip };
}

export {
  CHUNK_SIZE,
  LARGE_VIDEO_BYTES,
  GAS_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  DEFAULT_PUBLISH_BUDGET_MS,
  truncate,
  isRetryable,
  parseDriveFileId,
  buildYouTubeMetadata,
  fetchJsonWithTimeout,
  fetchYouTubeTokens,
  markPublishResult,
  markLargeUpload,
  resolveYouTubeSource,
  initiateYouTubeUpload,
  publishYouTube,
  publishPost
};
