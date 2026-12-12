/**
 * Publish Threads untuk Cloudflare Worker (Fase 2 migrasi).
 * Port dari apps/api/lib/threadsPublish.js (graph.threads.net v1.0,
 * scope threads_content_publish; threads_manage_insights urusan OAuth,
 * bukan modul ini). Media harus URL publik yang bisa diunduh server
 * Threads; tautan Drive privat ditolak jelas, sama seperti lama.
 *
 * Tambahan dari versi lama: resumeCreationId untuk melanjutkan
 * kontainer yang belum FINISHED saat budget polling habis, supaya
 * percobaan berikutnya tidak membuat postingan ganda.
 */
import { fetchWithTimeout } from "../lib/util.js";
import { isDriveUrl, isPublicUrl, truncate } from "./youtube.js";

const THREADS_API_BASE = "https://graph.threads.net/v1.0";
export const THREADS_MAX_TEXT_LENGTH = 500;
const POLL_INTERVAL_MS = 5000;
const POLL_MAX_MS = 120000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function apiErrorDetail(json, status) {
  if (json && json.error) {
    const e = json.error;
    if (typeof e === "string") return e;
    return e.message || e.error_user_msg || e.type || JSON.stringify(e);
  }
  if (json && json.error_message) return json.error_message;
  return "HTTP " + status;
}

async function waitContainerFinished(containerId, accessToken) {
  const startedAt = Date.now();
  let status = "";
  while (Date.now() - startedAt < POLL_MAX_MS) {
    await sleep(POLL_INTERVAL_MS);
    let res;
    try {
      res = await fetchWithTimeout(
        THREADS_API_BASE + "/" + encodeURIComponent(containerId) +
          "?fields=status&access_token=" + encodeURIComponent(accessToken),
        { method: "GET" },
        15000
      );
    } catch {
      continue;
    }
    const json = await res.json().catch(() => ({}));
    status = json && json.status ? String(json.status) : "";
    if (status === "FINISHED") return;
    if (status === "ERROR" || status === "EXPIRED") {
      const err = new Error(
        `media_belum_siap: Threads gagal memproses media (status ${status}). Periksa URL media dan coba lagi.`
      );
      err.code = "media_belum_siap";
      err.retryable = status !== "ERROR";
      throw err;
    }
  }
  const err = new Error(
    `media_belum_siap: kontainer media Threads belum selesai diproses dalam batas tunggu. threads_creation_id=${containerId}`
  );
  err.code = "media_belum_siap";
  err.retryable = true;
  err.creationId = containerId;
  throw err;
}

/**
 * Terbitkan satu postingan Threads (port publishThreadsPost lama).
 * input: { accessToken, text, imageUrl?, videoUrl?, resumeCreationId? }
 */
export async function publishThreadsPost(input) {
  const { accessToken, text, imageUrl, videoUrl, resumeCreationId } = input || {};
  if (!accessToken || typeof accessToken !== "string" || !accessToken.trim()) {
    throw Object.assign(new Error("token_tidak_ada: token akses Threads tidak diberikan."), { code: "token_tidak_ada", retryable: false });
  }
  if (!resumeCreationId) {
    if (typeof text !== "string" || !text.trim()) {
      throw Object.assign(new Error("teks_kosong: teks postingan Threads tidak boleh kosong."), { code: "teks_kosong", retryable: false });
    }
    if ([...text].length > THREADS_MAX_TEXT_LENGTH) {
      throw Object.assign(
        new Error(`teks_melebihi_500_karakter: teks Threads maks 500 karakter, saat ini ${[...text].length} karakter.`),
        { code: "teks_melebihi_500_karakter", retryable: false }
      );
    }
    if (imageUrl && videoUrl) {
      throw Object.assign(new Error("media_ganda: isi hanya satu media, gambar atau video, bukan keduanya."), { code: "media_ganda", retryable: false });
    }
  }

  let containerId = resumeCreationId || "";
  let mediaType = "TEXT";
  if (!containerId) {
    let mediaParam = null;
    if (imageUrl) {
      if (!isPublicUrl(imageUrl) || isDriveUrl(imageUrl)) {
        throw Object.assign(new Error("media_butuh_url_publik: gambar Threads harus di URL publik (http/https) yang bisa diunduh server Threads, bukan file lokal atau URL privat."), { code: "media_butuh_url_publik", retryable: false });
      }
      mediaType = "IMAGE";
      mediaParam = { name: "image_url", value: imageUrl };
    } else if (videoUrl) {
      if (!isPublicUrl(videoUrl) || isDriveUrl(videoUrl)) {
        throw Object.assign(new Error("media_butuh_url_publik: video Threads harus di URL publik (http/https) yang bisa diunduh server Threads, bukan file lokal atau URL privat."), { code: "media_butuh_url_publik", retryable: false });
      }
      mediaType = "VIDEO";
      mediaParam = { name: "video_url", value: videoUrl };
    }
    const createBody = new URLSearchParams({
      media_type: mediaType,
      text,
      access_token: accessToken,
    });
    if (mediaParam) createBody.set(mediaParam.name, mediaParam.value);
    let createRes;
    try {
      createRes = await fetchWithTimeout(THREADS_API_BASE + "/me/threads", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: createBody,
      }, 30000);
    } catch (e) {
      throw Object.assign(new Error("gagal_membuat_konten_threads: jaringan gagal (" + e.message + ")"), { code: "gagal_membuat_konten_threads", retryable: true });
    }
    const createJson = await createRes.json().catch(() => ({}));
    containerId = createJson && createJson.id;
    if (!createRes.ok || !containerId) {
      throw Object.assign(
        new Error("gagal_membuat_konten_threads: " + apiErrorDetail(createJson, createRes.status)),
        { code: "gagal_membuat_konten_threads", retryable: createRes.status >= 500 || createRes.status === 429 }
      );
    }
  } else {
    mediaType = videoUrl ? "VIDEO" : imageUrl ? "IMAGE" : "TEXT";
  }

  if (mediaType !== "TEXT" || resumeCreationId) {
    await waitContainerFinished(containerId, accessToken);
  }

  let pubRes;
  try {
    pubRes = await fetchWithTimeout(THREADS_API_BASE + "/me/threads_publish", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ creation_id: containerId, access_token: accessToken }),
    }, 30000);
  } catch (e) {
    throw Object.assign(new Error("gagal_menerbitkan_threads: jaringan gagal (" + e.message + ")"), { code: "gagal_menerbitkan_threads", retryable: true, creationId: containerId });
  }
  const pubJson = await pubRes.json().catch(() => ({}));
  const platformPostId = pubJson && pubJson.id;
  if (!pubRes.ok || !platformPostId) {
    throw Object.assign(
      new Error("gagal_menerbitkan_threads: " + apiErrorDetail(pubJson, pubRes.status)),
      { code: "gagal_menerbitkan_threads", retryable: pubRes.status >= 500 || pubRes.status === 429, creationId: containerId }
    );
  }
  const result = { platformPostId, creationId: containerId };
  if (pubJson.permalink) result.permalink = pubJson.permalink;
  return result;
}

/**
 * Wrapper baris contents -> hasil seragam dispatcher.
 * Video publik diprioritaskan atas thumbnail gambar (thumbnail adalah
 * cover, bukan media kedua; versi lama mengirim keduanya dan ditolak
 * media_ganda). Resume dari publish_error percobaan sebelumnya.
 */
export async function publishThreads(ctx, post, { conn, accessToken }) {
  if (post.platform_post_id) {
    return { ok: false, reason: "already_published", detail: "Konten ini sudah punya platform_post_id.", retryable: false, skipped: true, platformPostId: post.platform_post_id };
  }
  const caption = String(post.caption || "");
  const videoUrl = String(post.video_url || "").trim();
  const thumbnailUrl = String(post.thumbnail_url || "").trim();
  const publicVideo = videoUrl && isPublicUrl(videoUrl) && !isDriveUrl(videoUrl) ? videoUrl : "";
  const publicImage = !publicVideo && thumbnailUrl && isPublicUrl(thumbnailUrl) && !isDriveUrl(thumbnailUrl) ? thumbnailUrl : "";
  if ((videoUrl || thumbnailUrl) && !publicVideo && !publicImage) {
    return {
      ok: false,
      reason: "media_butuh_url_publik",
      detail: "Media Threads harus URL publik. Tautan Drive privat tidak bisa dipakai Threads.",
      retryable: false,
    };
  }
  const resumeMatch = String(post.publish_error || "").match(/threads_creation_id=([A-Za-z0-9_-]+)/);
  try {
    const out = await publishThreadsPost({
      accessToken,
      text: caption,
      imageUrl: publicImage || undefined,
      videoUrl: publicVideo || undefined,
      resumeCreationId: resumeMatch ? resumeMatch[1] : undefined,
    });
    return { ok: true, platformPostId: out.platformPostId, publishedUrl: out.permalink || "", permalink: out.permalink || null, conn_id: conn && conn.conn_id };
  } catch (e) {
    return {
      ok: false,
      reason: e.code || "gagal_publish_threads",
      detail: truncate(e.message, 400),
      retryable: e.retryable !== false,
    };
  }
}
