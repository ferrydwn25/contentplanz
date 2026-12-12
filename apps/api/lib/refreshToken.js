/**
 * ContentPlan — lib/refreshToken.js
 *
 * Refresh token OAuth YouTube (Google) — diekstrak dari ensureFreshToken()
 * di api/social-sync.js (cabang YouTube saja, 4 Des 2026) supaya bisa dipakai
 * ulang oleh api/cron-publish.js (dispatcher auto-publish) tanpa menarik
 * seluruh logika social-sync.
 *
 * Cabang platform lain (TikTok / Threads / Instagram) TETAP di
 * api/social-sync.js untuk sekarang — file ini khusus YouTube.
 *
 * Dua cacat versi lama yang diperbaiki di sini:
 *   (a) expires_at TIDAK PERNAH dicek — refresh selalu dipanggil di setiap
 *       request social-sync meski token masih berlaku. Sekarang: token yang
 *       masih berlaku (> 5 menit sebelum kedaluwarsa) langsung dipakai tanpa
 *       refresh. Bila expires_at tidak ada, tetap refresh (perilaku lama)
 *       karena keabsahan token tidak bisa dipastikan.
 *   (b) penyimpanan token baru via save_oauth_connection dulu fire-and-
 *       forget (.catch + console.error saja) — token baru bisa hilang tanpa
 *       ada yang tahu. Sekarang: penyimpanan di-AWAIT dan kegagalannya
 *       DILEMPAR sebagai Error, supaya pemanggil (mis. cron-publish) tahu
 *       token belum tersimpan dan tidak menandai publish sebagai berhasil
 *       dengan token yang tidak persisten.
 *
 * Modul ESM mandiri (tanpa dependensi pada state frontend maupun
 * social-sync.js) — hanya butuh fetch global + env GOOGLE_CLIENT_ID /
 * GOOGLE_CLIENT_SECRET + URL GAS + GAS_API_SECRET dari pemanggil.
 */

/* Batas aman: token dianggap perlu refresh bila kedaluwarsa dalam 5 menit. */
const YOUTUBE_REFRESH_MARGIN_MS = 5 * 60 * 1000;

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

/**
 * True bila token koneksi ini sudah (atau hampir) kedaluwarsa dan perlu
 * refresh. Tanpa expires_at yang valid -> true (tidak bisa dipastikan
 * masih berlaku, jadi refresh seperti perilaku lama).
 */
export function isTokenExpiring(conn, marginMs = YOUTUBE_REFRESH_MARGIN_MS) {
  const expiresAt = conn && conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
  if (!expiresAt) return true;
  return expiresAt - Date.now() < marginMs;
}

/**
 * Simpan koneksi OAuth yang diperbarui ke GAS. Di-AWAIT oleh pemanggil —
 * kegagalan (HTTP tidak OK / respons success:false / network error)
 * dilempar sebagai Error, bukan ditelan.
 */
export async function saveRefreshedConnection(conn, gasUrl, apiSecret) {
  const r = await fetchWithTimeout(gasUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: apiSecret,
      action: "save_oauth_connection",
      payload: { ...conn }
    })
  }, 3000);
  let j = {};
  try { j = await r.json(); } catch (e) { j = {}; }
  if (!r.ok || j.success === false) {
    throw new Error(
      "Gagal menyimpan token YouTube yang diperbarui ke GAS: " +
      (j.error || ("HTTP " + r.status))
    );
  }
  return j;
}

/**
 * Refresh access token YouTube bila perlu, lalu simpan ke GAS.
 *
 * @param {object} conn — baris koneksi OAuth dari GAS (platform "YouTube",
 *   access_token, refresh_token, expires_at bila ada; dimutasi in-place
 *   seperti ensureFreshToken lama: access_token / expires_at diperbarui).
 * @param {string} gasUrl — process.env.GAS_WEB_APP_URL.
 * @param {string} apiSecret — process.env.GAS_API_SECRET.
 * @returns {Promise<string>} access_token yang masih berlaku.
 * @throws bila refresh_token tidak ada, kredensial Google belum diatur,
 *   Google menolak refresh, atau penyimpanan token baru ke GAS gagal.
 */
export async function refreshYouTubeToken(conn, gasUrl, apiSecret) {
  if (!conn || conn.platform !== "YouTube") return conn ? conn.access_token : "";
  if (!conn.refresh_token) {
    throw new Error("YouTube: tidak ada refresh_token untuk " + (conn.username || "koneksi ini"));
  }
  /* (a) Token masih berlaku -> jangan refresh. */
  if (!isTokenExpiring(conn)) return conn.access_token;
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
    throw new Error("YouTube: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET belum diatur di Vercel");
  }

  const r = await fetchWithTimeout("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: conn.refresh_token,
      grant_type: "refresh_token"
    })
  }, 3500);
  const j = await r.json();
  if (!j.access_token) {
    const detail = (j.error_description || j.error || ("HTTP " + r.status));
    throw new Error("YouTube: refresh token ditolak Google (" + detail + ")");
  }
  conn.access_token = j.access_token;
  /* Simpan expires_at baru bila Google mengembalikannya (YouTube: 3600 dtk),
   * supaya pemanggilan berikutnya bisa melewati refresh bila masih berlaku. */
  if (j.expires_in) conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();

  /* (b) Penyimpanan di-AWAIT; gagal -> lempar, jangan lanjut seolah sukses. */
  await saveRefreshedConnection(conn, gasUrl, apiSecret);
  return conn.access_token;
}

/**
 * Pengganti ensureFreshToken() khusus YouTube — nama yang sama dengan
 * fungsi lama supaya api/cron-publish.js bisa memanggilnya tanpa
 * mempelajari API baru. Untuk platform lain, pemanggil tetap memakai
 * ensureFreshToken di api/social-sync.js.
 */
export async function ensureFreshToken(conn, gasUrl, apiSecret) {
  return refreshYouTubeToken(conn, gasUrl, apiSecret);
}

export default ensureFreshToken;
