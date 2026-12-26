/**
 * OAuth connect flows + action koneksi — port apps/api/api/oauth.js
 * (Vercel) + saveOAuthConnection/getOAuthConnections/
 * removeOAuthConnection GAS ke Cloudflare Worker + Supabase.
 *
 * Alur browser (oauthHttp, GET /api/oauth, TANPA JWT — keamanan lewat
 * state tervalidasi seperti oauth.js lama):
 *   ?action=connect&platform=<Instagram|Threads|TikTok|YouTube>&brand=<brand>
 *     -> 302 ke halaman login platform.
 *   ?code=<code>&state=<state>   (callback platform)
 *     -> tukar code jadi token, ambil username ASLI dari API platform,
 *        simpan metadata ke oauth_connections (upsert per
 *        brand+platform+platform_user_id) + token ke oauth_tokens via
 *        lib/tokens.js saveToken, lalu 302 balik ke dashboard
 *        PUBLIC_BASE_URL dengan ?oauth_success=<platform> atau
 *        ?oauth_error=<pesan> (bentuk sama seperti frontend lama).
 *
 * REDIRECT URI (WAJIB didaftarkan ulang di portal tiap platform saat
 * cutover, karena origin berubah dari contentplanz.vercel.app):
 *   - Threads / TikTok / YouTube: <PUBLIC_BASE_URL>/api/oauth
 *   - Instagram (Meta Unified Login): <PUBLIC_BASE_URL>/  (root, sesuai
 *     konfigurasi Meta lama; frontend meneruskan ?code&state ke
 *     /api/oauth — lihat apps/web/js/core.js).
 * PUBLIC_BASE_URL harus origin yang melayani dashboard DAN /api
 * (rencana: https://contentplanz.cv). Bila env kosong, origin request
 * dipakai (dev workers.dev).
 *
 * Aturan warisan yang dipertahankan:
 * - Threads scope WAJIB termasuk threads_manage_insights (perbaikan
 *   8 Des 2026; tanpa itu /me/threads_insights ditolak API).
 * - Instagram pasangan META_APP_ID + META_IG_CONFIG_ID (config_id
 *   Unified Login), bukan app ID Threads.
 * - YouTube per channel: platform_user_id = channel ID, satu conn_id
 *   per channel (multi-channel Babol Global + Indo dalam satu brand).
 * - Username SELALU dari API platform, tidak pernah karangan dari
 *   brand; gagal mengambil username = connect gagal.
 * - expires_at dari expires_in ASLI tiap platform (YouTube ~1 jam,
 *   TikTok ~24 jam, Threads long-lived ~60 hari); default 60 hari
 *   hanya untuk Instagram yang tidak mengembalikan expires_in.
 * - Token tidak pernah dikembalikan ke browser / action pengguna.
 *
 * Secret hanya dari env: META_APP_ID, META_APP_SECRET,
 * META_IG_CONFIG_ID, THREADS_APP_ID, THREADS_APP_SECRET,
 * TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET, GOOGLE_CLIENT_ID,
 * GOOGLE_CLIENT_SECRET, PUBLIC_BASE_URL.
 */
import { fail, fetchWithTimeout, jsonResponse, newId, pick } from "../lib/util.js";
import { eq } from "../lib/supabase.js";
import {
  deleteToken,
  getConnection,
  listConnections,
  readToken,
  saveToken,
} from "../lib/tokens.js";

export const ALLOWED_PLATFORMS = ["Instagram", "Threads", "TikTok", "YouTube"];
const STATE_TTL_MS = 15 * 60 * 1000;
const THREADS_SCOPE =
  "threads_basic,threads_content_publish,threads_manage_replies,threads_manage_insights";
const TIKTOK_SCOPE =
  "user.info.basic,user.info.profile,user.info.stats,video.list,video.publish,video.upload";
const YOUTUBE_SCOPE =
  "https://www.googleapis.com/auth/youtube.upload " +
  "https://www.googleapis.com/auth/youtube.force-ssl " +
  "https://www.googleapis.com/auth/youtube.readonly " +
  "https://www.googleapis.com/auth/yt-analytics.readonly";

/* ------------------------------ state ------------------------------ */

export function isValidBrand(brand) {
  return (
    typeof brand === "string" &&
    brand.trim().length > 0 &&
    brand.trim().length <= 100
  );
}

export function makeOAuthState(platform, brand) {
  const payload = {
    platform,
    brand,
    nonce: crypto.randomUUID(),
    exp: Date.now() + STATE_TTL_MS,
  };
  return encodeURIComponent(JSON.stringify(payload));
}

/**
 * Validasi state stateless persis oauth.js lama: JSON, platform
 * dikenal, brand valid, nonce >= 8 karakter, exp dalam 15 menit ke
 * depan. Melempar Error berkode STATE_* bila tidak valid.
 * Catatan warisan: ini bukan CSRF penuh (tidak ada penyimpanan
 * server-side); nonce+exp hanya membatasi jendela penyalahgunaan.
 */
export function parseAndValidateState(rawState) {
  let parsed;
  try {
    parsed = JSON.parse(decodeURIComponent(String(rawState || "")));
  } catch {
    throw new Error("STATE_tidak_valid");
  }
  if (!parsed || typeof parsed !== "object") {
    throw new Error("STATE_tidak_valid");
  }
  if (!ALLOWED_PLATFORMS.includes(parsed.platform)) {
    throw new Error("STATE_platform_tidak_dikenal");
  }
  if (!isValidBrand(parsed.brand)) throw new Error("STATE_brand_tidak_valid");
  if (typeof parsed.nonce !== "string" || parsed.nonce.length < 8) {
    throw new Error("STATE_nonce_tidak_valid");
  }
  if (
    typeof parsed.exp !== "number" ||
    parsed.exp <= Date.now() ||
    parsed.exp > Date.now() + STATE_TTL_MS
  ) {
    throw new Error("STATE_kadaluarsa");
  }
  return parsed;
}

/* --------------------------- URL helpers --------------------------- */

/** Origin publik dashboard+API; env menang, fallback origin request. */
export function publicBaseUrl(env, request) {
  const fromEnv = String((env && env.PUBLIC_BASE_URL) || "")
    .trim()
    .replace(/\/+$/, "");
  if (fromEnv) return fromEnv;
  return new URL(request.url).origin;
}

function redirect(location) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

function redirectError(base, message) {
  return redirect(`${base}/dashboard?oauth_error=${encodeURIComponent(message)}`);
}

/**
 * URL authorize platform. Melempar Error berkode *_belum_diset bila
 * env kredensial platform belum diisi (pesan sama seperti lama).
 */
export function buildConnectUrl(env, platform, brand, base) {
  const state = makeOAuthState(platform, brand);
  const redirectUri = `${base}/api/oauth`;

  if (platform === "Instagram") {
    const clientId = env.META_APP_ID;
    if (!clientId) throw new Error("META_APP_ID_belum_diset");
    const igRedirectUri = `${base}/`;
    // Login klasik berbasis scope (13 Des 2026): konfigurasi Login for
    // Business token pengguna sistem tidak membawa akun IG sama sekali
    // (granular_scopes semua target 0, terbukti live), jadi tidak bisa
    // dipakai. Scope klasik memberi token pengguna, /me/accounts
    // menemukan Page + IG Business tertaut.
    const scope = "pages_show_list,pages_read_engagement,instagram_basic,instagram_content_publish,instagram_manage_comments,instagram_manage_messages";
    return (
      "https://www.facebook.com/dialog/oauth" +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&scope=${encodeURIComponent(scope)}` +
      "&display=popup" +
      `&redirect_uri=${encodeURIComponent(igRedirectUri)}` +
      `&response_type=code&state=${state}`
    );
  }
  if (platform === "Threads") {
    const clientId = env.THREADS_APP_ID || env.META_APP_ID;
    if (!clientId) throw new Error("THREADS_APP_ID_belum_diset");
    return (
      "https://threads.net/oauth/authorize" +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&scope=${THREADS_SCOPE}&response_type=code&state=${state}`
    );
  }
  if (platform === "TikTok") {
    const clientKey = env.TIKTOK_CLIENT_KEY;
    if (!clientKey) throw new Error("TIKTOK_CLIENT_KEY_belum_diset");
    return (
      "https://www.tiktok.com/v2/auth/authorize/" +
      `?client_key=${encodeURIComponent(clientKey)}` +
      `&scope=${TIKTOK_SCOPE}&response_type=code` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}`
    );
  }
  if (platform === "YouTube") {
    const clientId = env.GOOGLE_CLIENT_ID;
    if (!clientId) throw new Error("GOOGLE_CLIENT_ID_belum_diset");
    return (
      "https://accounts.google.com/o/oauth2/v2/auth" +
      `?client_id=${encodeURIComponent(clientId)}` +
      `&redirect_uri=${encodeURIComponent(redirectUri)}` +
      `&response_type=code&scope=${encodeURIComponent(YOUTUBE_SCOPE)}` +
      `&access_type=offline&prompt=consent&state=${state}`
    );
  }
  throw new Error("PLATFORM_tidak_dikenal");
}

/* --------------------- simpan koneksi + token --------------------- */

const PLATFORM_CANONICAL = {
  instagram: "Instagram",
  threads: "Threads",
  tiktok: "TikTok",
  youtube: "YouTube",
  facebook: "Facebook",
};

export function canonicalPlatform(platform) {
  const raw = String(platform || "").trim();
  return PLATFORM_CANONICAL[raw.toLowerCase()] || raw;
}

/**
 * Inti save_oauth_connection (dipakai callback + action server-only):
 * upsert metadata per brand+platform+platform_user_id (conn_id lama
 * dipertahankan supaya youtube_conn_id di contents tidak yatim),
 * token ke oauth_tokens. refresh_token lama dipertahankan bila payload
 * tidak membawa yang baru (semantik saveOAuthConnection GAS).
 * Status 'Connected' = nilai live GAS (frontend + resolveConnection).
 */
export async function saveOAuthConnection(db, payload) {
  const p = payload || {};
  const brand = String(pick(p, "brand_name", "brand") || "").trim();
  const platform = canonicalPlatform(p.platform);
  const platformUserId = String(p.platform_user_id || "").trim() || null;
  const username = String(pick(p, "username", "platform_username") || "").trim();
  if (!brand) return fail("brand wajib diisi.");
  if (!platform) return fail("platform wajib diisi.");

  let existing = null;
  if (p.conn_id) existing = await getConnection(db, String(p.conn_id));
  if (!existing && platformUserId) {
    existing = await db.selectOne(
      "oauth_connections",
      `brand_name=${eq(brand)}&platform=${eq(platform)}` +
        `&platform_user_id=${eq(platformUserId)}`
    );
  }
  if (!existing && !platformUserId && !p.conn_id) {
    // Jalur refresh legacy tanpa user id: hanya aman bila tepat satu
    // koneksi brand+platform; lebih dari satu = ambigu, gagal tegas.
    const conns = await listConnections(db, { brand, platform });
    const active = conns.filter(
      (c) => String(c.status || "").toLowerCase() !== "disconnected"
    );
    if (active.length === 1) existing = active[0];
    else if (active.length > 1) {
      return fail(
        `koneksi_ambigu: ${active.length} koneksi ${platform} untuk ${brand}, sertakan conn_id/platform_user_id`
      );
    }
  }

  const now = new Date().toISOString();
  const conn = {
    conn_id: existing ? existing.conn_id : String(p.conn_id || newId()),
    brand_name: brand,
    platform,
    platform_user_id: platformUserId || (existing && existing.platform_user_id) || null,
    username: username || (existing && existing.username) || null,
    expires_at: p.expires_at || (existing && existing.expires_at) || null,
    status: "Connected",
    connected_at: (existing && existing.connected_at) || now,
    updated_at: now,
  };
  const rows = await db.upsert("oauth_connections", [conn], "conn_id");
  const saved = Array.isArray(rows) && rows.length ? rows[0] : conn;

  if (p.access_token) {
    const oldToken = await readToken(db, saved.conn_id).catch(() => null);
    await saveToken(db, saved, {
      access_token: p.access_token,
      // saveToken menimpa refresh_token apa adanya; bawa yang lama
      // bila payload tidak membawa refresh baru.
      refresh_token: p.refresh_token || (oldToken && oldToken.refresh_token) || null,
      expires_at: conn.expires_at,
    });
  }
  return {
    success: true,
    conn_id: saved.conn_id,
    brand_name: saved.brand_name,
    platform: saved.platform,
    platform_user_id: saved.platform_user_id,
    username: saved.username,
    message: "Koneksi OAuth tersimpan.",
  };
}

/**
 * Putus koneksi persis semantik removeOAuthConnection GAS (token
 * dihapus, baris dipertahankan) dengan status 'disconnected' — bukan
 * 'removed' seperti draft GAS — karena lib/tokens.js
 * resolveConnection hanya mengecualikan 'disconnected' dari kandidat
 * publish; 'removed' akan tetap dianggap aktif.
 */
async function disconnectConnection(db, conn) {
  await deleteToken(db, conn.conn_id);
  await db.update("oauth_connections", `conn_id=${eq(conn.conn_id)}`, {
    status: "disconnected",
    expires_at: null,
    updated_at: new Date().toISOString(),
  });
  return { success: true, conn_id: conn.conn_id, message: "Koneksi OAuth dihapus." };
}

async function resolveTargetConnection(db, body) {
  const connId = pick(body, "connId", "conn_id");
  if (connId) {
    const conn = await getConnection(db, String(connId));
    if (!conn) return { error: "Koneksi tidak ditemukan." };
    return { conn };
  }
  const brand = String(pick(body, "brandName", "brand_name", "brand") || "").trim();
  const platform = canonicalPlatform(body.platform);
  if (!brand || !platform) {
    return { error: "connId atau brandName + platform wajib diisi." };
  }
  const conns = await listConnections(db, { brand, platform });
  const active = conns.filter(
    (c) => String(c.status || "").toLowerCase() !== "disconnected"
  );
  if (active.length === 0) return { error: "Koneksi tidak ditemukan." };
  if (active.length > 1) {
    // GAS lama mengambil yang pertama; untuk multi-channel itu bisa
    // memutus channel yang salah, jadi gagal tegas (deviasi disengaja).
    return {
      error:
        `koneksi_ambigu: ${active.length} koneksi ${platform} untuk ${brand}, ` +
        "sertakan connId channel yang dimaksud",
    };
  }
  return { conn: active[0] };
}

/* ------------------------------ actions ------------------------------ */

export const actions = {
  /** Daftar koneksi (metadata saja, TANPA token). */
  async get_oauth_connections(ctx, body) {
    const brand = String(pick(body, "brand", "brand_name", "brandName") || "").trim();
    const rows = await listConnections(ctx.db, {
      brand: brand && brand !== "ALL" ? brand : undefined,
    });
    return {
      success: true,
      connections: rows.map((r) => ({
        conn_id: r.conn_id,
        brand_name: r.brand_name,
        platform: r.platform,
        platform_user_id: r.platform_user_id,
        username: r.username,
        platform_username: r.username,
        expires_at: r.expires_at,
        status: r.status,
        connected_at: r.connected_at,
      })),
    };
  },

  /** Server-only (router SERVER_ONLY): simpan koneksi + token. */
  async save_oauth_connection(ctx, body) {
    return saveOAuthConnection(ctx.db, body.payload || body);
  },

  /** Putus koneksi: token dihapus, baris ditandai disconnected. */
  async disconnect_oauth(ctx, body) {
    const { conn, error } = await resolveTargetConnection(ctx.db, body);
    if (error) return fail(error);
    return disconnectConnection(ctx.db, conn);
  },

  /**
   * Hapus koneksi tuntas: token + baris koneksi (FK contents.
   * youtube_conn_id menjadi NULL via ON DELETE SET NULL). Di GAS
   * action ini alias removeOAuthConnection (tandai saja); di sini
   * dibedakan dari disconnect_oauth supaya ada jalur bersih-bersih
   * baris yatim — perilaku disconnect tetap seperti GAS.
   */
  async delete_oauth_connection(ctx, body) {
    const { conn, error } = await resolveTargetConnection(ctx.db, body);
    if (error) return fail(error);
    await deleteToken(ctx.db, conn.conn_id);
    await ctx.db.delete("oauth_connections", `conn_id=${eq(conn.conn_id)}`);
    return { success: true, conn_id: conn.conn_id, message: "Koneksi OAuth dihapus." };
  },
};

/* ------------------------- callback per platform ------------------------- */

async function exchangeYouTube(env, code, redirectUri) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    throw new Error("GOOGLE_CLIENT_ID_atau_GOOGLE_CLIENT_SECRET_belum_diset");
  }
  const tokenRes = await fetchWithTimeout(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    },
    15000
  );
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (tokenData.error) {
    throw new Error(tokenData.error_description || tokenData.error);
  }
  if (!tokenData.access_token) throw new Error("Gagal_tukar_token_YouTube_tanpa_access_token");

  const ytRes = await fetchWithTimeout(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
    { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
    15000
  );
  const ytData = await ytRes.json().catch(() => ({}));
  if (!ytData.items || ytData.items.length === 0) {
    throw new Error("Gagal_mengambil_nama_channel_YouTube_dari_API");
  }
  return {
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token || "",
    // expires_in ASLI (~3600); default 60 hari adalah bug Cuan 8 Des.
    expires_at: tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : null,
    platform_user_id: ytData.items[0].id,
    username: ytData.items[0].snippet && ytData.items[0].snippet.title,
  };
}

async function exchangeInstagram(env, code, base) {
  const clientId = env.META_APP_ID;
  const clientSecret = env.META_APP_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("META_APP_ID_atau_META_APP_SECRET_belum_diset");
  }
  const igRedirectUri = `${base}/`;
  const tokenUrl =
    "https://graph.facebook.com/v21.0/oauth/access_token" +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(igRedirectUri)}` +
    `&client_secret=${encodeURIComponent(clientSecret)}` +
    `&code=${encodeURIComponent(code)}`;
  const tokenRes = await fetchWithTimeout(tokenUrl, {}, 15000);
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (tokenData.error || !tokenData.access_token) {
    throw new Error(
      (tokenData.error && tokenData.error.message) ||
        "Gagal tukar token Instagram Unified Login"
    );
  }
  const igRes = await fetchWithTimeout(
    "https://graph.facebook.com/v21.0/me/accounts" +
      "?fields=instagram_business_account{id,username}" +
      `&access_token=${encodeURIComponent(tokenData.access_token)}`,
    {},
    15000
  );
  const igData = await igRes.json().catch(() => ({}));
  if (igData.error) {
    throw new Error(igData.error.message || "Gagal_mengambil_akun_Instagram_dari_API");
  }
  const linkedPage = (igData.data || []).find(
    (page) => page.instagram_business_account
  );
  if (!linkedPage) {
    // Fallback Unified Login tanpa izin Page (13 Des 2026): izin
    // pages_* membuat dialog hanya menawarkan login Facebook bisnis,
    // jadi konfigurasi tidak memintanya. Akun IG yang dipilih pengguna
    // ada di granular_scopes token (target_ids instagram_basic).
    const tok = encodeURIComponent(tokenData.access_token);
    const getJson = async (path) => {
      const r = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${path}`, {}, 15000);
      return r.json().catch(() => ({}));
    };
    let igId = null;
    // 1) granular_scopes target_ids
    const dbg = await getJson(`debug_token?input_token=${tok}&access_token=${encodeURIComponent(clientId + "|" + clientSecret)}`);
    const scopes = (dbg.data && dbg.data.granular_scopes) || [];
    for (const g of scopes) {
      if ((g.target_ids || []).length && String(g.scope).startsWith("instagram")) { igId = g.target_ids[0]; break; }
    }
    // 2) /me/instagram_accounts
    if (!igId) {
      const d = await getJson(`me/instagram_accounts?fields=id,username&access_token=${tok}`);
      if ((d.data || []).length) igId = d.data[0].id;
      if (igId && d.data[0].username) return { access_token: tokenData.access_token, refresh_token: null, expires_at: tokenData.expires_in ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString() : new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(), platform_user_id: String(igId), username: d.data[0].username };
    }
    // 3) bisnis -> owned/client instagram accounts
    if (!igId) {
      const biz = await getJson(`me/businesses?fields=id&access_token=${tok}`);
      for (const b of biz.data || []) {
        for (const edge of ["owned_instagram_accounts", "client_instagram_accounts", "instagram_accounts"]) {
          const d = await getJson(`${b.id}/${edge}?fields=id,username&access_token=${tok}`);
          if ((d.data || []).length) {
            const a = d.data.find((x) => x.username) || d.data[0];
            if (a.username) return { access_token: tokenData.access_token, refresh_token: null, expires_at: tokenData.expires_in ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString() : new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(), platform_user_id: String(a.id), username: a.username };
            igId = a.id; break;
          }
        }
        if (igId) break;
      }
    }
    if (!igId) throw new Error("IG_tidak_ditemukan_di_token_scopes_" + scopes.map((g) => g.scope + ":" + (g.target_ids || []).length).join(","));
    const prof = await getJson(`${encodeURIComponent(igId)}?fields=username&access_token=${tok}`);
    if (!prof.username) throw new Error("Gagal_mengambil_username_Instagram_" + ((prof.error && prof.error.code) || ""));
    return {
      access_token: tokenData.access_token,
      refresh_token: null,
      expires_at: tokenData.expires_in
        ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
        : new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(),
      platform_user_id: String(igId),
      username: prof.username,
    };
  }
  return {
    access_token: tokenData.access_token,
    refresh_token: "",
    // Meta Unified Login tidak mengembalikan expires_in di jalur lama;
    // default 60 hari dipertahankan persis oauth.js lama.
    expires_at: tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(),
    platform_user_id: linkedPage.instagram_business_account.id,
    username: linkedPage.instagram_business_account.username,
  };
}

async function exchangeThreads(env, code, redirectUri) {
  const clientId = env.THREADS_APP_ID || env.META_APP_ID;
  const clientSecret = env.THREADS_APP_SECRET || env.META_APP_SECRET;
  if (!clientId || !clientSecret) {
    throw new Error("THREADS_APP_ID_atau_APP_SECRET_belum_diset");
  }
  const tokenRes = await fetchWithTimeout(
    "https://graph.threads.net/oauth/access_token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
        code,
      }),
    },
    15000
  );
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (tokenData.error_message) {
    throw new Error(
      `Gagal_tukar_token_Threads_HTTP${tokenRes.status}_${String(tokenData.error_message).slice(0, 120)}`
    );
  }
  if (!tokenData.access_token) {
    throw new Error("Gagal_tukar_token_Threads_tanpa_access_token");
  }

  // Short-lived (1 jam) WAJIB ditukar long-lived (60 hari); tanpa ini
  // token mati ~1 jam setelah connect (bug 29 Nov 2026).
  const llRes = await fetchWithTimeout(
    "https://graph.threads.net/access_token?grant_type=th_exchange_token" +
      `&client_secret=${encodeURIComponent(clientSecret)}` +
      `&access_token=${encodeURIComponent(tokenData.access_token)}`,
    {},
    15000
  );
  const llData = await llRes.json().catch(() => ({}));
  if (!llRes.ok || llData.error || !llData.access_token) {
    const llMsg = String(
      (llData.error && llData.error.message) || llData.error_message || ""
    ).slice(0, 120);
    throw new Error(
      `Gagal_menukar_token_Threads_jangka_panjang_HTTP${llRes.status}${llMsg ? "_" + llMsg : ""}`
    );
  }

  const meRes = await fetchWithTimeout(
    "https://graph.threads.net/v1.0/me?fields=id,username",
    { headers: { Authorization: `Bearer ${llData.access_token}` } },
    15000
  );
  const meData = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !meData.username) {
    const meMsg = String((meData.error && meData.error.message) || "").slice(0, 120);
    throw new Error(
      `Gagal_mengambil_username_Threads_dari_API_HTTP${meRes.status}${meMsg ? "_" + meMsg : ""}`
    );
  }
  return {
    access_token: llData.access_token,
    refresh_token: "",
    expires_at: llData.expires_in
      ? new Date(Date.now() + Number(llData.expires_in) * 1000).toISOString()
      : new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString(),
    platform_user_id: String(meData.id || tokenData.user_id || ""),
    username: meData.username,
  };
}

async function exchangeTikTok(env, code, redirectUri) {
  if (!env.TIKTOK_CLIENT_KEY || !env.TIKTOK_CLIENT_SECRET) {
    throw new Error("TIKTOK_CLIENT_KEY_atau_TIKTOK_CLIENT_SECRET_belum_diset");
  }
  const tokenRes = await fetchWithTimeout(
    "https://open.tiktokapis.com/v2/oauth/token/",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_key: env.TIKTOK_CLIENT_KEY,
        client_secret: env.TIKTOK_CLIENT_SECRET,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }),
    },
    15000
  );
  const tokenData = await tokenRes.json().catch(() => ({}));
  if (tokenData.error) {
    throw new Error(tokenData.error_description || tokenData.error);
  }
  if (!tokenData.access_token) {
    throw new Error("Gagal_tukar_token_TikTok_tanpa_access_token");
  }

  // Field username butuh scope user.info.profile (disetujui 18 Des 2026);
  // bila ditolak, ulangi hanya field basic (perbaikan 2 Des 2026) —
  // username tersimpan = display_name asli dari API.
  const ttIsOk = (res, body) =>
    res.ok && (!body || !body.error || !body.error.code || body.error.code === "ok");
  const ttDetail = (res, body) => {
    const code2 =
      (body && body.error && body.error.code) ||
      (body && typeof body.error === "string" ? body.error : "");
    const msg = String(
      (body && body.error && body.error.message) ||
        (body && body.error_description) ||
        ""
    ).slice(0, 120);
    return `Gagal_mengambil_username_TikTok_dari_API_HTTP${res.status}${code2 ? "_" + code2 : ""}${msg ? "_" + msg : ""}`;
  };
  let ttRes = await fetchWithTimeout(
    "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username",
    { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
    15000
  );
  let ttJson = await ttRes.json().catch(() => null);
  if (!ttIsOk(ttRes, ttJson)) {
    ttRes = await fetchWithTimeout(
      "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name",
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } },
      15000
    );
    ttJson = await ttRes.json().catch(() => null);
  }
  if (!ttIsOk(ttRes, ttJson)) throw new Error(ttDetail(ttRes, ttJson));
  const uObj = ttJson && ttJson.data && ttJson.data.user;
  if (!uObj || (!uObj.username && !uObj.display_name)) {
    throw new Error(ttDetail(ttRes, ttJson));
  }
  return {
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token || "",
    // expires_in ASLI (~86400); default 60 hari adalah bug 8 Des.
    expires_at: tokenData.expires_in
      ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
      : null,
    platform_user_id: tokenData.open_id || uObj.open_id || "",
    username: uObj.username || uObj.display_name,
  };
}

/* ------------------------------ HTTP entry ------------------------------ */

/**
 * GET /api/oauth — dipanggil index.js tanpa JWT.
 * connect -> redirect platform; callback -> tukar + simpan + redirect
 * dashboard. Error selalu redirect ?oauth_error= (bentuk frontend
 * lama), kecuali request yang bukan keduanya -> 400 JSON.
 */
export async function oauthHttp(ctx, request) {
  const env = ctx.env || {};
  const url = new URL(request.url);
  const base = publicBaseUrl(env, request);
  const platform = url.searchParams.get("platform") || "";
  const brand = url.searchParams.get("brand") || "";
  const code = url.searchParams.get("code") || "";
  const action = url.searchParams.get("action") || "";
  const platformError =
    url.searchParams.get("error_description") || url.searchParams.get("error");

  if (action === "connect") {
    if (!ALLOWED_PLATFORMS.includes(platform)) {
      return redirectError(base, "PLATFORM_tidak_dikenal");
    }
    if (!isValidBrand(brand)) return redirectError(base, "BRAND_tidak_valid");
    try {
      return redirect(buildConnectUrl(env, platform, brand.trim(), base));
    } catch (err) {
      return redirectError(base, err.message);
    }
  }

  if (platformError && !code) {
    return redirectError(base, String(platformError).slice(0, 200));
  }

  if (code && url.searchParams.get("state")) {
    try {
      const parsedState = parseAndValidateState(url.searchParams.get("state"));
      const p = parsedState.platform;
      const redirectUri = `${base}/api/oauth`;
      let exchanged;
      if (p === "YouTube") exchanged = await exchangeYouTube(env, code, redirectUri);
      else if (p === "Instagram") exchanged = await exchangeInstagram(env, code, base);
      else if (p === "Threads") exchanged = await exchangeThreads(env, code, redirectUri);
      else exchanged = await exchangeTikTok(env, code, redirectUri);

      // Jaminan akhir: jangan pernah simpan koneksi tanpa username
      // asli dari API platform.
      if (!exchanged.username || !String(exchanged.username).trim()) {
        throw new Error("Gagal_mengambil_username_asli_dari_" + p);
      }
      const saved = await saveOAuthConnection(ctx.db, {
        brand_name: parsedState.brand,
        platform: p,
        platform_user_id: exchanged.platform_user_id,
        username: exchanged.username,
        access_token: exchanged.access_token,
        refresh_token: exchanged.refresh_token,
        expires_at: exchanged.expires_at,
      });
      if (!saved.success) throw new Error(saved.error || "Gagal_menyimpan_koneksi_OAuth");
      return redirect(`${base}/dashboard?oauth_success=${encodeURIComponent(p)}`);
    } catch (err) {
      console.error("OAuth callback error:", err && err.message);
      return redirectError(base, (err && err.message) || "OAuth_gagal");
    }
  }

  return jsonResponse(fail("Invalid OAuth request"), 400);
}
