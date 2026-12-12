/**
 * Dispatcher publish terjadwal ContentPlanz (Fase 2 migrasi).
 *
 * Port + perluasan api/cron-publish.js lama: dulu hanya YouTube,
 * sekarang YouTube/TikTok/Threads/Instagram. Dipanggil cron Worker
 * per jam (scheduled() di index.js) dan POST /api/cron-publish
 * server-ke-server.
 *
 * Aturan:
 * - Daftar due dari RPC due_posts(p_date, p_hour) Asia/Jakarta,
 *   jam dua digit. RPC gagal = ringkasan success:false dengan
 *   error jelas, TIDAK ada fallback query diam-diam.
 * - Video YouTube >100 MB (ukuran diketahui dari baris due) atau
 *   yang sudah large_upload=true tidak diunggah di sini: ditandai
 *   large_upload untuk worker GitHub Actions dan dihitung queued.
 *   Ukuran tidak diketahui / sumber Drive diputuskan publishOne
 *   (modul youtube.js mengantrekannya juga).
 * - youtube_conn_id per konten dihormati publishOne; conn_id tak
 *   dikenal gagal tegas, tidak pernah channel lain.
 * - Hasil dicatat lewat mark_publish_result di dalam publishOne.
 *   Satu kegagalan tidak menghentikan antrean lain.
 * - Ringkasan tanpa token: { success, checkedAt, dueCount,
 *   processed, published, queued, failed, skipped, processing,
 *   details: [{content_id, platform, status, reason?,
 *   platform_post_id?}] }.
 */
import { jakartaParts, normalizeTime } from "../lib/util.js";
import {
  dueParams,
  fetchDuePosts,
  markLargeUpload,
  publishOne,
} from "../actions/publish.js";
import { LARGE_VIDEO_BYTES, truncate } from "./youtube.js";
import { canonicalPlatform } from "./refresh.js";

export function knownFileSize(post) {
  const raw =
    post.file_size_bytes ?? post.fileSize ?? post.file_size ?? post.video_size;
  const size = Number(raw || 0);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

/**
 * Keputusan dispatcher murni untuk satu baris due (diekspor untuk
 * tes): publish, queue_large, atau skip.
 */
export function decideDispatcherAction(post) {
  const platform = canonicalPlatform(post && post.platform);
  if (!post || !post.content_id) return { action: "skip", reason: "content_id_kosong" };
  if (post.platform_post_id) return { action: "skip", reason: "already_published" };
  if (!["YouTube", "TikTok", "Instagram", "Threads"].includes(platform)) {
    return { action: "skip", reason: "publish_belum_diimplementasikan" };
  }
  if (post.scheduled_time && !normalizeTime(post.scheduled_time)) {
    return { action: "skip", reason: "scheduled_time_tidak_valid" };
  }
  if (platform === "YouTube") {
    if (post.large_upload === true || post.large_upload === "true") {
      return { action: "queue_large", reason: "large_video_queued", alreadyQueued: true };
    }
    const size = knownFileSize(post);
    if (size > LARGE_VIDEO_BYTES) {
      return { action: "queue_large", reason: "large_video_queued", fileSize: size };
    }
  }
  return { action: "publish" };
}

/**
 * Jalankan satu putaran dispatcher.
 * opts: { date?, hour?, now?, source?, publishOneFn? (tes) }
 */
export async function runDispatcher(ctx, opts = {}) {
  const now = opts.now ? new Date(opts.now) : new Date();
  const { date, hour } = dueParams(opts, now);
  const checkedAt = `${date} ${hour}:00 WIB`;
  const summary = {
    success: true,
    checkedAt,
    dueCount: 0,
    processed: 0,
    published: 0,
    queued: 0,
    failed: 0,
    skipped: 0,
    processing: 0,
    details: [],
  };

  let duePosts;
  try {
    ({ duePosts } = await fetchDuePosts(ctx, { date, hour }, now));
  } catch (e) {
    return {
      ...summary,
      success: false,
      error: "due_posts gagal: " + truncate(e && e.message, 300),
    };
  }
  summary.dueCount = duePosts.length;
  const publishFn = opts.publishOneFn || publishOne;

  for (const post of duePosts) {
    summary.processed += 1;
    const platform = canonicalPlatform(post.platform);
    const detail = { content_id: post.content_id || null, platform: platform || post.platform || null };
    try {
      const decision = decideDispatcherAction(post);
      if (decision.action === "skip") {
        summary.skipped += 1;
        detail.status = "Skipped";
        detail.reason = decision.reason;
        if (post.platform_post_id) detail.platform_post_id = post.platform_post_id;
      } else if (decision.action === "queue_large") {
        if (!decision.alreadyQueued) {
          const marked = await markLargeUpload(ctx, post.content_id);
          if (!marked.success) throw new Error(marked.error || "mark_large_upload gagal");
        }
        summary.queued += 1;
        detail.status = "Queued";
        detail.reason = decision.reason;
        if (decision.fileSize) detail.file_size = decision.fileSize;
      } else {
        const result = await publishFn(ctx, post, {});
        if (result.ok) {
          summary.published += 1;
          detail.status = "Published";
          if (result.platformPostId) detail.platform_post_id = result.platformPostId;
        } else if (result.queued) {
          summary.queued += 1;
          detail.status = "Queued";
          detail.reason = result.reason || "large_video_queued";
        } else if (result.processing) {
          summary.processing += 1;
          detail.status = "Processing";
          detail.reason = result.reason;
          if (result.publishId) detail.publish_id = result.publishId;
        } else if (result.skipped) {
          summary.skipped += 1;
          detail.status = "Skipped";
          detail.reason = result.reason;
        } else {
          summary.failed += 1;
          detail.status = "Failed";
          detail.reason = result.reason || "gagal_publish";
          detail.retryable = !!result.retryable;
        }
        if (result.detail && detail.status !== "Published") {
          detail.detail = truncate(result.detail, 300);
        }
        if (result.mark_error) detail.mark_error = truncate(result.mark_error, 200);
      }
    } catch (e) {
      summary.failed += 1;
      detail.status = "Failed";
      detail.reason = (e && e.code) || "dispatcher_error";
      detail.detail = truncate(e && e.message, 300);
      detail.retryable = true;
    }
    summary.details.push(detail);
  }
  return summary;
}

// jakartaParts dipakai dueParams; re-export untuk tes jam WIB.
export { jakartaParts };
