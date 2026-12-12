/**
 * Publish YouTube untuk Cloudflare Worker (Fase 2 migrasi).
 *
 * Port dari apps/api/lib/youtubePublish.js + api/youtube-direct-*.js,
 * disesuaikan ke Workers (tanpa Buffer/stream Node, hanya fetch +
 * Uint8Array) dan ke Supabase (token lewat publish/refresh.js,
 * penandaan hasil oleh pemanggil di actions/publish.js).
 *
 * BATAS SUMBER BYTE (penting, beda dari produksi Vercel+GAS):
 * - Di produksi lama byte video privat diambil dari Google Drive
 *   lewat GAS (get_youtube_source mengembalikan downloadUrl +
 *   accessToken Apps Script). Worker ini TIDAK punya kredensial
 *   Drive Ferry, jadi tautan Drive privat tidak bisa dibaca di sini.
 * - video_url publik (non-Drive): byte di-streaming dari URL sumber
 *   memakai fetch Range bila server sumber mendukung; bila tidak,
 *   body di-streaming berurutan dengan batas wajar. Video > 100 MB
 *   tidak diunggah di sini: ditandai large_upload untuk worker
 *   GitHub Actions (sama seperti dispatcher lama).
 * - video_url tautan Drive / id Drive mentah: langsung diantrekan
 *   sebagai large_upload (worker GitHub Actions yang punya jalur
 *   Drive), berapa pun ukurannya. Worker lama memang mengunggah
 *   baris large_upload eksplisit tanpa safety valve ukuran.
 *   Konsekuensi: video Drive kecil yang dulu terbit langsung dari
 *   dashboard sekarang masuk antrean worker. Jalur upload besar
 *   langsung dari browser (direct session di bawah) tetap tersedia.
 * - Status Published hanya bila YouTube mengembalikan id video.
 * - Thumbnail: best-effort dari thumbnail_url publik setelah video
 *   terbit (modul lama tidak punya thumbnail; ini tambahan, gagal
 *   thumbnail tidak menggagalkan publish). Pin komentar TIDAK
 *   diimplementasikan: YouTube Data API tidak menyediakan endpoint
 *   pin, dan modul lama pun tidak melakukannya.
 */
import { fetchWithTimeout } from "../lib/util.js";
import { ensureAccessToken, resolvePublishConnection } from "./refresh.js";

export const CHUNK_SIZE = 8 * 1024 * 1024;
export const LARGE_VIDEO_BYTES = 100 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 120000;
const DEFAULT_PUBLISH_BUDGET_MS = 10 * 60 * 1000;

export function truncate(str, max = 300) {
  const s = String(str == null ? "" : str);
  return s.length > max ? s.slice(0, max) : s;
}

/** Id file Drive dari URL/id mentah (sama seperti modul lama). */
export function parseDriveFileId(value) {
  const s = String(value || "").trim();
  if (!s) return "";
  let m = s.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
  if (m) return m[1];
  if (/drive\.google\.com|docs\.google\.com/.test(s)) {
    m = s.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (m) return m[1];
    return "";
  }
  if (/^[A-Za-z0-9_-]{10,}$/.test(s) && !s.includes(".")) return s;
  return "";
}

/** True bila URL http/https publik (bukan lokal/privat/Drive). */
export function isPublicUrl(value) {
  if (typeof value !== "string") return false;
  let u;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "0.0.0.0" || host === "::1") return false;
  if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.")) return false;
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
  return true;
}

export function isDriveUrl(value) {
  return /drive\.google\.com|docs\.google\.com/.test(String(value || ""));
}

/** Metadata YouTube dari baris contents (sama seperti modul lama). */
export function buildYouTubeMetadata(post) {
  const caption = String(post.caption || "");
  const rawTitle = String(post.content_title || post.title || "").trim();
  const firstLine = caption.split(/\r?\n/)[0].trim();
  const title = (rawTitle || firstLine || "Video ContentPlan").slice(0, 100);
  const hashtagStr = String(post.hashtag || post.hashtags || "").trim();
  let description = caption;
  if (hashtagStr && !caption.includes(hashtagStr)) {
    description = (description ? description + "\n\n" : "") + hashtagStr;
  }
  description = description.slice(0, 5000);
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
  const privacyRaw = String(
    post.youtube_privacy || post.privacyStatus || ""
  ).toLowerCase();
  const privacyStatus = ["private", "unlisted", "public"].includes(privacyRaw)
    ? privacyRaw
    : "private";
  const madeForKids = post.made_for_kids === true || post.made_for_kids === "true";
  return { title, description, tags, privacyStatus, madeForKids };
}

const PERMANENT_REASONS = new Set([
  "already_published",
  "max_attempts_reached",
  "video_tidak_ditemukan",
  "video_kosong",
  "token_dicabut",
  "kuota_youtube_habis",
  "youtube_menolak_metadata",
  "youtube_menolak_upload",
  "youtube_conn_id_tidak_dikenal",
  "conn_id_tidak_dikenal",
  "koneksi_tidak_ada",
  "koneksi_ambigu",
  "token_tidak_ada",
  "publish_belum_diimplementasikan",
  "platform_tidak_dikenal",
  "sumber_video_drive_tidak_tersedia",
  "media_butuh_url_publik",
]);

export function isRetryableReason(reason, httpStatus) {
  if (
    typeof httpStatus === "number" &&
    (httpStatus >= 500 || httpStatus === 429 || httpStatus === 408)
  ) {
    return true;
  }
  return !PERMANENT_REASONS.has(reason);
}

/* ------------------------------------------------------------------ */
/* Sumber byte dari URL publik                                         */
/* ------------------------------------------------------------------ */

/**
 * Buka sumber byte dari URL publik. Probe memakai Range bytes=0-0:
 * - 206 + Content-Range: ukuran diketahui, chunk diambil per Range.
 * - 200: server mengabaikan Range, body respons ini di-streaming
 *   berurutan; ukuran dari Content-Length bila ada (bisa null).
 * Mengembalikan { url, size, mimeType, rangeSupported, chunks(n),
 * readAllCapped(cap) }. chunks() hanya boleh dipanggil sekali.
 */
export async function openByteSource(url, { headers = {}, timeoutMs = 30000 } = {}) {
  const res = await fetchWithTimeout(
    url,
    { headers: { ...headers, Range: "bytes=0-0" }, redirect: "follow" },
    timeoutMs
  );
  const mimeType = (res.headers.get("content-type") || "video/mp4").split(";")[0];
  if (res.status === 206) {
    const cr = res.headers.get("content-range") || "";
    const m = cr.match(/\/(\d+)\s*$/);
    const size = m ? Number(m[1]) : null;
    try {
      if (res.body) await res.body.cancel();
    } catch { /* abaikan */ }
    return {
      url,
      size,
      mimeType,
      rangeSupported: true,
      async *chunks(chunkSize) {
        let offset = 0;
        while (size === null || offset < size) {
          const end = size === null ? offset + chunkSize - 1 : Math.min(offset + chunkSize, size) - 1;
          const r = await fetchWithTimeout(
            url,
            { headers: { ...headers, Range: `bytes=${offset}-${end}` }, redirect: "follow" },
            UPLOAD_TIMEOUT_MS
          );
          if (r.status !== 206 && r.status !== 200) {
            throw new Error(`sumber byte mengembalikan HTTP ${r.status} pada offset ${offset}`);
          }
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.length === 0) return;
          yield { chunk: buf, offset };
          offset += buf.length;
          if (r.status === 200) return; // server mengirim seluruh file
        }
      },
      async readAllCapped(cap) {
        return readChunksCapped(this.chunks(CHUNK_SIZE), cap);
      },
    };
  }
  if (!res.ok || !res.body) {
    throw new Error(`sumber byte mengembalikan HTTP ${res.status}`);
  }
  const len = Number(res.headers.get("content-length") || 0);
  const size = len > 0 ? len : null;
  let consumed = false;
  return {
    url,
    size,
    mimeType,
    rangeSupported: false,
    async *chunks(chunkSize) {
      if (consumed) throw new Error("sumber byte sudah dikonsumsi");
      consumed = true;
      const reader = res.body.getReader();
      const pending = [];
      let pendingLen = 0;
      let offset = 0;
      let done = false;
      try {
        for (;;) {
          while (pendingLen < chunkSize && !done) {
            const r = await readWithTimeout(reader, UPLOAD_TIMEOUT_MS);
            if (r.done) {
              done = true;
              break;
            }
            if (r.value && r.value.length) {
              pending.push(r.value);
              pendingLen += r.value.length;
            }
          }
          if (pendingLen === 0) return;
          const take = Math.min(chunkSize, pendingLen);
          const chunk = takeBytes(pending, take);
          pendingLen -= take;
          yield { chunk, offset };
          offset += take;
        }
      } finally {
        try {
          await reader.cancel();
        } catch { /* selesai */ }
      }
    },
    async readAllCapped(cap) {
      return readChunksCapped(this.chunks(CHUNK_SIZE), cap);
    },
  };
}

function readWithTimeout(reader, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout membaca stream sumber (${timeoutMs} ms)`)),
      timeoutMs
    );
    reader.read().then(
      (r) => {
        clearTimeout(timer);
        resolve(r);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function takeBytes(pending, take) {
  const out = new Uint8Array(take);
  let filled = 0;
  while (filled < take && pending.length) {
    const first = pending[0];
    const need = take - filled;
    if (first.length <= need) {
      out.set(first, filled);
      filled += first.length;
      pending.shift();
    } else {
      out.set(first.subarray(0, need), filled);
      pending[0] = first.subarray(need);
      filled += need;
    }
  }
  return out.subarray(0, filled);
}

/** Baca seluruh chunk sampai cap; melebihi cap = Error berkode jelas. */
export async function readChunksCapped(chunkIterable, cap) {
  const parts = [];
  let total = 0;
  for await (const { chunk } of chunkIterable) {
    total += chunk.length;
    if (total > cap) {
      const err = new Error(
        `sumber_terlalu_besar: file melebihi batas ${Math.round(cap / 1024 / 1024)} MB untuk jalur ini`
      );
      err.code = "sumber_terlalu_besar";
      throw err;
    }
    parts.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** Sumber byte dari Uint8Array yang sudah di memori. */
export function bytesSource(bytes, mimeType = "video/mp4") {
  return {
    url: null,
    size: bytes.length,
    mimeType,
    rangeSupported: true,
    async *chunks(chunkSize) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        yield { chunk: bytes.subarray(offset, offset + chunkSize), offset };
      }
    },
    async readAllCapped() {
      return bytes;
    },
  };
}

/** Base64 dari Uint8Array tanpa Buffer (chunked btoa). */
export function bytesToBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

/* ------------------------------------------------------------------ */
/* Upload resumable YouTube                                            */
/* ------------------------------------------------------------------ */

/** Buka sesi resumable upload. Sengaja tanpa categoryId (modul lama). */
export async function initiateYouTubeUpload(accessToken, meta, mimeType, fileSize) {
  let res;
  try {
    res = await fetchWithTimeout(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + accessToken,
          "Content-Type": "application/json",
          "X-Upload-Content-Type": mimeType || "video/mp4",
          "X-Upload-Content-Length": String(fileSize),
        },
        body: JSON.stringify({
          snippet: { title: meta.title, description: meta.description, tags: meta.tags || [] },
          status: {
            privacyStatus: meta.privacyStatus,
            selfDeclaredMadeForKids: !!meta.madeForKids,
          },
        }),
      },
      30000
    );
  } catch (e) {
    return { ok: false, reason: "gagal_memulai_upload_youtube", detail: truncate(e.message), retryable: true };
  }
  const text = await res.text().catch(() => "");
  if (res.status === 200) {
    const sessionUri = res.headers.get("location");
    if (!sessionUri) {
      return { ok: false, reason: "gagal_memulai_upload_youtube", detail: "Google tidak mengembalikan session URI.", retryable: true };
    }
    return { ok: true, sessionUri };
  }
  if ((res.status === 400 || res.status === 403) && text.includes("quotaExceeded")) {
    return { ok: false, reason: "kuota_youtube_habis", detail: truncate(text), retryable: false };
  }
  if (res.status === 401) {
    return { ok: false, reason: "token_youtube_ditolak", detail: truncate(text), retryable: true };
  }
  if (isRetryableReason("gagal_memulai_upload_youtube", res.status)) {
    return { ok: false, reason: "gagal_memulai_upload_youtube", detail: truncate(`HTTP ${res.status} ${text}`), retryable: true };
  }
  return { ok: false, reason: "youtube_menolak_metadata", detail: truncate(`HTTP ${res.status} ${text}`), retryable: false };
}

/** PUT satu chunk; menangani 308 + Range parsial seperti modul lama. */
async function uploadChunk(sessionUri, chunk, start, total) {
  let curStart = start;
  let curChunk = chunk;
  for (let attempt = 0; attempt < 4; attempt++) {
    const end = curStart + curChunk.length - 1;
    let res;
    try {
      res = await fetchWithTimeout(
        sessionUri,
        {
          method: "PUT",
          headers: {
            "Content-Range": `bytes ${curStart}-${end}/${total}`,
            "Content-Length": String(curChunk.length),
          },
          body: curChunk,
        },
        UPLOAD_TIMEOUT_MS
      );
    } catch (e) {
      return { fail: { reason: "gagal_upload_video_youtube", detail: truncate(e.message), retryable: true } };
    }
    const text = await res.text().catch(() => "");
    if (res.status === 200 || res.status === 201) {
      let videoId = "";
      try {
        videoId = JSON.parse(text).id || "";
      } catch { videoId = ""; }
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
      curChunk = curChunk.subarray(next - curStart);
      curStart = next;
      continue;
    }
    if (res.status === 401) {
      return { fail: { reason: "token_youtube_ditolak", detail: truncate(text), retryable: true } };
    }
    if ((res.status === 400 || res.status === 403) && text.includes("quotaExceeded")) {
      return { fail: { reason: "kuota_youtube_habis", detail: truncate(text), retryable: false } };
    }
    if (isRetryableReason("gagal_upload_video_youtube", res.status)) {
      return { fail: { reason: "gagal_upload_video_youtube", detail: truncate(`HTTP ${res.status} ${text}`), retryable: true } };
    }
    return { fail: { reason: "youtube_menolak_upload", detail: truncate(`HTTP ${res.status} ${text}`), retryable: false } };
  }
  return { fail: { reason: "gagal_upload_video_youtube", detail: "Chunk ditolak berulang oleh server.", retryable: true } };
}

async function streamUpload(source, sessionUri, total, budgetMs) {
  const startedAt = Date.now();
  let offset = 0;
  for await (const { chunk } of source.chunks(CHUNK_SIZE)) {
    if (Date.now() - startedAt > budgetMs) {
      return { ok: false, reason: "batas_waktu_publish", detail: `Budget ${budgetMs} ms terlampaui; sesi ditinggalkan dan upload diulang dari nol pada percobaan berikutnya.`, retryable: true };
    }
    const result = await uploadChunk(sessionUri, chunk, offset, total);
    if (result.fail) return { ok: false, ...result.fail };
    if (result.done) return { ok: true, platformPostId: result.videoId };
    offset = result.nextOffset;
    if (offset >= total) {
      return { ok: false, reason: "gagal_upload_video_youtube", detail: "Seluruh byte terkirim tapi YouTube tidak mengonfirmasi video.", retryable: true };
    }
  }
  return { ok: false, reason: "gagal_upload_video_youtube", detail: "Stream sumber habis sebelum upload selesai.", retryable: true };
}

/** Thumbnail best-effort; kegagalan tidak menggagalkan publish. */
export async function setThumbnailBestEffort(accessToken, videoId, thumbnailUrl) {
  if (!thumbnailUrl || !isPublicUrl(thumbnailUrl) || isDriveUrl(thumbnailUrl)) {
    return { ok: false, skipped: true };
  }
  try {
    const source = await openByteSource(thumbnailUrl);
    const bytes = await source.readAllCapped(2 * 1024 * 1024);
    const res = await fetchWithTimeout(
      `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + accessToken,
          "Content-Type": source.mimeType || "image/jpeg",
          "Content-Length": String(bytes.length),
        },
        body: bytes,
      },
      30000
    );
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, detail: truncate(e.message, 200) };
  }
}

/**
 * Publish satu postingan YouTube. conn + accessToken sudah di-resolve
 * pemanggil (actions/publish.js) supaya refresh token tetap jalan
 * sebelum keputusan antrean besar, seperti dispatcher lama.
 * Hasil: { ok, platformPostId?, reason?, detail?, retryable, queued? }
 */
export async function publishYouTube(ctx, post, { conn, accessToken }) {
  if (post.platform_post_id) {
    return { ok: false, reason: "already_published", detail: "Konten ini sudah punya platform_post_id.", retryable: false, skipped: true, platformPostId: post.platform_post_id };
  }
  const attempts = Number(post.publish_attempts || 0);
  if (attempts >= 5) {
    return { ok: false, reason: "max_attempts_reached", detail: `publish_attempts sudah ${attempts} (maks 5).`, retryable: false };
  }
  const videoUrl = String(post.video_url || post.media_url || "").trim();
  if (!videoUrl) {
    return { ok: false, reason: "video_tidak_ditemukan", detail: "video_url kosong.", retryable: false };
  }
  // Tautan Drive: byte tidak bisa diambil Worker (tanpa kredensial
  // Drive) -> antrean worker GitHub Actions, seperti video >100 MB.
  if (isDriveUrl(videoUrl) || parseDriveFileId(videoUrl)) {
    return {
      ok: false,
      queued: true,
      reason: "large_video_queued",
      detail: "Sumber video di Google Drive privat; Worker tidak punya kredensial Drive, jadi diantrekan ke worker GitHub Actions (large_upload).",
      retryable: false,
    };
  }
  if (!isPublicUrl(videoUrl)) {
    return { ok: false, reason: "video_tidak_ditemukan", detail: "video_url bukan URL publik dan bukan tautan Drive yang bisa dibaca.", retryable: false };
  }

  let source;
  try {
    source = await openByteSource(videoUrl);
  } catch (e) {
    return { ok: false, reason: "gagal_mengambil_video", detail: truncate(e.message), retryable: true };
  }
  let total = source.size;
  if (total !== null && total > LARGE_VIDEO_BYTES) {
    return {
      ok: false,
      queued: true,
      reason: "large_video_queued",
      detail: `Video ${(total / 1024 / 1024).toFixed(1)} MB (> 100 MB) diantrekan ke worker GitHub Actions.`,
      retryable: false,
      fileSize: total,
    };
  }
  if (total === null) {
    // Ukuran tidak diketahui dan Range tidak didukung: buffer dengan
    // batas 100 MB; melebihi itu masuk antrean besar.
    try {
      const bytes = await source.readAllCapped(LARGE_VIDEO_BYTES);
      total = bytes.length;
      source = bytesSource(bytes, source.mimeType);
    } catch (e) {
      if (e.code === "sumber_terlalu_besar") {
        return { ok: false, queued: true, reason: "large_video_queued", detail: "Video melebihi 100 MB (ukuran awal tidak diketahui), diantrekan ke worker GitHub Actions.", retryable: false };
      }
      return { ok: false, reason: "gagal_mengambil_video", detail: truncate(e.message), retryable: true };
    }
  }
  if (!total) {
    return { ok: false, reason: "video_tidak_ditemukan", detail: "File video sumber kosong.", retryable: false };
  }

  const meta = buildYouTubeMetadata(post);
  const init = await initiateYouTubeUpload(accessToken, meta, source.mimeType, total);
  if (!init.ok) return { ok: false, reason: init.reason, detail: init.detail, retryable: init.retryable };

  const budgetMs = Number((ctx.env && ctx.env.YT_PUBLISH_BUDGET_MS) || DEFAULT_PUBLISH_BUDGET_MS);
  const up = await streamUpload(source, init.sessionUri, total, budgetMs);
  if (!up.ok) return up;

  const thumbnail = await setThumbnailBestEffort(
    accessToken,
    up.platformPostId,
    String(post.thumbnail_url || "").trim()
  );
  return {
    ok: true,
    platformPostId: up.platformPostId,
    publishedUrl: `https://www.youtube.com/watch?v=${up.platformPostId}`,
    thumbnail,
    conn_id: conn && conn.conn_id,
  };
}

/* ------------------------------------------------------------------ */
/* Direct upload dashboard (sesi + complete)                           */
/* ------------------------------------------------------------------ */

export function isValidYouTubeVideoId(value) {
  return /^[A-Za-z0-9_-]{11}$/.test(String(value || "").trim());
}

/**
 * Buka sesi resumable untuk upload langsung dari browser.
 * body sama seperti api/youtube-direct-session.js lama. Access token
 * tidak pernah dikembalikan; hanya session_url + nama channel.
 * getContent disuntik pemanggil untuk cek already_published dari DB.
 */
export async function createDirectSession(ctx, body, getContent) {
  const brandName = String(body.brand_name || "").trim();
  const contentId = String(body.content_id || "").trim();
  const fileSize = Number(body.file_size || 0);
  if (!brandName) return { success: false, status: "Failed", error: "brand_kosong" };
  if (!contentId) return { success: false, status: "Failed", error: "content_id_wajib_untuk_youtube" };
  if (!fileSize || !Number.isFinite(fileSize) || fileSize <= 0) {
    return { success: false, status: "Failed", error: "file_size_tidak_valid", publish_error: "Ukuran file video tidak valid (file_size harus > 0)." };
  }
  const row = getContent ? await getContent(contentId) : null;
  if (String(body.platform_post_id || "").trim() || (row && row.platform_post_id)) {
    return { success: false, status: "Failed", error: "already_published", publish_error: "Konten ini sudah terbit (sudah punya platform_post_id)." };
  }
  const requestedConnId = String(
    body.youtube_conn_id || body.conn_id || (row && row.youtube_conn_id) || ""
  ).trim();
  let conn;
  try {
    conn = await resolvePublishConnection(ctx.db, {
      connId: requestedConnId || undefined,
      brand: brandName,
      platform: "YouTube",
    });
  } catch (e) {
    const msg = String(e.message || e);
    if (msg.startsWith("conn_id_tidak_dikenal")) {
      return { success: false, status: "Failed", error: "youtube_conn_id_tidak_dikenal", publish_error: `Channel YouTube yang dipilih (conn_id ${requestedConnId}) tidak ditemukan untuk brand ${brandName}. Pilih ulang channel di composer lalu simpan lagi.` };
    }
    return { success: false, status: "Failed", error: "koneksi_youtube_tidak_ditemukan", publish_error: msg, retryable: true };
  }
  let accessToken;
  try {
    accessToken = await ensureAccessToken(ctx, conn);
  } catch (e) {
    const code = e.code || "token_refresh_gagal";
    return { success: false, status: "Failed", error: code, publish_error: truncate(e.message), retryable: code !== "token_dicabut" };
  }
  const caption = String(body.description || body.caption || "");
  const meta = buildYouTubeMetadata({
    content_title: body.title || body.content_title,
    caption,
    hashtag: body.hashtag || body.hashtags,
    youtube_privacy: body.privacyStatus || body.youtube_privacy,
    made_for_kids: body.made_for_kids,
  });
  const mimeType = String(body.mime_type || "").trim() || "video/mp4";
  const init = await initiateYouTubeUpload(accessToken, meta, mimeType, fileSize);
  if (!init.ok) {
    return { success: false, status: "Failed", error: init.reason, publish_error: init.reason + (init.detail ? ": " + init.detail : ""), retryable: !!init.retryable };
  }
  return {
    success: true,
    session_url: init.sessionUri,
    channel: conn.username || conn.platform_user_id || "",
    conn_id: conn.conn_id,
  };
}
