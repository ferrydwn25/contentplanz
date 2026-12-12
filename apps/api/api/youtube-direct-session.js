/**
 * UPLOAD LANGSUNG YOUTUBE — SESI (9 Des 2026)
 *
 * POST /api/youtube-direct-session
 *
 * Jalur upload video BESAR (>100 MB) langsung dari dashboard, TANPA
 * worker GitHub Actions dan TANPA file lewat Vercel:
 *   1. Endpoint ini (server) memvalidasi sesi, me-resolve koneksi
 *      YouTube (multi-channel, sama seperti pre-check /api/publish),
 *      menyegarkan access token bila perlu, lalu membuka sesi resumable
 *      upload YouTube via initiateYouTubeUpload() dari
 *      lib/youtubePublish.js.
 *   2. Browser menerima HANYA session URL, lalu PUT chunk 8 MB
 *      langsung ke googleapis.com (tanpa header Authorization —
 *      session URI sendiri yang mengotorisasi, pola yang sama dengan
 *      "Opsi C" upload Drive di composer.js).
 *   3. Chunk terakhir -> YouTube mengembalikan id video -> browser
 *      memanggil /api/youtube-direct-complete untuk menandai Published.
 *
 * Access token TIDAK PERNAH dikirim ke frontend. File video TIDAK
 * PERNAH lewat fungsi Vercel ini (hanya metadata + session URI).
 *
 * Body: { session_token, brand_name, youtube_conn_id (opsional),
 *   content_id, title, description, privacyStatus, made_for_kids,
 *   file_name, file_size, mime_type, platform_post_id (opsional) }
 * Sukses: { success: true, session_url, channel }
 * Gagal:  { success: false, status: "Failed", error, publish_error }
 *   - youtube_conn_id_tidak_dikenal: conn_id tidak ada di daftar
 *     koneksi — JANGAN diam-diam memakai channel lain.
 *   - tanpa conn_id: koneksi pertama brand|youtube (jalur lama).
 */

import { ensureFreshToken } from "../lib/refreshToken.js";
import {
  fetchYouTubeTokens,
  initiateYouTubeUpload
} from "../lib/youtubePublish.js";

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
  const gasRes = await fetch(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "follow"
  });
  const text = await gasRes.text();
  try {
    return { status: gasRes.ok ? 200 : 502, data: JSON.parse(text) };
  } catch (e) {
    return { status: 502, data: { success: false, error: "GAS mengembalikan respons bukan JSON." } };
  }
}

/* Validasi session_token ke GAS, server-ke-server (pola gas-proxy.js,
 * sama persis seperti api/publish.js). */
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
  if (!(await isSessionValid(GAS_URL, API_SECRET, body.session_token))) {
    return res.status(401).json({ success: false, error: "sesi_tidak_valid" });
  }

  const brandName = String(body.brand_name || "").trim();
  const contentId = String(body.content_id || "").trim();
  const fileSize = Number(body.file_size || 0);
  if (!brandName) return fail(res, "brand_kosong");
  if (!contentId) return fail(res, "content_id_wajib_untuk_youtube");
  if (!fileSize || !isFinite(fileSize) || fileSize <= 0) {
    return fail(res, "file_size_tidak_valid", {
      publish_error: "Ukuran file video tidak valid (file_size harus > 0)."
    });
  }
  /* Idempotensi: postingan yang sudah punya id video jangan dibuka
   * sesi baru — cegah video duplikat di channel. */
  if (String(body.platform_post_id || "").trim()) {
    return fail(res, "already_published", {
      publish_error: "Konten ini sudah terbit (sudah punya platform_post_id)."
    });
  }

  /* 2. Ambil koneksi OAuth (2 percobaan, jeda 2 detik — cerminan
   * publishYouTubeNow di lib/youtubePublish.js). */
  let tokens = null;
  for (let attempt = 0; attempt < 2 && !tokens; attempt++) {
    try {
      tokens = await fetchYouTubeTokens(GAS_URL, API_SECRET);
    } catch (e) {
      console.error(`youtube-direct-session token fetch gagal (percobaan ${attempt + 1}/2):`, e.message);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2000));
    }
  }
  if (!tokens) {
    return fail(res, "token_fetch_failed", {
      publish_error: "Daftar koneksi OAuth tidak bisa diambil dari GAS.",
      retryable: true
    });
  }

  /* 3. Resolve koneksi YouTube — pre-check yang sama persis seperti
   * /api/publish: conn_id tidak dikenal -> gagal jelas, JANGAN
   * diam-diam memakai channel lain; tanpa conn_id -> koneksi pertama
   * brand|youtube. */
  const requestedConnId = String(body.youtube_conn_id || "").trim();
  let conn = null;
  if (requestedConnId) {
    conn = (tokens.byConnId && tokens.byConnId.get(requestedConnId)) || null;
    if (!conn) {
      return fail(res, "youtube_conn_id_tidak_dikenal", {
        publish_error: `Channel YouTube yang dipilih (conn_id ${requestedConnId}) tidak ditemukan untuk brand ${brandName}. Pilih ulang channel di composer lalu simpan lagi.`
      });
    }
  } else {
    const key = brandName.toLowerCase() + "|youtube";
    conn = tokens.byKey.get(key) || null;
    if (!conn) {
      return fail(res, "koneksi_youtube_tidak_ditemukan", {
        publish_error: `Tidak ada koneksi YouTube untuk brand ${brandName}. Hubungkan dulu di Pengaturan.`,
        retryable: true
      });
    }
  }

  /* 4. Access token segar — jalur yang SAMA dengan publishYouTubeNow
   * (lib/refreshToken.js: refresh bila kedaluwarsa < 5 menit). */
  let accessToken;
  try {
    accessToken = await ensureFreshToken(conn, GAS_URL, API_SECRET);
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/invalid_grant/i.test(msg)) {
      return fail(res, "token_dicabut", {
        publish_error: "Token YouTube dicabut / tidak berlaku lagi. Hubungkan ulang akun YouTube di Pengaturan. (" + msg.slice(0, 200) + ")"
      });
    }
    return fail(res, "token_refresh_gagal", {
      publish_error: "Gagal menyegarkan token YouTube: " + msg.slice(0, 300),
      retryable: true
    });
  }
  if (!accessToken) {
    return fail(res, "token_refresh_gagal", {
      publish_error: "ensureFreshToken tidak mengembalikan access token.",
      retryable: true
    });
  }

  /* 5. Buka sesi resumable upload YouTube (metadata dari body —
   * judul/deskripsi/privasi sama seperti jalur /api/publish). */
  const caption = String(body.description || "");
  const title = (String(body.title || "").trim() || firstLine(caption) || "Video").slice(0, 100);
  const description = caption.slice(0, 5000);
  const privacyRaw = String(body.privacyStatus || "").toLowerCase();
  const privacyStatus = ["private", "unlisted", "public"].includes(privacyRaw) ? privacyRaw : "private";
  const madeForKids = body.made_for_kids === true || body.made_for_kids === "true";
  const mimeType = String(body.mime_type || "").trim() || "video/mp4";

  const init = await initiateYouTubeUpload(
    accessToken,
    { title, description, tags: [], privacyStatus, madeForKids },
    mimeType,
    fileSize
  );
  if (!init.ok) {
    return fail(res, init.reason || "gagal_memulai_upload_youtube", {
      publish_error: (init.reason || "gagal_memulai_upload_youtube") + (init.detail ? ": " + init.detail : ""),
      retryable: !!init.retryable
    });
  }

  /* 6. Kembalikan HANYA session URL (+ nama channel untuk tampilan).
   * Access token TIDAK PERNAH dikirim ke frontend. */
  return res.status(200).json({
    success: true,
    session_url: init.sessionUri,
    channel: conn.username || conn.platform_user_id || ""
  });
}
