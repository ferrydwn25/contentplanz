/**
 * Action publish ContentPlanz untuk Cloudflare Worker (Fase 2).
 *
 * Nama action dan bentuk respons meniru GAS v17 / handler Vercel lama
 * supaya frontend dan worker video besar GitHub Actions berubah
 * minimal saat cutover. Action server-only dijaga router.js.
 *
 * Action: publish_content, mark_publish_result, get_youtube_source,
 * get_large_upload_queue, claim_large_upload, mark_large_upload,
 * mark_upload_progress, get_youtube_access_token,
 * mark_published_by_cron, due_posts, oauth_tokens.
 * Endpoint HTTP: publishNow (/api/publish), youtubeDirectSession,
 * youtubeDirectComplete.
 *
 * Penandaan hasil dan klaim antrean besar mengutamakan RPC
 * supabase/migrations/0002_rpc.sql (due_posts, claim_large_upload,
 * mark_publish_result) lewat db.rpc. Bila RPC gagal (mis. migrasi
 * belum diterapkan), dipakai fallback update PostgREST bersyarat
 * dengan semantik v17 yang sama, dan respons menandai
 * rpc_fallback:true supaya tidak diam-diam. due_posts TIDAK punya
 * fallback: gagal RPC = gagal jelas.
 *
 * Kolom skema 0001 yang dipakai: platform_post_id, publish_error,
 * publish_attempts, next_retry_at, published_date, large_upload,
 * upload_session_uri, uploaded_bytes, worker_claimed_at,
 * worker_last_seen, worker_run_id, youtube_conn_id. Kolom GAS lama
 * published_url/worker_progress/worker_error/last_attempt_at
 * ditambahkan aditif oleh migrasi 0002; external_post_id dan
 * error_message dipetakan ke platform_post_id dan publish_error.
 */
import {
  fail,
  jakartaParts,
  jsonResponse,
  normalizeTime,
  pick,
  publishBackoffMinutes,
} from "../lib/util.js";
import { eq } from "../lib/supabase.js";
import { getConnection, listConnections, readToken } from "../lib/tokens.js";
import {
  canonicalPlatform,
  ensureAccessToken,
  resolvePublishConnection,
} from "../publish/refresh.js";
import {
  LARGE_VIDEO_BYTES,
  bytesToBase64,
  createDirectSession,
  isDriveUrl,
  isPublicUrl,
  isRetryableReason,
  isValidYouTubeVideoId,
  openByteSource,
  parseDriveFileId,
  publishYouTube,
  truncate,
} from "../publish/youtube.js";
import { fetchDriveSource } from "../lib/gas-bridge.js";
import { publishThreads } from "../publish/threads.js";
import { publishInstagram } from "../publish/instagram.js";
import {
  normalizeTikTokOptions,
  publishTikTok,
  queryTikTokCreatorInfo,
  shapeTikTokCreatorInfo,
  validateTikTokOptions,
} from "../publish/tiktok.js";

export { publishBackoffMinutes };

const BASE64_MAX_BYTES = 32 * 1024 * 1024;
const STALE_CLAIM_MS = 60 * 60 * 1000;

function payloadOf(body) {
  return (body && (body.payload || body.data)) || body || {};
}

export async function getContent(db, contentId) {
  if (!contentId) return null;
  return db.selectOne("contents", `content_id=${eq(contentId)}`);
}

/* ------------------------------------------------------------------ */
/* mark_publish_result                                                 */
/* ------------------------------------------------------------------ */

/**
 * Normalisasi payload penanda dari semua pemanggil lama:
 * - worker/dispatcher baru: { content_id, success, platform_post_id,
 *   published_url, error, attempt?, run_id? }
 * - GAS v17: { content_id, success, youtube_video_id, youtube_url }
 * - Vercel lama: { content_id, status: Published|Retry|Failed,
 *   platform_post_id, publish_error, next_retry_at }
 */
export function normalizeMarkPayload(body) {
  const p = payloadOf(body);
  const contentId = String(pick(p, "content_id", "contentId") || "");
  const status = String(p.status || "");
  const success =
    p.success === true || p.success === "true" || status === "Published";
  return {
    content_id: contentId,
    success,
    status,
    platform_post_id: String(
      pick(p, "platform_post_id", "youtube_video_id", "youtubeVideoId", "external_post_id") || ""
    ),
    published_url: String(pick(p, "published_url", "youtube_url", "youtubeUrl") || ""),
    error: String(pick(p, "error", "publish_error", "error_message") || ""),
    attempt: Number(p.attempt || 0) || 0,
    run_id: String(pick(p, "run_id", "runId") || ""),
  };
}

function normalizeRpcMarkResult(rpcResult, mark) {
  const row = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
  if (row && typeof row === "object") {
    if (row.success === false) return row;
    return {
      success: true,
      content_id: row.content_id || mark.content_id,
      status: row.status || row.content_status || (mark.success ? "Published" : "Retry"),
      ...(row.publish_attempts !== undefined
        ? { publish_attempts: row.publish_attempts }
        : {}),
    };
  }
  return {
    success: true,
    content_id: mark.content_id,
    status: mark.success ? "Published" : "Retry",
  };
}

/**
 * Catat hasil publish. Sukses: Published + platform_post_id +
 * published_date. Gagal: publish_attempts naik, Retry dengan backoff
 * 5/15/30/60 menit, percobaan ke-5 Failed (semantik v17; status
 * Failed permanen dari pemanggil lama tetap melewati backoff ini,
 * sama seperti markPublishResult v17 yang mengabaikan permanensi).
 */
export async function markPublishResult(ctx, body) {
  const mark = normalizeMarkPayload(body);
  if (!mark.content_id) return fail("content_id wajib diisi.");
  try {
    const rpcResult = await ctx.db.rpc("mark_publish_result", {
      p_content_id: mark.content_id,
      p_success: mark.success,
      p_published_url: mark.published_url || null,
      p_platform_post_id: mark.platform_post_id || null,
      p_error: mark.success ? null : mark.error || "Publish gagal.",
    });
    const normalized = normalizeRpcMarkResult(rpcResult, mark);
    if (normalized.success && mark.run_id) {
      await ctx.db
        .update(
          "contents",
          `content_id=${eq(mark.content_id)}`,
          { worker_run_id: mark.run_id, worker_last_seen: new Date().toISOString() },
          { returning: false }
        )
        .catch(() => {});
    }
    return normalized;
  } catch (rpcErr) {
    // Fallback PostgREST bersemantik v17; ditandai rpc_fallback.
    const row = await getContent(ctx.db, mark.content_id);
    if (!row) return fail("Konten tidak ditemukan.");
    const now = new Date();
    const nowIso = now.toISOString();
    const updates = { updated_at: nowIso };
    if (mark.run_id) {
      updates.worker_run_id = mark.run_id;
      updates.worker_last_seen = nowIso;
    }
    let attempts = Number(row.publish_attempts || 0);
    if (mark.success) {
      updates.content_status = "Published";
      updates.published_date = nowIso;
      if (mark.platform_post_id) updates.platform_post_id = mark.platform_post_id;
      updates.publish_error = null;
      updates.next_retry_at = null;
      updates.uploaded_bytes = row.uploaded_bytes || 0;
    } else {
      attempts = Math.max(attempts + 1, mark.attempt || 0);
      updates.publish_attempts = attempts;
      updates.publish_error = (mark.error || "Publish gagal.").slice(0, 500);
      const backoff = publishBackoffMinutes(attempts);
      if (backoff === null) {
        updates.content_status = "Failed";
        updates.next_retry_at = null;
      } else {
        updates.content_status = "Retry";
        updates.next_retry_at = new Date(now.getTime() + backoff * 60000).toISOString();
      }
    }
    await ctx.db.update("contents", `content_id=${eq(mark.content_id)}`, updates, {
      returning: false,
    });
    return {
      success: true,
      content_id: mark.content_id,
      status: updates.content_status,
      publish_attempts: attempts,
      rpc_fallback: true,
      rpc_error: truncate(rpcErr && rpcErr.message, 200),
    };
  }
}

/* ------------------------------------------------------------------ */
/* Antrean upload besar                                                */
/* ------------------------------------------------------------------ */

/**
 * Instant UTC dari scheduled_date+scheduled_time Asia/Jakarta
 * (UTC+7 tetap, tanpa DST). null bila tanggal tidak valid/kosong.
 * Jam kosong = awal hari Jakarta. Diekspor untuk tes.
 */
export function scheduledInstantUtc(row) {
  const date = String((row && row.scheduled_date) || "").slice(0, 10);
  const m = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const time = normalizeTime(row.scheduled_time) || "00:00";
  const [hh, mm] = time.split(":").map(Number);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hh - 7, mm);
}

/**
 * Keputusan klaim murni (semantik claimLargeUpload v17 + gerbang
 * jadwal Fase 6): hanya dari Ready/Retry, atau Uploading yang
 * klaimnya basi (>60 menit tanpa kabar worker_last_seen/
 * worker_claimed_at). Selain itu already_claimed.
 *
 * Gerbang waktu (temuan live 13 Des 2026: job Ready terjadwal besok
 * ikut antrean dan bisa ter-claim sehari lebih awal):
 * - scheduled_date/time Asia/Jakarta di masa depan = belum waktunya,
 *   tidak boleh di-claim. Job tanpa jadwal tetap boleh.
 * - Retry menghormati next_retry_at: sebelum instant itu, tidak
 *   boleh di-claim lagi (backoff mark_publish_result).
 * Diekspor untuk tes.
 */
export function decideClaim(row, now = new Date()) {
  if (!row) return { allowed: false, error: "Konten tidak ditemukan." };
  const status = String(row.content_status || "");
  if (!["Ready", "Retry", "Uploading"].includes(status)) {
    return { allowed: false, error: "already_claimed" };
  }
  const dueAt = scheduledInstantUtc(row);
  if (dueAt !== null && dueAt > now.getTime()) {
    return { allowed: false, error: "belum_waktunya", due_at: new Date(dueAt).toISOString() };
  }
  if (status === "Retry" && row.next_retry_at) {
    const retryAt = new Date(row.next_retry_at).getTime();
    if (!Number.isNaN(retryAt) && retryAt > now.getTime()) {
      return { allowed: false, error: "belum_waktunya", due_at: new Date(retryAt).toISOString() };
    }
  }
  if (status === "Ready" || status === "Retry") return { allowed: true };
  const seen = new Date(row.worker_last_seen || row.worker_claimed_at || 0).getTime();
  if (!seen || now.getTime() - seen > STALE_CLAIM_MS) return { allowed: true, stale: true };
  return { allowed: false, error: "already_claimed" };
}

export async function claimLargeUpload(ctx, body) {
  const p = payloadOf(body);
  const contentId = String(pick(p, "content_id", "contentId") || "");
  const runId = String(pick(p, "run_id", "runId") || "");
  if (!contentId) return fail("content_id wajib diisi.");
  if (!runId) return fail("run_id wajib diisi.");
  // Gerbang jadwal/backoff dicek di sini juga, bukan hanya saat
  // menyusun antrean: RPC claim_large_upload tidak mengenal jadwal,
  // jadi claim langsung ke job masa depan harus ditolak sebelum RPC.
  const existing = await getContent(ctx.db, contentId).catch(() => null);
  if (existing) {
    const decision = decideClaim(existing);
    if (!decision.allowed && decision.error === "belum_waktunya") {
      return { success: false, error: "belum_waktunya", due_at: decision.due_at };
    }
  }
  try {
    const rpcResult = await ctx.db.rpc("claim_large_upload", {
      p_content_id: contentId,
      p_run_id: runId,
    });
    const row = Array.isArray(rpcResult) ? rpcResult[0] : rpcResult;
    if (row && typeof row === "object") {
      if (row.success === false) return row;
      return {
        success: true,
        content_id: row.content_id || contentId,
        status: row.status || row.content_status || "Uploading",
      };
    }
    if (row === false) return fail("already_claimed");
    return { success: true, content_id: contentId, status: "Uploading" };
  } catch (rpcErr) {
    // Fallback: update bersyarat atomik per baris lewat filter
    // PostgREST; baris kosong berarti sudah diklaim pihak lain.
    const nowIso = new Date().toISOString();
    const patch = {
      content_status: "Uploading",
      worker_run_id: runId,
      worker_claimed_at: nowIso,
      worker_last_seen: nowIso,
      updated_at: nowIso,
    };
    let rows = await ctx.db.update(
      "contents",
      `content_id=${eq(contentId)}&content_status=in.(Ready,Retry)`,
      patch
    );
    if (!Array.isArray(rows) || rows.length === 0) {
      const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
      rows = await ctx.db.update(
        "contents",
        `content_id=${eq(contentId)}&content_status=eq.Uploading&worker_last_seen=lt.${encodeURIComponent(cutoff)}`,
        patch
      );
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      const existing = await getContent(ctx.db, contentId);
      if (!existing) return fail("Konten tidak ditemukan.");
      return { success: false, error: "already_claimed", rpc_fallback: true };
    }
    return {
      success: true,
      content_id: contentId,
      status: "Uploading",
      rpc_fallback: true,
      rpc_error: truncate(rpcErr && rpcErr.message, 200),
    };
  }
}

/** Tandai large_upload=true; hanya dari Ready/Retry (v17). */
export async function markLargeUpload(ctx, contentId) {
  if (!contentId) return fail("content_id wajib diisi.");
  const rows = await ctx.db.update(
    "contents",
    `content_id=${eq(contentId)}&content_status=in.(Ready,Retry)`,
    { large_upload: true, updated_at: new Date().toISOString() }
  );
  if (Array.isArray(rows) && rows.length > 0) {
    return { success: true, content_id: contentId, large_upload: true };
  }
  const row = await getContent(ctx.db, contentId);
  if (!row) return fail("Konten tidak ditemukan.");
  if (row.large_upload) {
    return { success: true, content_id: contentId, large_upload: true, already_marked: true };
  }
  return fail("Hanya konten Ready/Retry yang bisa ditandai large_upload.");
}

async function getLargeUploadQueue(ctx, body) {
  const p = payloadOf(body);
  const brand = String(pick(p, "brand_name", "brand") || "");
  const limit = Math.min(Math.max(Number(p.limit || 5) || 5, 1), 50);
  const filters = [
    "large_upload=eq.true",
    "content_status=in.(Ready,Retry,Uploading)",
    "order=created_at.asc",
    "limit=50",
  ];
  if (brand) filters.push(`brand_name=${eq(brand)}`);
  const rows = await ctx.db.select("contents", filters.join("&"));
  const now = new Date();
  const queue = (rows || [])
    .filter((row) => decideClaim(row, now).allowed)
    .slice(0, limit)
    .map((row) => ({
      content_id: row.content_id,
      brand_name: row.brand_name,
      platform: row.platform,
      content_title: row.content_title,
      caption: row.caption,
      hashtag: row.hashtag,
      video_url: row.video_url,
      thumbnail_url: row.thumbnail_url,
      youtube_privacy: row.youtube_privacy,
      made_for_kids: row.made_for_kids,
      youtube_conn_id: row.youtube_conn_id,
      content_status: row.content_status,
      publish_attempts: row.publish_attempts,
      scheduled_date: row.scheduled_date,
      scheduled_time: row.scheduled_time,
      upload_session_uri: row.upload_session_uri || "",
      uploaded_bytes: Number(row.uploaded_bytes || 0),
    }));
  return { success: true, queue };
}

async function markUploadProgress(ctx, body) {
  const p = payloadOf(body);
  const contentId = String(pick(p, "content_id", "contentId") || "");
  if (!contentId) return fail("content_id wajib diisi.");
  const row = await getContent(ctx.db, contentId);
  if (!row) return fail("Konten tidak ditemukan.");
  const nowIso = new Date().toISOString();
  const updates = { worker_last_seen: nowIso, updated_at: nowIso };
  const runId = String(pick(p, "run_id", "runId") || "");
  if (runId) updates.worker_run_id = runId;
  // Worker GitHub Actions mengirim session_uri + uploaded_bytes.
  const sessionUri = pick(p, "session_uri", "upload_session_uri");
  if (sessionUri !== undefined) updates.upload_session_uri = String(sessionUri);
  if (p.uploaded_bytes !== undefined && p.uploaded_bytes !== null && p.uploaded_bytes !== "") {
    const uploaded = Number(p.uploaded_bytes);
    if (!Number.isFinite(uploaded) || uploaded < 0) return fail("uploaded_bytes harus angka >= 0.");
    updates.uploaded_bytes = Math.floor(uploaded);
  }
  // progress persen disimpan ke worker_progress (kolom aditif 0002).
  let progress;
  if (p.progress !== undefined && p.progress !== null && p.progress !== "") {
    progress = Number(p.progress);
    if (!Number.isFinite(progress)) return fail("progress harus angka 0-100.");
    progress = Math.max(0, Math.min(100, progress));
    updates.worker_progress = progress;
  }
  if (p.error !== undefined && p.error !== null) {
    updates.publish_error = String(p.error).slice(0, 500) || null;
  }
  await ctx.db.update("contents", `content_id=${eq(contentId)}`, updates, {
    returning: false,
  });
  return {
    success: true,
    content_id: contentId,
    uploaded_bytes: updates.uploaded_bytes ?? Number(row.uploaded_bytes || 0),
    ...(progress !== undefined ? { worker_progress: progress } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Sumber + token YouTube untuk worker                                 */
/* ------------------------------------------------------------------ */

/**
 * get_youtube_source (server-only), kontrak worker video besar:
 * - URL publik non-Drive: file <=100 MB mode base64 (dibatasi 32 MB
 *   demi memori Worker), di atas itu mode large + downloadUrl publik
 *   (tanpa accessToken).
 * - Drive privat (Fase 6): Worker tidak punya kredensial Drive
 *   Ferry, jadi sumber diambil lewat jembatan GAS
 *   (lib/gas-bridge.js, jalur transisi sampai Fase 10) dan
 *   diteruskan apa adanya: mode large + downloadUrl + accessToken +
 *   fileSize + mimeType + fileName, atau mode base64 bila GAS
 *   menjawab begitu (arsip v17, file <=100 MB). Jembatan gagal =
 *   success:false dengan pesan jelas, bukan sukses kosong.
 */
async function getYouTubeSource(ctx, body) {
  const p = payloadOf(body);
  let fileId = String(pick(p, "fileId", "file_id") || "");
  const contentId = String(pick(p, "content_id", "contentId") || "");
  let row = null;
  let sourceUrl = "";
  if (contentId) {
    row = await getContent(ctx.db, contentId);
    if (!row) return fail("Konten tidak ditemukan.");
    sourceUrl = String(row.video_url || row.media_url || "").trim();
    if (!fileId) fileId = parseDriveFileId(sourceUrl);
  }
  if (!fileId && !sourceUrl) {
    return fail("content_id atau file_id wajib diisi.");
  }
  // Cari URL publik di media_library bila sumbernya tautan Drive.
  if ((!sourceUrl || isDriveUrl(sourceUrl)) && fileId) {
    try {
      const media = await ctx.db.selectOne(
        "media_library",
        `file_url=ilike.${encodeURIComponent("*" + fileId + "*")}`
      );
      if (media && media.file_url && isPublicUrl(media.file_url) && !isDriveUrl(media.file_url)) {
        sourceUrl = media.file_url;
      }
    } catch { /* media_library opsional */ }
  }
  if (!sourceUrl || isDriveUrl(sourceUrl) || !isPublicUrl(sourceUrl)) {
    if (!fileId) {
      return fail("Sumber video bukan URL publik dan tidak berisi id file Drive yang bisa dibaca.");
    }
    try {
      const src = await fetchDriveSource(ctx.env, fileId, {
        fetchImpl: ctx.fetchImpl,
      });
      if (src.mode === "base64") {
        return {
          success: true,
          mode: "base64",
          base64: src.base64,
          fileId,
          fileName: src.fileName,
          mimeType: src.mimeType,
          fileSize: src.fileSize,
        };
      }
      return {
        success: true,
        mode: "large",
        fileId,
        fileName: src.fileName,
        mimeType: src.mimeType,
        fileSize: src.fileSize,
        downloadUrl: src.downloadUrl,
        ...(src.accessToken ? { accessToken: src.accessToken } : {}),
      };
    } catch (e) {
      return fail(
        "gagal_mengambil_video_dari_drive: " + truncate(e.message, 300)
      );
    }
  }
  let source;
  try {
    source = await openByteSource(sourceUrl);
  } catch (e) {
    return fail("gagal_mengambil_video: " + truncate(e.message, 200));
  }
  const fileName = decodeURIComponent(sourceUrl.split("/").pop() || "").split("?")[0];
  if (source.size !== null && source.size > LARGE_VIDEO_BYTES) {
    return {
      success: true,
      mode: "large",
      fileId,
      fileName,
      mimeType: source.mimeType,
      fileSize: source.size,
      downloadUrl: sourceUrl,
    };
  }
  try {
    const bytes = await source.readAllCapped(BASE64_MAX_BYTES);
    return {
      success: true,
      mode: "base64",
      base64: bytesToBase64(bytes),
      mimeType: source.mimeType,
      fileName,
      fileSize: bytes.length,
      downloadUrl: sourceUrl,
    };
  } catch (e) {
    if (e.code === "sumber_terlalu_besar") {
      return {
        success: true,
        mode: "large",
        fileId,
        fileName,
        mimeType: source.mimeType,
        fileSize: source.size || 0,
        downloadUrl: sourceUrl,
        note: "File melebihi batas base64 Worker (32 MB); mode large.",
      };
    }
    return fail("gagal_mengambil_video: " + truncate(e.message, 200));
  }
}

/**
 * get_youtube_access_token: resolusi conn_id eksplisit ->
 * youtube_conn_id konten -> legacy brand. Conn_id tak dikenal gagal
 * tegas. Token di-refresh bila kedaluwarsa (GOOGLE_CLIENT_ID/SECRET).
 */
async function getYouTubeAccessToken(ctx, body) {
  const p = payloadOf(body);
  const contentId = String(pick(p, "content_id", "contentId") || "");
  let brandName = String(pick(p, "brand_name", "brand") || "");
  let connId = String(pick(p, "youtube_conn_id", "conn_id", "connId") || "");
  if (contentId && (!connId || !brandName)) {
    const row = await getContent(ctx.db, contentId);
    if (row) {
      if (!connId) connId = String(row.youtube_conn_id || "");
      if (!brandName) brandName = String(row.brand_name || "");
    }
  }
  let conn;
  try {
    conn = await resolvePublishConnection(ctx.db, {
      connId: connId || undefined,
      brand: brandName,
      platform: "YouTube",
    });
  } catch (e) {
    const msg = String(e.message || e);
    if (msg.startsWith("conn_id_tidak_dikenal")) {
      return fail("youtube_conn_id tidak dikenal: " + connId);
    }
    return fail(`Token YouTube tidak ditemukan untuk brand ${brandName}. (${msg})`);
  }
  try {
    const accessToken = await ensureAccessToken(ctx, conn);
    const token = await readToken(ctx.db, conn.conn_id);
    return {
      success: true,
      access_token: accessToken,
      expires_at: (token && token.expires_at) || conn.expires_at || "",
      platform_user_id: conn.platform_user_id || "",
      conn_id: conn.conn_id,
      username: conn.username || "",
    };
  } catch (e) {
    return fail(truncate(e.message, 300));
  }
}

/* ------------------------------------------------------------------ */
/* due_posts, oauth_tokens, mark_published_by_cron                     */
/* ------------------------------------------------------------------ */

/** Parameter due dari body/opts; jam selalu dua digit. */
export function dueParams(body = {}, now = new Date()) {
  const parts = jakartaParts(now);
  const date = String(body.date || body.p_date || parts.date).slice(0, 10);
  const rawHour = body.hour ?? body.p_hour ?? parts.hour;
  const normalized = normalizeTime(`${String(rawHour).padStart(2, "0")}:00`);
  const hour = normalized ? normalized.slice(0, 2) : parts.hour;
  return { date, hour };
}

export async function fetchDuePosts(ctx, body = {}, now = new Date()) {
  const { date, hour } = dueParams(body, now);
  const rpcResult = await ctx.db.rpc("due_posts", { p_date: date, p_hour: hour });
  let duePosts = [];
  if (Array.isArray(rpcResult)) duePosts = rpcResult;
  else if (rpcResult && Array.isArray(rpcResult.duePosts)) duePosts = rpcResult.duePosts;
  else if (rpcResult && Array.isArray(rpcResult.due_posts)) duePosts = rpcResult.due_posts;
  else if (rpcResult && typeof rpcResult === "object" && rpcResult.content_id) duePosts = [rpcResult];
  return { date, hour, duePosts };
}

async function duePostsAction(ctx, body) {
  try {
    const { duePosts } = await fetchDuePosts(ctx, payloadOf(body));
    return { success: true, duePosts };
  } catch (e) {
    return fail("due_posts gagal: " + truncate(e.message, 300));
  }
}

/**
 * oauth_tokens (server-only): bentuk GAS lama
 * { success, connections: [{conn_id, brand_name, platform,
 * platform_user_id, username, access_token, refresh_token,
 * expires_at, status}] }. Filter brand_name/platform/conn_id bila
 * diminta; tanpa filter semua koneksi Connected (dispatcher lama).
 */
async function oauthTokensAction(ctx, body) {
  const p = payloadOf(body);
  const connId = String(pick(p, "conn_id", "connId") || "");
  const brand = String(pick(p, "brand_name", "brand") || "");
  const platform = String(p.platform || "");
  let conns;
  if (connId) {
    const conn = await getConnection(ctx.db, connId);
    conns = conn ? [conn] : [];
  } else {
    conns = await listConnections(ctx.db, {
      brand: brand || undefined,
      platform: platform ? canonicalPlatform(platform) : undefined,
    });
    if (platform && (!conns || conns.length === 0)) {
      conns = await listConnections(ctx.db, {
        brand: brand || undefined,
        platform: platform.toLowerCase(),
      });
    }
  }
  const connections = [];
  for (const conn of conns || []) {
    if (!connId && conn.status && String(conn.status) !== "Connected") continue;
    const token = await readToken(ctx.db, conn.conn_id);
    connections.push({
      conn_id: conn.conn_id,
      brand_name: conn.brand_name,
      platform: conn.platform,
      platform_user_id: conn.platform_user_id || (token && token.platform_user_id) || "",
      username: conn.username || "",
      access_token: (token && token.access_token) || "",
      refresh_token: (token && token.refresh_token) || "",
      expires_at: conn.expires_at || (token && token.expires_at) || "",
      status: conn.status || "",
    });
  }
  return { success: true, connections };
}

async function markPublishedByCron(ctx, body) {
  const p = payloadOf(body);
  const ids = p.publishedIds || p.published_ids || p.ids || [];
  if (!Array.isArray(ids) || ids.length === 0) return { success: true, updated: 0 };
  let updated = 0;
  for (const id of ids) {
    const rows = await ctx.db.update(
      "contents",
      `content_id=${eq(id)}&content_status=eq.Ready`,
      { content_status: "Published", published_date: new Date().toISOString(), updated_at: new Date().toISOString() }
    );
    if (Array.isArray(rows) && rows.length > 0) updated += 1;
  }
  return { success: true, updated };
}

/* ------------------------------------------------------------------ */
/* creator_info TikTok untuk panel composer                            */
/* ------------------------------------------------------------------ */

/**
 * tiktok_creator_info (pengguna login, BUKAN server-only): query
 * creator_info resmi TikTok dari koneksi brand/akun terpilih
 * supaya panel composer bisa menampilkan nickname kreator,
 * privacy_level_options, penonaktifan comment/duet/stitch, dan
 * max_video_post_duration_sec (Content Sharing Guidelines 1).
 * Token di-refresh server-side dan tidak pernah masuk respons;
 * yang keluar hanya field aman shapeTikTokCreatorInfo.
 * Body: { brand_name|brand, conn_id? }.
 */
export async function tiktokCreatorInfo(ctx, body) {
  const p = payloadOf(body);
  const brandName = String(pick(p, "brand_name", "brand") || "").trim();
  const connId = String(pick(p, "conn_id", "connId") || "").trim();
  if (!brandName && !connId) {
    return fail("brand_name atau conn_id wajib diisi untuk tiktok_creator_info.");
  }
  let conn;
  try {
    conn = await resolvePublishConnection(ctx.db, {
      connId: connId || undefined,
      brand: brandName,
      platform: "TikTok",
    });
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg.startsWith("conn_id_tidak_dikenal")) {
      return fail("conn_id TikTok tidak dikenal: " + connId);
    }
    if (msg.startsWith("koneksi_ambigu")) {
      return fail(
        `Brand ${brandName} punya lebih dari satu koneksi TikTok; pilih akun TikTok di panel composer.`
      );
    }
    return fail(
      `Akun TikTok untuk brand ${brandName || "-"} belum terhubung. Hubungkan akun TikTok dulu di Pengaturan.`
    );
  }
  if (canonicalPlatform(conn.platform) !== "TikTok") {
    return fail("Koneksi terpilih bukan akun TikTok.");
  }
  if (brandName && String(conn.brand_name || "") !== brandName) {
    return fail("Koneksi TikTok terpilih bukan milik brand ini.");
  }
  try {
    const accessToken = await ensureAccessToken(ctx, conn);
    const data = await queryTikTokCreatorInfo(accessToken);
    return { success: true, ...shapeTikTokCreatorInfo(data, conn) };
  } catch (e) {
    return fail(
      "Gagal mengambil info kreator TikTok: " +
        truncate((e && e.message) || e, 300)
    );
  }
}

/* ------------------------------------------------------------------ */
/* Publish satu postingan (dipakai publish_content, /api/publish,    */
/* dispatcher)                                                         */
/* ------------------------------------------------------------------ */

/**
 * Terbitkan satu baris contents ke platformnya dan tandai hasilnya.
 * Published hanya bila platform mengembalikan ID (TikTok:
 * PUBLISH_COMPLETE). Antrean besar ditandai large_upload tanpa
 * mark_publish_result. already_published dilewati tanpa penandaan.
 * opts: { connId?, mark=true }
 */
export async function publishOne(ctx, post, opts = {}) {
  const platform = canonicalPlatform(post.platform);
  const contentId = String(post.content_id || "");
  if (post.platform_post_id) {
    return {
      ok: false, skipped: true, reason: "already_published",
      detail: "Konten ini sudah punya platform_post_id.",
      retryable: false, platformPostId: post.platform_post_id, platform,
    };
  }
  if (!["YouTube", "TikTok", "Instagram", "Threads"].includes(platform)) {
    return {
      ok: false, skipped: true, reason: "publish_belum_diimplementasikan",
      detail: `Publikasi otomatis untuk ${post.platform || "platform tidak dikenal"} belum diimplementasikan.`,
      retryable: false, platform,
    };
  }
  /* TikTok: akun yang dipilih user di panel composer tersimpan
   * di tiktok_options.conn_id dan harus jadi akun tujuan
   * dispatcher juga, bukan hanya Terbitkan Sekarang. */
  const tiktokConnId =
    platform === "TikTok"
      ? (normalizeTikTokOptions(post.tiktok_options) || {}).conn_id || ""
      : "";
  const explicitConnId = String(
    opts.connId ||
      (platform === "YouTube"
        ? post.youtube_conn_id || ""
        : post.conn_id || tiktokConnId || "")
  ).trim();
  let conn;
  let accessToken;
  try {
    conn = await resolvePublishConnection(ctx.db, {
      connId: explicitConnId || undefined,
      brand: post.brand_name,
      platform,
    });
    // Refresh sebelum keputusan antrean besar, seperti dispatcher
    // lama, supaya token tetap segar untuk worker video besar.
    accessToken = await ensureAccessToken(ctx, conn);
  } catch (e) {
    const msg = String(e.message || e);
    let reason = e.code || "token_refresh_gagal";
    if (msg.startsWith("conn_id_tidak_dikenal")) {
      reason = platform === "YouTube" ? "youtube_conn_id_tidak_dikenal" : "conn_id_tidak_dikenal";
    } else if (msg.startsWith("koneksi_tidak_ada")) reason = "akun_belum_terhubung";
    else if (msg.startsWith("koneksi_ambigu")) reason = "koneksi_ambigu";
    const result = {
      ok: false, reason, detail: truncate(msg, 400),
      retryable: e.retryable !== undefined ? e.retryable : isRetryableReason(reason),
      platform,
    };
    if (opts.mark !== false && contentId) {
      await markPublishResult(ctx, {
        content_id: contentId, success: false,
        error: `${reason}: ${result.detail}`.slice(0, 500),
      }).catch(() => {});
    }
    return result;
  }

  let result;
  try {
    if (platform === "YouTube") result = await publishYouTube(ctx, post, { conn, accessToken });
    else if (platform === "Threads") result = await publishThreads(ctx, post, { conn, accessToken });
    else if (platform === "Instagram") result = await publishInstagram(ctx, post, { conn, accessToken });
    else result = await publishTikTok(ctx, post, { conn, accessToken });
  } catch (e) {
    result = {
      ok: false,
      reason: e.code || "gagal_publish",
      detail: truncate(e.message, 400),
      retryable: e.retryable !== false,
    };
  }
  result = { ...result, platform, conn_id: result.conn_id || conn.conn_id };

  if (opts.mark === false || !contentId) return result;
  if (result.queued) {
    const marked = await markLargeUpload(ctx, contentId).catch((e) => fail(e.message));
    result.large_marked = !!(marked && marked.success);
    if (!result.large_marked) {
      result.detail = `${result.detail || ""} (mark_large_upload gagal: ${(marked && marked.error) || "tidak diketahui"})`.trim();
    }
    return result;
  }
  if (result.skipped) return result;
  const markResult = await markPublishResult(ctx, {
    content_id: contentId,
    success: !!result.ok,
    platform_post_id: result.platformPostId || "",
    published_url: result.publishedUrl || result.permalink || "",
    error: result.ok ? "" : `${result.reason || "gagal_publish"}: ${result.detail || ""}`.slice(0, 500),
  }).catch((e) => fail(e.message));
  result.marked = !!(markResult && markResult.success);
  if (markResult && markResult.status) result.db_status = markResult.status;
  if (!result.marked) {
    result.mark_error = (markResult && markResult.error) || "penandaan gagal";
  }
  return result;
}

async function publishContentAction(ctx, body) {
  const p = payloadOf(body);
  const contentId = String(pick(p, "content_id", "contentId", "id") || "");
  if (!contentId) return fail("content_id wajib diisi.");
  const row = await getContent(ctx.db, contentId);
  if (!row) return fail("Konten tidak ditemukan.");
  const post = {
    ...row,
    ...(p.platform ? { platform: p.platform } : {}),
    ...(p.caption !== undefined ? { caption: p.caption } : {}),
    ...(p.video_url !== undefined ? { video_url: p.video_url } : {}),
    ...(p.thumbnail_url !== undefined ? { thumbnail_url: p.thumbnail_url } : {}),
    ...(p.carousel_urls !== undefined ? { carousel_urls: p.carousel_urls } : {}),
    ...(p.media_urls !== undefined ? { media_urls: p.media_urls } : {}),
    ...(p.tiktok_options !== undefined
      ? { tiktok_options: p.tiktok_options }
      : {}),
  };
  const result = await publishOne(ctx, post, {
    connId: pick(p, "conn_id", "youtube_conn_id"),
  });
  if (result.ok) {
    return {
      success: true, status: "Published",
      platform_post_id: result.platformPostId || null,
      permalink: result.permalink || null,
      content_id: contentId,
    };
  }
  if (result.queued) {
    return { success: true, status: "Queued", reason: result.reason, publish_error: result.detail, content_id: contentId };
  }
  if (result.processing) {
    return { success: true, status: "Processing", publish_id: result.publishId || null, publish_error: result.detail, content_id: contentId };
  }
  if (result.reason === "already_published") {
    return { success: true, status: "Published", platform_post_id: result.platformPostId || null, content_id: contentId };
  }
  return {
    success: false, status: "Failed", error: result.reason || "gagal_publish",
    publish_error: `${result.reason || "gagal_publish"}: ${result.detail || ""}`.slice(0, 500),
    retryable: !!result.retryable, content_id: contentId,
  };
}

/* ------------------------------------------------------------------ */
/* Endpoint HTTP                                                       */
/* ------------------------------------------------------------------ */

function publishFail(error, extra = {}) {
  return jsonResponse({ success: false, status: "Failed", error, ...extra });
}

/** POST /api/publish (Terbitkan Sekarang), bentuk respons lama. */
export async function publishNow(ctx, request, body) {
  const platform = canonicalPlatform(body.platform);
  const brandName = String(body.brand_name || "").trim();
  if (!["YouTube", "TikTok", "Instagram", "Threads"].includes(platform)) {
    return publishFail("platform_tidak_dikenal");
  }
  if (!brandName) return publishFail("brand_kosong");
  const contentId = String(body.content_id || "").trim();
  if (platform === "YouTube" && !contentId) return publishFail("content_id_wajib_untuk_youtube");

  let row = null;
  if (contentId) row = await getContent(ctx.db, contentId).catch(() => null);
  const post = {
    ...(row || {}),
    content_id: contentId,
    brand_name: brandName,
    platform,
    caption: body.caption !== undefined ? String(body.caption) : (row && row.caption) || "",
    content_title: body.content_title || (row && row.content_title) || "",
    hashtag: body.hashtag ?? (row && row.hashtag) ?? "",
    video_url: body.video_url !== undefined ? String(body.video_url) : (row && row.video_url) || "",
    thumbnail_url: body.thumbnail_url !== undefined ? String(body.thumbnail_url) : (row && row.thumbnail_url) || "",
    youtube_privacy: body.youtube_privacy || (row && row.youtube_privacy) || "private",
    made_for_kids: body.made_for_kids ?? (row && row.made_for_kids) ?? false,
    platform_post_id: body.platform_post_id || (row && row.platform_post_id) || "",
    publish_attempts: Number(body.publish_attempts ?? (row && row.publish_attempts) ?? 0),
    publish_error: (row && row.publish_error) || "",
    youtube_conn_id: body.youtube_conn_id || (row && row.youtube_conn_id) || "",
    carousel_urls: body.carousel_urls,
    media_urls: body.media_urls,
    /* Panel TikTok composer: opsi pilihan user saat ini menang
     * atas yang tersimpan; tanpa keduanya baris lama jalur legacy. */
    tiktok_options:
      body.tiktok_options !== undefined
        ? body.tiktok_options
        : (row && row.tiktok_options) || null,
  };
  if (platform === "TikTok" && body.tiktok_options !== undefined) {
    const optionsError = validateTikTokOptions(
      normalizeTikTokOptions(body.tiktok_options) || { privacy_level: "" }
    );
    if (optionsError) {
      return publishFail("tiktok_options_tidak_valid", {
        publish_error: optionsError,
        retryable: false,
      });
    }
  }
  if (platform === "YouTube" && !post.video_url) return publishFail("video_kosong");
  if (platform === "TikTok" && !post.video_url) return publishFail("video_kosong");
  if (platform === "Threads" && !String(post.caption).trim()) return publishFail("caption_kosong");

  const result = await publishOne(ctx, post, {
    connId: body.conn_id || body.youtube_conn_id || undefined,
    mark: !!contentId && !!row,
  });
  if (result.ok) {
    return jsonResponse({
      success: true, status: "Published",
      platform_post_id: result.platformPostId || null,
      permalink: result.permalink || null,
      ...(result.mark_error ? { mark_error: result.mark_error } : {}),
    });
  }
  if (result.queued) {
    return jsonResponse({
      success: true, status: "Queued", reason: "large_video_queued",
      publish_error: result.detail || "Video masuk antrean worker dan diterbitkan di sana.",
    });
  }
  if (result.processing) {
    return jsonResponse({
      success: true, status: "Processing",
      publish_id: result.publishId || null,
      publish_error: result.detail || "Video masih diproses platform.",
    });
  }
  if (result.reason === "already_published") {
    return jsonResponse({ success: true, status: "Published", platform_post_id: result.platformPostId || null });
  }
  return publishFail(result.reason || "gagal_publish", {
    publish_error: `${result.reason || "gagal_publish"}: ${result.detail || ""}`.slice(0, 500),
    retryable: !!result.retryable,
  });
}

/** POST /api/youtube-direct-session, bentuk respons lama. */
export async function youtubeDirectSession(ctx, request, body) {
  const result = await createDirectSession(ctx, body, (id) => getContent(ctx.db, id));
  return jsonResponse(result);
}

/** POST /api/youtube-direct-complete, bentuk respons lama. */
export async function youtubeDirectComplete(ctx, request, body) {
  const contentId = String(body.content_id || "").trim();
  const videoId = String(body.video_id || "").trim();
  if (!contentId) return publishFail("content_id_wajib_untuk_youtube");
  if (!videoId) return publishFail("video_id_kosong");
  if (!isValidYouTubeVideoId(videoId)) {
    return publishFail("video_id_tidak_valid", {
      publish_error: "Id video dari YouTube tidak valid: " + videoId.slice(0, 30),
    });
  }
  const row = await getContent(ctx.db, contentId).catch(() => null);
  if (!row) {
    return publishFail("konten_tidak_ditemukan", {
      platform_post_id: videoId,
      publish_error: `Video SUDAH terbit di YouTube (id: ${videoId}), tapi konten ${contentId} tidak ditemukan untuk ditandai. Cek videonya di YouTube Studio.`,
      retryable: true,
    });
  }
  if (row.platform_post_id && row.platform_post_id !== videoId) {
    return publishFail("already_published", {
      platform_post_id: row.platform_post_id,
      publish_error: `Konten ini sudah terbit dengan platform_post_id ${row.platform_post_id}; video ${videoId} tidak ditandai menimpanya.`,
    });
  }
  if (row.platform_post_id === videoId) {
    return jsonResponse({ success: true, status: "Published", platform_post_id: videoId, already_marked: true });
  }
  const marked = await markPublishResult(ctx, {
    content_id: contentId,
    success: true,
    platform_post_id: videoId,
    published_url: `https://www.youtube.com/watch?v=${videoId}`,
  }).catch((e) => fail(e.message));
  if (!marked || marked.success === false) {
    return publishFail("gagal_menandai_published", {
      platform_post_id: videoId,
      publish_error: `Video SUDAH terbit di YouTube (id: ${videoId}), tapi penandaan Published gagal: ${(marked && marked.error) || "tidak diketahui"}. Cek videonya di YouTube Studio.`,
      retryable: true,
    });
  }
  return jsonResponse({ success: true, status: "Published", platform_post_id: videoId });
}

export const actions = {
  publish_content: publishContentAction,
  tiktok_creator_info: tiktokCreatorInfo,
  mark_publish_result: (ctx, body) => markPublishResult(ctx, body),
  get_youtube_source: getYouTubeSource,
  get_large_upload_queue: getLargeUploadQueue,
  claim_large_upload: (ctx, body) => claimLargeUpload(ctx, body),
  mark_large_upload: (ctx, body) => {
    const p = payloadOf(body);
    return markLargeUpload(ctx, String(pick(p, "content_id", "contentId") || ""));
  },
  mark_upload_progress: markUploadProgress,
  get_youtube_access_token: getYouTubeAccessToken,
  mark_published_by_cron: markPublishedByCron,
  due_posts: duePostsAction,
  oauth_tokens: oauthTokensAction,
};
