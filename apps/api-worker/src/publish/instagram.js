/**
 * Publish Instagram untuk Cloudflare Worker (Fase 2 migrasi).
 * Port dari apps/api/lib/instagramPublish.js (graph.facebook.com
 * v21.0, jalur Facebook Login for Business): container -> polling
 * status_code -> media_publish. IMAGE hanya lewat image_url publik;
 * VIDEO/REELS lewat video_url publik atau resumable upload byte.
 *
 * Beda dari versi lama:
 * - Tanpa Buffer: byte resumable di-streaming per chunk 8 MB dari
 *   sumber URL publik (Range bila didukung) lewat openByteSource
 *   di youtube.js. File Drive privat diambil lewat jembatan GAS
 *   (Fase 6, lib/gas-bridge.js) lalu di-stream resumable dengan
 *   header Authorization dari GAS; jembatan gagal = gagal jelas
 *   retryable. (Kode disiapkan Fase 6; tes live IG di luar cakupan
 *   cutover atas keputusan Ferry 13 Des 2026.)
 * - Carousel ditambahkan (modul lama belum punya): anak kontainer
 *   is_carousel_item=true lalu kontainer induk media_type=CAROUSEL.
 *   Sumber daftar media: post.carousel_urls / post.media_urls
 *   (array atau JSON string) berisi URL publik gambar/video.
 * - Resume kontainer: ig_container_id dari publish_error percobaan
 *   sebelumnya dilanjutkan polling/publish-nya, bukan buat baru.
 */
import { fetchWithTimeout } from "../lib/util.js";
import { decodeBase64, fetchDriveSource } from "../lib/gas-bridge.js";
import {
  bytesSource,
  isDriveUrl,
  isPublicUrl,
  openByteSource,
  parseDriveFileId,
  truncate,
} from "./youtube.js";

const GRAPH_HOST = "https://graph.facebook.com";
const GRAPH_VERSION = "v21.0";
const POLL_INTERVAL_MS = 5000;
const POLL_MAX_ATTEMPTS = 36;
const CHUNK_SIZE = 8 * 1024 * 1024;
const MAX_CAPTION_LENGTH = 2200;
const MAX_RESUMABLE_BYTES = 512 * 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class InstagramPublishError extends Error {
  constructor(code, message, meta, containerId, retryable = true) {
    super(message);
    this.name = "InstagramPublishError";
    this.code = code;
    this.meta = meta || null;
    this.retryable = retryable;
    if (containerId) this.containerId = containerId;
  }
}

function metaDetail(body) {
  const err = body && body.error ? body.error : null;
  if (!err) return null;
  return {
    code: err.code !== undefined ? err.code : null,
    subcode: err.error_subcode !== undefined ? err.error_subcode : null,
    type: err.type || null,
    message: err.message || "",
    fbtraceId: err.fbtrace_id || null,
  };
}

function describeMetaError(body, httpStatus) {
  const detail = metaDetail(body);
  if (detail && detail.message) {
    const sub = detail.subcode !== null ? " subcode " + detail.subcode : "";
    const code = detail.code !== null ? " kode " + detail.code : "";
    return `Meta menolak permintaan (${httpStatus}${code}${sub}): ${detail.message}`;
  }
  return `Meta mengembalikan error tanpa pesan (HTTP ${httpStatus}).`;
}

function isPublicHttpsUrl(value) {
  return isPublicUrl(value) && String(value).startsWith("https:") && !isDriveUrl(value);
}

async function readJsonSafely(res) {
  const text = await res.text().catch(() => "");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 500) };
  }
}

async function graphPost(path, params, accessToken) {
  const body = new URLSearchParams(params);
  body.set("access_token", accessToken);
  let res;
  try {
    res = await fetchWithTimeout(
      `${GRAPH_HOST}/${GRAPH_VERSION}${path}`,
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body },
      30000
    );
  } catch {
    throw new InstagramPublishError("meta_api_error", "Tidak bisa menghubungi Meta. Periksa koneksi server, lalu coba lagi.");
  }
  const data = await readJsonSafely(res);
  if (!res.ok || data.error) {
    throw new InstagramPublishError(
      "meta_api_error",
      describeMetaError(data, res.status),
      metaDetail(data),
      null,
      res.status >= 500 || res.status === 429
    );
  }
  return data;
}

async function graphGet(path, query, accessToken) {
  const qs = new URLSearchParams(query);
  qs.set("access_token", accessToken);
  let res;
  try {
    res = await fetchWithTimeout(`${GRAPH_HOST}/${GRAPH_VERSION}${path}?${qs}`, { method: "GET" }, 30000);
  } catch {
    throw new InstagramPublishError("meta_api_error", "Tidak bisa menghubungi Meta. Periksa koneksi server, lalu coba lagi.");
  }
  const data = await readJsonSafely(res);
  if (!res.ok || data.error) {
    throw new InstagramPublishError("meta_api_error", describeMetaError(data, res.status), metaDetail(data), null, res.status >= 500 || res.status === 429);
  }
  return data;
}

async function pollContainerStatus(containerId, accessToken) {
  let lastStatus = "";
  let lastDetail = "";
  for (let attempt = 1; attempt <= POLL_MAX_ATTEMPTS; attempt++) {
    const data = await graphGet("/" + containerId, { fields: "status_code,status" }, accessToken);
    lastStatus = data.status_code || "";
    lastDetail = data.status || "";
    if (lastStatus === "FINISHED" || lastStatus === "PUBLISHED") {
      return { statusCode: lastStatus, status: lastDetail };
    }
    if (lastStatus === "ERROR") {
      throw new InstagramPublishError(
        "container_error",
        "Meta gagal memproses media ini" + (lastDetail ? ` (${lastDetail}). ` : ". ") + "Periksa format dan URL media, lalu coba lagi.",
        null,
        containerId,
        false
      );
    }
    if (lastStatus === "EXPIRED") {
      throw new InstagramPublishError("container_expired", "Container sudah kedaluwarsa karena tidak diterbitkan dalam 24 jam. Buat container baru, lalu terbitkan.", null, containerId, true);
    }
    if (attempt < POLL_MAX_ATTEMPTS) await sleep(POLL_INTERVAL_MS);
  }
  throw new InstagramPublishError(
    "container_belum_selesai",
    `Media masih diproses Meta setelah ${POLL_MAX_ATTEMPTS} kali pengecekan. ig_container_id=${containerId}`,
    null,
    containerId,
    true
  );
}

async function uploadResumableSource(uploadUri, source, total, accessToken) {
  let offset = 0;
  for await (const { chunk } of source.chunks(CHUNK_SIZE)) {
    let res;
    try {
      res = await fetchWithTimeout(
        uploadUri,
        {
          method: "POST",
          headers: {
            Authorization: "OAuth " + accessToken,
            offset: String(offset),
            file_size: String(total),
            "Content-Type": "application/octet-stream",
          },
          body: chunk,
        },
        120000
      );
    } catch (e) {
      throw new InstagramPublishError("upload_resumable_gagal", `Upload video ke Meta terputus pada byte ${offset} dari ${total}. Coba lagi dari awal dengan container baru. (${truncate(e.message, 120)})`);
    }
    const data = await readJsonSafely(res);
    const debugInfo = data && data.debug_info ? data.debug_info : null;
    if (!res.ok || data.success === false || (debugInfo && debugInfo.retriable === false)) {
      let detail = "";
      if (debugInfo && debugInfo.message) detail = " " + debugInfo.message;
      else if (data.error && data.error.message) detail = " " + data.error.message;
      else if (data.message) detail = " " + data.message;
      throw new InstagramPublishError(
        "upload_resumable_gagal",
        `Upload video ke Meta gagal pada byte ${offset} dari ${total}.` + detail,
        metaDetail(data),
        null,
        res.status >= 500 || res.status === 429
      );
    }
    offset += chunk.length;
  }
  if (offset !== total) {
    throw new InstagramPublishError("upload_resumable_gagal", `Byte terkirim ${offset} dari ${total}; sumber berubah ukuran di tengah upload.`);
  }
}

async function fetchPermalink(mediaId, accessToken) {
  try {
    const data = await graphGet("/" + mediaId, { fields: "permalink" }, accessToken);
    return data.permalink || null;
  } catch {
    return null;
  }
}

async function publishContainer(igUserId, containerId, accessToken, mediaType) {
  const polled = await pollContainerStatus(containerId, accessToken);
  if (polled.statusCode === "PUBLISHED") {
    const permalink = await fetchPermalink(containerId, accessToken);
    return { platformPostId: containerId, permalink, containerId, mediaType };
  }
  let published;
  try {
    published = await graphPost("/" + igUserId + "/media_publish", { creation_id: containerId }, accessToken);
  } catch (e) {
    if (e instanceof InstagramPublishError) e.containerId = e.containerId || containerId;
    throw e;
  }
  if (!published.id) {
    throw new InstagramPublishError("publish_gagal", "Meta tidak mengembalikan id postingan setelah publish. Cek akun Instagram sebelum mencoba lagi, supaya tidak terbit ganda.", null, containerId, false);
  }
  const permalink = await fetchPermalink(published.id, accessToken);
  return { platformPostId: published.id, permalink, containerId, mediaType };
}

function parseCarouselUrls(post) {
  const raw = post.carousel_urls || post.media_urls || post.carouselUrls;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
    } catch { /* bukan JSON */ }
    return raw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

function looksLikeVideoUrl(url) {
  return /\.(mp4|mov|m4v)(\?|#|$)/i.test(String(url || ""));
}

/**
 * Terbitkan satu postingan Instagram.
 * input: { accessToken, igUserId, caption, mediaType:
 *   IMAGE|REELS|VIDEO|CAROUSEL, imageUrl?, videoUrl?, videoSource?,
 *   videoBytes?, sourceUrl?, coverUrl?, carouselUrls?,
 *   resumeContainerId? }
 * videoSource = hasil openByteSource(); sourceUrl = URL publik yang
 * byte-nya diunduh server untuk resumable (pengganti driveDownloadUrl
 * lama; URL Drive privat ditolak karena Worker tanpa kredensial Drive).
 */
export async function publishInstagramPost(input) {
  if (!input || typeof input !== "object") {
    throw new InstagramPublishError("input_tidak_valid", "Data postingan Instagram tidak lengkap.", null, null, false);
  }
  const { accessToken, igUserId } = input;
  if (!accessToken || typeof accessToken !== "string") {
    throw new InstagramPublishError("token_tidak_ada", "Token Instagram tidak tersedia. Hubungkan ulang akun Instagram di ContentPlanz.", null, null, false);
  }
  if (!igUserId || typeof igUserId !== "string") {
    throw new InstagramPublishError("ig_user_id_tidak_ada", "ID akun Instagram Business tidak tersedia. Hubungkan ulang akun Instagram di ContentPlanz.", null, null, false);
  }
  if (!["IMAGE", "REELS", "VIDEO", "CAROUSEL"].includes(input.mediaType)) {
    throw new InstagramPublishError("media_type_tidak_valid", "Jenis media harus IMAGE, REELS, VIDEO, atau CAROUSEL.", null, null, false);
  }
  if (input.caption && input.caption.length > MAX_CAPTION_LENGTH) {
    throw new InstagramPublishError("caption_terlalu_panjang", "Caption melebihi 2200 karakter. Pendekkan caption, lalu coba lagi.", null, null, false);
  }
  if (input.coverUrl && !isPublicHttpsUrl(input.coverUrl)) {
    throw new InstagramPublishError("url_media_tidak_publik", "URL sampul harus HTTPS publik dan tetap bisa diakses selama Meta memproses.", null, null, false);
  }

  if (input.resumeContainerId) {
    return publishContainer(igUserId, input.resumeContainerId, accessToken, input.mediaType);
  }

  if (input.mediaType === "CAROUSEL") {
    const urls = input.carouselUrls || [];
    if (urls.length < 2 || urls.length > 10) {
      throw new InstagramPublishError("carousel_tidak_valid", "Carousel Instagram butuh 2 sampai 10 media URL publik.", null, null, false);
    }
    const childIds = [];
    for (const url of urls) {
      if (!isPublicHttpsUrl(url)) {
        throw new InstagramPublishError("media_butuh_url_publik", "Setiap media carousel harus URL HTTPS publik yang bisa diunduh Meta.", null, null, false);
      }
      const params = { is_carousel_item: "true" };
      if (looksLikeVideoUrl(url)) {
        params.media_type = "VIDEO";
        params.video_url = url;
      } else {
        params.image_url = url;
      }
      const child = await graphPost("/" + igUserId + "/media", params, accessToken);
      if (!child.id) {
        throw new InstagramPublishError("container_gagal_dibuat", "Meta tidak mengembalikan id container anak carousel.");
      }
      await pollContainerStatus(child.id, accessToken);
      childIds.push(child.id);
    }
    const parentParams = { media_type: "CAROUSEL", children: childIds.join(",") };
    if (input.caption) parentParams.caption = input.caption;
    const parent = await graphPost("/" + igUserId + "/media", parentParams, accessToken);
    if (!parent.id) {
      throw new InstagramPublishError("container_gagal_dibuat", "Meta tidak mengembalikan id container carousel.");
    }
    return publishContainer(igUserId, parent.id, accessToken, "CAROUSEL");
  }

  const params = {};
  if (input.caption) params.caption = input.caption;
  if (input.coverUrl) params.cover_url = input.coverUrl;

  if (input.mediaType === "IMAGE") {
    if (!isPublicHttpsUrl(input.imageUrl)) {
      throw new InstagramPublishError("media_butuh_url_publik", "Gambar Instagram butuh URL publik (HTTPS) karena Meta yang mengunduh gambar itu. Unggah gambar ke hosting publik dulu, lalu coba lagi.", null, null, false);
    }
    params.image_url = input.imageUrl;
    const data = await graphPost("/" + igUserId + "/media", params, accessToken);
    if (!data.id) throw new InstagramPublishError("container_gagal_dibuat", "Meta tidak mengembalikan id container untuk gambar ini.");
    return publishContainer(igUserId, data.id, accessToken, "IMAGE");
  }

  params.media_type = input.mediaType === "REELS" ? "REELS" : "VIDEO";
  if (input.videoUrl) {
    if (!isPublicHttpsUrl(input.videoUrl)) {
      throw new InstagramPublishError("url_media_tidak_publik", "URL video harus HTTPS publik dan tetap bisa diakses selama Meta memproses. Tautan Drive privat tidak bisa dipakai sebagai URL video.", null, null, false);
    }
    params.video_url = input.videoUrl;
    const data = await graphPost("/" + igUserId + "/media", params, accessToken);
    if (!data.id) throw new InstagramPublishError("container_gagal_dibuat", "Meta tidak mengembalikan id container untuk video ini.");
    return publishContainer(igUserId, data.id, accessToken, input.mediaType);
  }

  // Jalur resumable: byte dari sumber yang bisa dibaca server.
  let source = input.videoSource || null;
  if (!source && input.videoBytes) {
    const bytes = input.videoBytes instanceof Uint8Array
      ? input.videoBytes
      : new Uint8Array(input.videoBytes);
    source = bytesSource(bytes);
  }
  if (!source && input.sourceUrl) {
    if (!isPublicUrl(input.sourceUrl) || isDriveUrl(input.sourceUrl)) {
      throw new InstagramPublishError("sumber_video_drive_tidak_tersedia", "Video Drive privat tidak bisa dibaca Worker (tanpa kredensial Drive). Pakai URL video publik atau unggah ke hosting publik dulu.", null, null, false);
    }
    try {
      source = await openByteSource(input.sourceUrl);
    } catch (e) {
      throw new InstagramPublishError("sumber_tidak_bisa_diunduh", "File video sumber tidak bisa diunduh dari server: " + truncate(e.message, 200));
    }
  }
  if (!source) {
    throw new InstagramPublishError("media_butuh_url_publik", "Video butuh URL video publik atau file video untuk upload resumable.", null, null, false);
  }
  let total = source.size;
  if (total === null || total === undefined) {
    const bytes = await source.readAllCapped(MAX_RESUMABLE_BYTES).catch((e) => {
      throw new InstagramPublishError("sumber_terlalu_besar", e.message, null, null, false);
    });
    total = bytes.length;
    source = bytesSource(bytes, source.mimeType);
  }
  if (!total || total > MAX_RESUMABLE_BYTES) {
    throw new InstagramPublishError("sumber_terlalu_besar", "Ukuran video tidak valid atau melebihi batas jalur resumable Worker.", null, null, false);
  }
  params.upload_type = "resumable";
  const data = await graphPost("/" + igUserId + "/media", params, accessToken);
  if (!data.id) throw new InstagramPublishError("container_gagal_dibuat", "Meta tidak mengembalikan id container untuk upload resumable ini.");
  if (!data.uri) {
    throw new InstagramPublishError("resumable_tanpa_uri", "Meta membuat container resumable tanpa alamat upload. Coba lagi, atau pakai URL video publik.", null, data.id);
  }
  try {
    await uploadResumableSource(data.uri, source, total, accessToken);
  } catch (e) {
    if (e instanceof InstagramPublishError) e.containerId = e.containerId || data.id;
    throw e;
  }
  return publishContainer(igUserId, data.id, accessToken, input.mediaType);
}

/** Wrapper baris contents -> hasil seragam dispatcher. */
export async function publishInstagram(ctx, post, { conn, accessToken }) {
  if (post.platform_post_id) {
    return { ok: false, reason: "already_published", detail: "Konten ini sudah punya platform_post_id.", retryable: false, skipped: true, platformPostId: post.platform_post_id };
  }
  const igUserId = String((conn && conn.platform_user_id) || "");
  if (!igUserId) {
    return { ok: false, reason: "ig_user_id_tidak_ada", detail: "ID akun Instagram Business tidak tersedia. Hubungkan ulang akun Instagram.", retryable: false };
  }
  const caption = String(post.caption || "");
  const videoUrl = String(post.video_url || "").trim();
  const thumbnailUrl = String(post.thumbnail_url || "").trim();
  const carouselUrls = parseCarouselUrls(post);
  const resumeMatch = String(post.publish_error || "").match(/ig_container_id=([A-Za-z0-9_-]+)/);
  let input;
  if (resumeMatch) {
    input = { accessToken, igUserId, caption, mediaType: videoUrl ? "REELS" : "IMAGE", resumeContainerId: resumeMatch[1] };
  } else if (carouselUrls.length >= 2) {
    input = { accessToken, igUserId, caption, mediaType: "CAROUSEL", carouselUrls };
  } else if (!videoUrl) {
    input = { accessToken, igUserId, caption, mediaType: "IMAGE", imageUrl: thumbnailUrl };
  } else if (isPublicHttpsUrl(videoUrl)) {
    input = {
      accessToken, igUserId, caption, mediaType: "REELS", videoUrl,
      ...(isPublicHttpsUrl(thumbnailUrl) ? { coverUrl: thumbnailUrl } : {}),
    };
  } else if (isDriveUrl(videoUrl)) {
    // Drive privat: byte lewat jembatan GAS, upload resumable Meta.
    const fileId = parseDriveFileId(videoUrl);
    if (!fileId) {
      return { ok: false, reason: "video_url_tidak_valid", detail: "video_url Instagram tautan Drive tanpa id file yang bisa dibaca.", retryable: false };
    }
    try {
      const src = await fetchDriveSource(ctx.env, fileId, {
        fetchImpl: ctx.fetchImpl,
      });
      const videoSource = src.downloadUrl
        ? await openByteSource(src.downloadUrl, {
            headers: src.accessToken
              ? { Authorization: `Bearer ${src.accessToken}` }
              : {},
          })
        : bytesSource(decodeBase64(src.base64), src.mimeType);
      input = {
        accessToken, igUserId, caption, mediaType: "REELS", videoSource,
        ...(isPublicHttpsUrl(thumbnailUrl) ? { coverUrl: thumbnailUrl } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        reason: "gagal_mengambil_video_dari_drive",
        detail: truncate(e.message, 400),
        retryable: true,
      };
    }
  } else if (isPublicUrl(videoUrl)) {
    // URL publik non-HTTPS: Meta tidak bisa mengunduhnya sebagai
    // video_url, tapi server bisa mengambil byte-nya untuk resumable.
    input = {
      accessToken, igUserId, caption, mediaType: "REELS", sourceUrl: videoUrl,
      ...(isPublicHttpsUrl(thumbnailUrl) ? { coverUrl: thumbnailUrl } : {}),
    };
  } else {
    return { ok: false, reason: "video_url_tidak_valid", detail: "video_url Instagram tidak valid.", retryable: false };
  }
  try {
    const out = await publishInstagramPost(input);
    return { ok: true, platformPostId: out.platformPostId, publishedUrl: out.permalink || "", permalink: out.permalink || null, conn_id: conn && conn.conn_id };
  } catch (e) {
    return {
      ok: false,
      reason: e.code || "gagal_publish_instagram",
      detail: truncate(e.message, 400),
      retryable: e.retryable !== false,
    };
  }
}
