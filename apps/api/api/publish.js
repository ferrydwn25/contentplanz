/**
 * PUBLISH MANUAL (/api/publish) - ContentPlan
 *
 * Tombol "Terbitkan Sekarang" di dashboard: menerbitkan SATU postingan
 * tersimpan ke YouTube / TikTok / Instagram / Threads secara langsung,
 * tanpa menunggu cron.
 *
 * Prinsip:
 * - Endpoint ini TIDAK menggantikan cron-publish.js (dispatcher YouTube)
 *   - untuk YouTube ia memakai ulang publishYouTubeNow() dari
 *     lib/youtubePublish.js yang sama persis dengan yang dipakai cron.
 * - TIDAK ADA perubahan GAS di v1: postingan dikirim frontend sebagai
 *   payload lengkap (inline), token diambil server-ke-server dari GAS
 *   (oauth_tokens), dan hasil ditandai lewat mark_publish_result yang
 *   sudah ada.
 * - WAJIB session_token yang valid (divalidasi ke GAS seperti
 *   gas-proxy.js). Endpoint ini TIDAK meniru pola social-sync.js yang
 *   tanpa cek sesi.
 * - status "Published" HANYA bila platform mengembalikan ID postingan.
 *   Video YouTube >100 MB -> "Queued" (worker yang mengerjakan).
 *   TikTok yang masih diproses -> "Processing" + publishId, bukan Published.
 */

import { publishThreadsPost } from "../lib/threadsPublish.js";
import { publishTikTokVideo } from "../lib/tiktokPublish.js";
import { publishInstagramPost } from "../lib/instagramPublish.js";
import {
  publishYouTubeNow,
  parseDriveFileId,
  markPublishResult,
  resolveYouTubeSource
} from "../lib/youtubePublish.js";

const ALLOWED_PLATFORMS = ["YouTube", "TikTok", "Instagram", "Threads"];

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

async function forwardToGas(GAS_URL, body) {
  /* Timeout 15 dtk: fetch mentah tanpa timeout membuat /api/publish
   * menggantung selamanya saat GAS cold start (9 Des 00:08 WIB:
   * 6x klik Terbitkan diam-diam gagal, baris sheet tak tersentuh)
   * — frontend tidak menampilkan apa-apa. Dengan timeout, GAS yang
   * lambat menghasilkan error jelas yang bisa di-toast + di-retry
   * saat GAS hangat. */
  const gasRes = await fetchWithTimeout(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "follow"
  }, 15000);
  const text = await gasRes.text();
  try {
    return { status: gasRes.ok ? 200 : 502, data: JSON.parse(text) };
  } catch (e) {
    return { status: 502, data: { success: false, error: "GAS mengembalikan respons bukan JSON." } };
  }
}

/* Validasi session_token ke GAS, server-ke-server (pola gas-proxy.js). */
async function isSessionValid(GAS_URL, API_SECRET, sessionToken) {
  if (!sessionToken || typeof sessionToken !== "string") return false;
  try {
    const { data } = await forwardToGas(GAS_URL, {
      action: "validate_session",
      session_token: sessionToken,
      secret: API_SECRET
    });
    return !!(data && data.success === true);
  } catch (e) {
    /* Timeout GAS (AbortError) bukan sesi tidak valid: lempar lagi
     * supaya handler mengembalikan error jelas via fail(), bukan 401. */
    if (e && e.name === "AbortError") throw new Error("gas_timeout");
    return false;
  }
}

async function fetchConnections(GAS_URL, API_SECRET) {
  const res = await fetchWithTimeout(
    `${GAS_URL}?api=oauth_tokens&secret=${encodeURIComponent(API_SECRET)}`,
    { redirect: "follow" },
    6000
  );
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.success === false || !Array.isArray(data.connections)) {
    throw new Error("gagal_membaca_koneksi_oauth");
  }
  return data.connections;
}

async function saveConnection(GAS_URL, API_SECRET, conn) {
  try {
    await fetchWithTimeout(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: API_SECRET, action: "save_oauth_connection", payload: { ...conn } })
    }, 3000);
  } catch (e) {
    console.error("publish: gagal menyimpan token hasil refresh:", e.message);
  }
}

/**
 * Segarkan token koneksi bila perlu (cabang TikTok / Threads / Instagram
 * dari ensureFreshToken di social-sync.js). YouTube tidak ditangani di
 * sini - publishYouTubeNow memakai lib/refreshToken.js sendiri.
 * Kegagalan refresh TIDAK menggagalkan publish: token tersimpan tetap
 * dicoba, dan bila platform menolak, error asli platform yang dilaporkan.
 */
async function refreshConnection(conn, GAS_URL, API_SECRET) {
  try {
    if (conn.platform === "TikTok" && conn.refresh_token && process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET) {
      const r = await fetchWithTimeout("https://open.tiktokapis.com/v2/oauth/token/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_key: process.env.TIKTOK_CLIENT_KEY,
          client_secret: process.env.TIKTOK_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: conn.refresh_token
        })
      }, 3500);
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        conn.access_token = j.access_token;
        if (j.refresh_token) conn.refresh_token = j.refresh_token;
        await saveConnection(GAS_URL, API_SECRET, conn);
      }
    }

    if (conn.platform === "Threads" && conn.access_token) {
      const expiresAt = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
      const needsRefresh = !expiresAt || expiresAt - Date.now() < 7 * 24 * 3600 * 1000;
      if (needsRefresh) {
        const r = await fetchWithTimeout(
          `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(conn.access_token)}`,
          {},
          3500
        );
        const j = await r.json().catch(() => ({}));
        if (j.access_token) {
          conn.access_token = j.access_token;
          if (j.expires_in) conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
          await saveConnection(GAS_URL, API_SECRET, conn);
        }
      }
    }

    if (conn.platform === "Instagram" && conn.refresh_token && process.env.META_APP_ID && process.env.META_APP_SECRET) {
      const r = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${process.env.META_APP_ID}&client_secret=${encodeURIComponent(process.env.META_APP_SECRET)}&fb_exchange_token=${encodeURIComponent(conn.refresh_token)}`,
        {},
        3500
      );
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        conn.access_token = j.access_token;
        await saveConnection(GAS_URL, API_SECRET, conn);
      }
    }
  } catch (e) {
    console.error(`publish: refresh token ${conn.platform} gagal:`, e.message);
  }
  return conn.access_token;
}

function isPublicUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    if (host === "localhost" || host === "0.0.0.0" || host === "::1") return false;
    if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.")) return false;
    const m172 = host.match(/^172\.(\d+)\./);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function firstLine(text) {
  return String(text || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";
}

function fail(res, error, extra = {}) {
  return res.status(200).json({ success: false, status: "Failed", error, ...extra });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Metode harus POST." });
  }
  const GAS_URL = process.env.GAS_WEB_APP_URL;
  const API_SECRET = process.env.GAS_API_SECRET;
  if (!GAS_URL || !API_SECRET) {
    return res.status(500).json({ success: false, error: "Environment variables GAS_WEB_APP_URL atau GAS_API_SECRET belum diset di Vercel." });
  }

  let body = req.body || {};
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  /* 1. Sesi wajib valid. */
  let sessionOk = false;
  try {
    sessionOk = await isSessionValid(GAS_URL, API_SECRET, body.session_token);
  } catch (e) {
    if (e && e.message === "gas_timeout") {
      return fail(res, "gas_timeout", { publish_error: "Server Google (GAS) lambat merespons saat memeriksa sesi. Coba lagi sebentar lagi, biasanya berhasil setelah GAS hangat." });
    }
    return res.status(401).json({ success: false, error: "sesi_tidak_valid" });
  }
  if (!sessionOk) {
    return res.status(401).json({ success: false, error: "sesi_tidak_valid" });
  }

  const platform = String(body.platform || "");
  const brandName = String(body.brand_name || "").trim();
  if (!ALLOWED_PLATFORMS.includes(platform)) {
    return fail(res, "platform_tidak_dikenal");
  }
  if (!brandName) {
    return fail(res, "brand_kosong");
  }
  const contentId = String(body.content_id || "").trim();

  /* 2. Ambil koneksi platform + brand ini dari GAS. */
  let conns;
  try {
    conns = await fetchConnections(GAS_URL, API_SECRET);
  } catch (e) {
    return fail(res, e.message || "gagal_membaca_koneksi_oauth", { retryable: true });
  }
  /* Multi-channel YouTube (8 Des 2026): bila frontend mengirim
   * youtube_conn_id, koneksi yang dicari adalah channel itu persis.
   * Conn_id yang tidak ditemukan gagal dengan pesan jelas (bukan
   * diam-diam memakai channel lain). Tanpa conn_id: koneksi pertama
   * brand+platform seperti sebelumnya. */
  const requestedConnId = platform === "YouTube" ? String(body.youtube_conn_id || "").trim() : "";
  const conn = conns.find(
    (c) => String(c.platform || "").toLowerCase() === platform.toLowerCase() && String(c.brand_name || "").trim() === brandName
      && (!requestedConnId || String(c.conn_id || "") === requestedConnId)
  );
  if (requestedConnId && !conn) {
    return fail(res, "youtube_conn_id_tidak_dikenal", {
      publish_error: `Channel YouTube yang dipilih (conn_id ${requestedConnId}) tidak ditemukan untuk brand ${brandName}. Pilih ulang channel di composer lalu simpan lagi.`
    });
  }
  if (!conn || !conn.access_token) {
    return fail(res, "akun_belum_terhubung", {
      publish_error: `Akun ${platform} untuk brand ${brandName} belum terhubung di ContentPlanz. Hubungkan dulu di Pengaturan.`
    });
  }

  const caption = String(body.caption || "");
  const title = String(body.content_title || "").trim() || firstLine(caption) || "Video";
  const thumbnailUrl = String(body.thumbnail_url || "").trim();
  const videoUrl = String(body.video_url || "").trim();

  /* Helper penanda hasil (kecuali YouTube: publishYouTubeNow sudah menandai). */
  async function mark(status, platformPostId, publishError, nextRetryAt) {
    if (!contentId) return;
    await markPublishResult(GAS_URL, API_SECRET, {
      content_id: contentId,
      status,
      ...(platformPostId ? { platform_post_id: platformPostId } : {}),
      ...(publishError ? { publish_error: String(publishError).slice(0, 500) } : {}),
      ...(nextRetryAt ? { next_retry_at: nextRetryAt } : {})
    });
  }

  try {
    /* ============================ YOUTUBE ============================ */
    if (platform === "YouTube") {
      if (!contentId) return fail(res, "content_id_wajib_untuk_youtube");
      if (!videoUrl) return fail(res, "video_kosong");
      const result = await publishYouTubeNow(
        {
          content_id: contentId,
          brand_name: brandName,
          platform: "YouTube",
          caption,
          content_title: title,
          video_url: videoUrl,
          youtube_privacy: body.youtube_privacy || "private",
          made_for_kids: !!body.made_for_kids,
          platform_post_id: body.platform_post_id || "",
          publish_attempts: Number(body.publish_attempts || 0),
          /* Multi-channel (8 Des 2026): channel tujuan yang dipilih
           * di composer; kosong = fallback brand|youtube. */
          youtube_conn_id: requestedConnId
        },
        { gasUrl: GAS_URL, gasSecret: API_SECRET }
      );
      if (result.ok) {
        return res.status(200).json({ success: true, status: "Published", platform_post_id: result.platformPostId || null });
      }
      if (result.reason === "large_video_queued") {
        return res.status(200).json({ success: true, status: "Queued", reason: "large_video_queued", publish_error: "Video lebih dari 100 MB, masuk antrean worker dan diterbitkan di sana." });
      }
      if (result.reason === "already_published") {
        return res.status(200).json({ success: true, status: "Published", platform_post_id: result.platformPostId || null });
      }
      return fail(res, result.reason || "gagal_publish_youtube", {
        publish_error: result.reason + (result.detail ? ": " + result.detail : ""),
        retryable: !!result.retryable
      });
    }

    /* Token segar untuk Threads / TikTok / Instagram. */
    const accessToken = await refreshConnection(conn, GAS_URL, API_SECRET);
    if (!accessToken) {
      return fail(res, "token_tidak_ada", { publish_error: `Token ${platform} tidak tersedia. Hubungkan ulang akun ${platform}.` });
    }

    /* ============================ THREADS ============================ */
    if (platform === "Threads") {
      if (!caption.trim()) return fail(res, "caption_kosong");
      const imageUrl = isPublicUrl(thumbnailUrl) ? thumbnailUrl : "";
      const publicVideoUrl = isPublicUrl(videoUrl) ? videoUrl : "";
      if ((thumbnailUrl || videoUrl) && !imageUrl && !publicVideoUrl) {
        return fail(res, "media_butuh_url_publik", {
          publish_error: "Media Threads harus URL publik. Tautan Drive privat tidak bisa dipakai Threads."
        });
      }
      const out = await publishThreadsPost({ accessToken, text: caption, imageUrl: imageUrl || undefined, videoUrl: publicVideoUrl || undefined });
      await mark("Published", out.platformPostId);
      return res.status(200).json({ success: true, status: "Published", platform_post_id: out.platformPostId, permalink: out.permalink || null });
    }

    /* ============================ TIKTOK ============================= */
    if (platform === "TikTok") {
      if (!videoUrl) return fail(res, "video_kosong");
      const openId = String(conn.platform_user_id || "");
      if (!openId) return fail(res, "open_id_tidak_ada");
      let driveSource = null;
      /* Cek ID file Drive DULU: link drive.google.com/file/d/<id> adalah
       * URL http(s) sehingga isPublicUrl() menganggapnya URL publik dan
       * jalur FILE_UPLOAD tidak pernah terpakai — TikTok malah menerima
       * PULL_FROM_URL ke drive.google.com dan menolak dengan
       * url_ownership_unverified (8 Des 2026, Glimme). PULL_FROM_URL
       * hanya untuk URL publik non-Drive. */
      const driveFileId = parseDriveFileId(videoUrl);
      if (driveFileId) {
        const src = await resolveYouTubeSource(GAS_URL, API_SECRET, driveFileId);
        if (!src.ok) {
          return fail(res, src.reason || "gagal_mengambil_video_dari_drive", { publish_error: src.detail || "", retryable: !!src.retryable });
        }
        driveSource = src;
      } else if (!isPublicUrl(videoUrl)) {
        return fail(res, "video_url_tidak_valid");
      }
      const out = await publishTikTokVideo({
        accessToken,
        openId,
        title,
        /* SEMENTARA SELF_ONLY (privat): aplikasi TikTok ContentPlanz
         * belum lolos audit, TikTok menolak PUBLIC_TO_EVERYONE dengan
         * unaudited_client_can_only_post_to_private_accounts (8 Des
         * 2026). Keputusan Ferry 9 Des 00:06 WIB: terbit privat dulu
         * via API, lalu flip ke Public manual di aplikasi TikTok.
         * KEMBALIKAN ke PUBLIC_TO_EVERYONE begitu audit TikTok lolos. */
        privacyLevel: "SELF_ONLY",
        ...(driveSource
          ? { driveDownloadUrl: driveSource.downloadUrl, driveAccessToken: driveSource.accessToken, videoSize: driveSource.fileSize, videoMimeType: driveSource.mimeType }
          : { publicVideoUrl: videoUrl })
      });
      if (out.status === "Published") {
        await mark("Published", out.platformPostId);
        return res.status(200).json({ success: true, status: "Published", platform_post_id: out.platformPostId || null });
      }
      if (out.status === "Processing") {
        await mark("Retry", null, "Video masih diproses TikTok, publish_id: " + (out.publishId || ""), new Date(Date.now() + 3600 * 1000).toISOString());
        return res.status(200).json({ success: true, status: "Processing", publish_id: out.publishId || null, publish_error: "Video masih diproses TikTok." });
      }
      return fail(res, "gagal_publish_tiktok", { publish_error: out.publishError || "", retryable: !!out.retryable });
    }

    /* ============================ INSTAGRAM ========================== */
    if (platform === "Instagram") {
      const igUserId = String(conn.platform_user_id || "");
      if (!igUserId) return fail(res, "ig_user_id_tidak_ada");
      const isVideo = !!videoUrl;
      let input;
      if (!isVideo) {
        if (!isPublicUrl(thumbnailUrl)) {
          return fail(res, "media_butuh_url_publik", {
            publish_error: "Gambar Instagram butuh URL publik (HTTPS) karena Meta yang mengunduh gambar itu."
          });
        }
        input = { accessToken, igUserId, caption, mediaType: "IMAGE", imageUrl: thumbnailUrl };
      } else if (isPublicUrl(videoUrl)) {
        input = {
          accessToken, igUserId, caption, mediaType: "REELS", videoUrl,
          ...(isPublicUrl(thumbnailUrl) ? { coverUrl: thumbnailUrl } : {})
        };
      } else {
        const fileId = parseDriveFileId(videoUrl);
        if (!fileId) return fail(res, "video_url_tidak_valid");
        const src = await resolveYouTubeSource(GAS_URL, API_SECRET, fileId);
        if (!src.ok) {
          return fail(res, src.reason || "gagal_mengambil_video_dari_drive", { publish_error: src.detail || "", retryable: !!src.retryable });
        }
        input = {
          accessToken, igUserId, caption, mediaType: "REELS",
          driveDownloadUrl: src.downloadUrl,
          ...(isPublicUrl(thumbnailUrl) ? { coverUrl: thumbnailUrl } : {})
        };
      }
      const out = await publishInstagramPost(input);
      await mark("Published", out.platformPostId);
      return res.status(200).json({ success: true, status: "Published", platform_post_id: out.platformPostId, permalink: out.permalink || null });
    }

    return fail(res, "platform_tidak_dikenal");
  } catch (e) {
    const code = (e && e.code) || "";
    const message = String((e && e.message) || e || "gagal_publish");
    const retryable = !!(e && e.retryable);
    if (contentId && platform !== "YouTube") {
      await mark("Failed", null, (code ? code + ": " : "") + message.slice(0, 400));
    }
    return fail(res, code || "gagal_publish", { publish_error: message.slice(0, 500), retryable });
  }
}
