/**
 * Refresh token OAuth per platform untuk Worker (Fase 2 migrasi).
 *
 * Port dari:
 * - apps/api/lib/refreshToken.js (YouTube/Google: refresh bila
 *   expires_at < 5 menit, tanpa expires_at = refresh, penyimpanan
 *   token baru di-AWAIT dan kegagalannya dilempar).
 * - refreshConnection() di apps/api/api/publish.js (TikTok, Threads,
 *   Instagram: kegagalan refresh tidak menggagalkan publish, token
 *   tersimpan tetap dicoba dan error asli platform yang dilaporkan).
 *
 * Beda dari versi lama: token dibaca/ditulis lewat lib/tokens.js
 * (oauth_connections + oauth_tokens di Supabase), bukan GAS.
 * Env yang dipakai (nama saja): GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 * TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET. Refresh Instagram
 * memakai access_token long-lived itu sendiri (ig_refresh_token).
 * Token tidak pernah masuk log/pesan error.
 */
import { fetchWithTimeout } from "../lib/util.js";
import { readToken, resolveConnection, saveToken } from "../lib/tokens.js";

/** Nama platform kanonis seperti yang disimpan oauth_connections lama. */
export function canonicalPlatform(platform) {
  const p = String(platform || "").trim().toLowerCase();
  if (p === "youtube") return "YouTube";
  if (p === "tiktok") return "TikTok";
  if (p === "instagram" || p === "meta") return "Instagram";
  if (p === "threads") return "Threads";
  return String(platform || "").trim();
}

/**
 * Resolusi koneksi publish: conn_id eksplisit (tak dikenal = gagal
 * tegas dari resolveConnection), selain itu koneksi tunggal
 * brand+platform. Nama platform dicoba kanonis dulu ("YouTube"),
 * lalu huruf kecil ("youtube") karena baris lama tidak konsisten
 * kapitalisasinya; fallback ini TIDAK berlaku untuk conn_id eksplisit
 * dan tidak pernah memilih channel lain bila ambigu.
 */
export async function resolvePublishConnection(db, { connId, brand, platform }) {
  const canonical = canonicalPlatform(platform);
  if (connId) {
    return resolveConnection(db, { connId, brand, platform: canonical });
  }
  try {
    return await resolveConnection(db, { brand, platform: canonical });
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (msg.startsWith("koneksi_tidak_ada") && canonical !== canonical.toLowerCase()) {
      return resolveConnection(db, { brand, platform: canonical.toLowerCase() });
    }
    throw err;
  }
}

/** True bila token kedaluwarsa dalam margin, atau expires_at tidak ada. */
export function isTokenExpiring(token, marginMs = 5 * 60 * 1000) {
  const expiresAt =
    token && token.expires_at ? new Date(token.expires_at).getTime() : 0;
  if (!expiresAt || Number.isNaN(expiresAt)) return true;
  return expiresAt - Date.now() < marginMs;
}

function tokenError(code, message, retryable = true) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.retryable = retryable;
  return err;
}

async function refreshYouTube(ctx, conn, token) {
  if (!token.refresh_token) {
    throw tokenError(
      "token_dicabut",
      `tidak ada refresh_token YouTube untuk ${conn.username || conn.conn_id}, hubungkan ulang akun YouTube.`,
      false
    );
  }
  if (!isTokenExpiring(token)) return token.access_token;
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET } = ctx.env || {};
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    throw tokenError(
      "token_refresh_gagal",
      "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET belum diisi di env Worker."
    );
  }
  const res = await fetchWithTimeout(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        refresh_token: token.refresh_token,
        grant_type: "refresh_token",
      }),
    },
    15000
  );
  const j = await res.json().catch(() => ({}));
  if (!j.access_token) {
    const detail = j.error_description || j.error || `HTTP ${res.status}`;
    const code = /invalid_grant/i.test(String(j.error || detail))
      ? "token_dicabut"
      : "token_refresh_gagal";
    throw tokenError(
      code,
      `refresh token YouTube ditolak Google (${detail}).`,
      code !== "token_dicabut"
    );
  }
  const next = {
    ...token,
    access_token: j.access_token,
    expires_at: j.expires_in
      ? new Date(Date.now() + j.expires_in * 1000).toISOString()
      : token.expires_at,
  };
  // Penyimpanan di-AWAIT; gagal = lempar (perilaku refreshToken.js lama),
  // supaya publish tidak jalan dengan token yang tidak persisten.
  await saveToken(ctx.db, conn, next);
  return next.access_token;
}

async function refreshTikTok(ctx, conn, token) {
  const { TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET } = ctx.env || {};
  if (!token.refresh_token || !TIKTOK_CLIENT_KEY || !TIKTOK_CLIENT_SECRET) {
    return token.access_token;
  }
  // Versi lama selalu refresh TikTok bila bisa (access token 24 jam,
  // refresh token berotasi). Kegagalan refresh memakai token tersimpan,
  // TAPI token hasil rotasi wajib tersimpan: bila save gagal, lempar,
  // karena refresh_token lama sudah tidak berlaku lagi.
  try {
    const res = await fetchWithTimeout(
      "https://open.tiktokapis.com/v2/oauth/token/",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_key: TIKTOK_CLIENT_KEY,
          client_secret: TIKTOK_CLIENT_SECRET,
          grant_type: "refresh_token",
          refresh_token: token.refresh_token,
        }),
      },
      15000
    );
    const j = await res.json().catch(() => ({}));
    if (!j.access_token) return token.access_token;
    const next = {
      ...token,
      access_token: j.access_token,
      refresh_token: j.refresh_token || token.refresh_token,
      expires_at: j.expires_in
        ? new Date(Date.now() + j.expires_in * 1000).toISOString()
        : token.expires_at,
    };
    await saveToken(ctx.db, conn, next);
    return next.access_token;
  } catch (err) {
    if (err && err.code) throw err;
    // Jaringan gagal sebelum rotasi terkonfirmasi: token lama dicoba.
    if (String((err && err.message) || "").startsWith("supabase_")) throw err;
    return token.access_token;
  }
}

async function refreshThreads(ctx, conn, token) {
  if (!token.access_token) return token.access_token;
  const needsRefresh = isTokenExpiring(token, 7 * 24 * 3600 * 1000);
  if (!needsRefresh) return token.access_token;
  try {
    const res = await fetchWithTimeout(
      "https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=" +
        encodeURIComponent(token.access_token),
      {},
      15000
    );
    const j = await res.json().catch(() => ({}));
    if (!j.access_token) return token.access_token;
    const next = {
      ...token,
      access_token: j.access_token,
      expires_at: j.expires_in
        ? new Date(Date.now() + j.expires_in * 1000).toISOString()
        : token.expires_at,
    };
    await saveToken(ctx.db, conn, next).catch(() => {});
    return next.access_token;
  } catch {
    return token.access_token;
  }
}

async function refreshInstagram(ctx, conn, token) {
  if (!token.access_token) return token.access_token;
  // Instagram Login: long-lived token di-refresh dengan dirinya
  // sendiri (ig_refresh_token), hanya bila dekat kedaluwarsa —
  // pola sama seperti Threads. Kegagalan tidak menggagalkan publish.
  const needsRefresh = isTokenExpiring(token, 7 * 24 * 3600 * 1000);
  if (!needsRefresh) return token.access_token;
  try {
    const res = await fetchWithTimeout(
      "https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=" +
        encodeURIComponent(token.access_token),
      {},
      15000
    );
    const j = await res.json().catch(() => ({}));
    if (!j.access_token) return token.access_token;
    const next = {
      ...token,
      access_token: j.access_token,
      expires_at: j.expires_in
        ? new Date(Date.now() + j.expires_in * 1000).toISOString()
        : token.expires_at,
    };
    await saveToken(ctx.db, conn, next).catch(() => {});
    return next.access_token;
  } catch {
    return token.access_token;
  }
}

/**
 * Access token segar untuk satu koneksi. Membaca oauth_tokens,
 * me-refresh per platform bila perlu, menyimpan token baru.
 * Melempar Error berkode (token_tidak_ada / token_dicabut /
 * token_refresh_gagal) bila tidak ada token yang bisa dipakai.
 */
export async function ensureAccessToken(ctx, conn) {
  if (!conn || !conn.conn_id) {
    throw tokenError("koneksi_tidak_ada", "koneksi OAuth tidak ditemukan.", false);
  }
  const token = await readToken(ctx.db, conn.conn_id);
  if (!token || (!token.access_token && !token.refresh_token)) {
    throw tokenError(
      "token_tidak_ada",
      `token ${canonicalPlatform(conn.platform)} untuk brand ${conn.brand_name} tidak tersedia, hubungkan ulang akunnya.`,
      false
    );
  }
  const platform = canonicalPlatform(conn.platform);
  let accessToken;
  if (platform === "YouTube") accessToken = await refreshYouTube(ctx, conn, token);
  else if (platform === "TikTok") accessToken = await refreshTikTok(ctx, conn, token);
  else if (platform === "Threads") accessToken = await refreshThreads(ctx, conn, token);
  else if (platform === "Instagram") accessToken = await refreshInstagram(ctx, conn, token);
  else accessToken = token.access_token;
  if (!accessToken) {
    throw tokenError(
      "token_tidak_ada",
      `access token ${platform} kosong, hubungkan ulang akunnya.`,
      false
    );
  }
  return accessToken;
}
