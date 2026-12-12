/**
 * OAUTH (/api/oauth) — ContentPlan
 *
 * Alur OAuth 2.0 untuk Instagram, Threads, TikTok, dan YouTube.
 *
 * KEAMANAN (perubahan Fase 1):
 * - TIDAK ADA lagi nilai fallback yang tertulis di kode. Semua client ID /
 *   secret / config ID WAJIB berasal dari Environment Variables Vercel.
 *   Bila sebuah env belum diset, pengguna diarahkan kembali dengan pesan
 *   error yang jelas, bukan memakai nilai bawaan.
 * - State OAuth divalidasi: harus JSON dengan platform yang dikenal,
 *   brand yang valid, nonce, dan masa berlaku (maks. 15 menit).
 *   Catatan: ini validasi stateless. Perlindungan CSRF penuh membutuhkan
 *   penyimpanan server-side (mis. cookie terenkripsi / KV store); lihat README.
 * - Token hasil tukar-menukar HANYA dikirim ke GAS lewat server-side
 *   (dengan GAS_API_SECRET) dan tidak pernah dikembalikan ke browser.
 * - Username yang disimpan SELALU username asli dari API platform
 *   (Threads /me, TikTok /v2/user/info, YouTube channels, Instagram
 *   me/accounts). Tidak ada lagi nama karangan dari nama brand: bila
 *   username asli tidak bisa diambil, connect GAGAL dengan pesan jelas.
 */

const ALLOWED_PLATFORMS = ["Instagram", "Threads", "TikTok", "YouTube"];
const STATE_TTL_MS = 15 * 60 * 1000;

function isValidBrand(brand) {
  return typeof brand === "string" && brand.trim().length > 0 && brand.trim().length <= 100;
}

function makeState(platform, brand) {
  const payload = {
    platform,
    brand,
    nonce: typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    exp: Date.now() + STATE_TTL_MS
  };
  return encodeURIComponent(JSON.stringify(payload));
}

function parseAndValidateState(rawState) {
  let parsed;
  try {
    parsed = JSON.parse(decodeURIComponent(rawState));
  } catch (e) {
    throw new Error("STATE_tidak_valid");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("STATE_tidak_valid");
  if (!ALLOWED_PLATFORMS.includes(parsed.platform)) throw new Error("STATE_platform_tidak_dikenal");
  if (!isValidBrand(parsed.brand)) throw new Error("STATE_brand_tidak_valid");
  if (typeof parsed.nonce !== "string" || parsed.nonce.length < 8) throw new Error("STATE_nonce_tidak_valid");
  if (typeof parsed.exp !== "number" || parsed.exp <= Date.now() || parsed.exp > Date.now() + STATE_TTL_MS) {
    throw new Error("STATE_kadaluarsa");
  }
  return parsed;
}

function redirectError(res, message) {
  return res.redirect(`/?oauth_error=${encodeURIComponent(message)}`);
}

export default async function handler(req, res) {
  const { platform, brand, code, action } = req.query;
  const BASE_URL = `https://${req.headers.host}`;
  const DEFAULT_REDIRECT_URI = `${BASE_URL}/api/oauth`;

  // 1. INISIASI REDIRECT KE HALAMAN LOGIN PLATFORM
  if (action === "connect") {
    if (!ALLOWED_PLATFORMS.includes(platform)) return redirectError(res, "PLATFORM_tidak_dikenal");
    if (!isValidBrand(brand)) return redirectError(res, "BRAND_tidak_valid");
    const state = makeState(platform, brand);

    if (platform === "Instagram") {
      const clientId = process.env.META_APP_ID;
      const configId = process.env.META_IG_CONFIG_ID;
      if (!clientId || !configId) return redirectError(res, "META_APP_ID_atau_META_IG_CONFIG_ID_belum_diset");
      const igRedirectUri = `${BASE_URL}/`;
      return res.redirect(
        `https://www.facebook.com/dialog/oauth?client_id=${clientId}&config_id=${configId}&display=popup&override_default_response_type=true&redirect_uri=${encodeURIComponent(igRedirectUri)}&response_type=code&state=${state}&prompt=login`
      );
    }

    if (platform === "Threads") {
      const clientId = process.env.THREADS_APP_ID || process.env.META_APP_ID;
      if (!clientId) return redirectError(res, "THREADS_APP_ID_belum_diset");
      /* 8 Des 2026: +threads_manage_insights — pemeriksaan live Analitik
       * memanggil /me/threads_insights, yang ditolak API ("Application does
       * not have permission for this action") bila scope ini tidak diminta
       * saat OAuth. Tanpa ini, reconnect berkali-kali pun tetap kuning. */
      const scope = "threads_basic,threads_content_publish,threads_manage_replies,threads_manage_insights";
      return res.redirect(`https://threads.net/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent(DEFAULT_REDIRECT_URI)}&scope=${scope}&response_type=code&state=${state}`);
    }

    if (platform === "TikTok") {
      const clientKey = process.env.TIKTOK_CLIENT_KEY;
      if (!clientKey) return redirectError(res, "TIKTOK_CLIENT_KEY_belum_diset");
      const scope = "user.info.basic,user.info.stats,video.list,video.publish,video.upload";
      return res.redirect(`https://www.tiktok.com/v2/auth/authorize/?client_key=${clientKey}&scope=${scope}&response_type=code&redirect_uri=${encodeURIComponent(DEFAULT_REDIRECT_URI)}&state=${state}`);
    }

    if (platform === "YouTube") {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      if (!clientId) return redirectError(res, "GOOGLE_CLIENT_ID_belum_diset");
      const scope = encodeURIComponent("https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl https://www.googleapis.com/auth/youtube.readonly");
      return res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?client_id=${clientId}&redirect_uri=${encodeURIComponent(DEFAULT_REDIRECT_URI)}&response_type=code&scope=${scope}&access_type=offline&prompt=consent&state=${state}`);
    }
  }

  // 2. CALLBACK: TUKAR AUTHORIZATION CODE MENJADI ACCESS TOKEN ASLI
  if (code && req.query.state) {
    try {
      const parsedState = parseAndValidateState(req.query.state);
      const p = parsedState.platform;
      let accessToken = "";
      let refreshToken = "";
      let platformUserId = "";
      // Username TIDAK BOLEH dikarang dari nama brand — harus diisi dari API
      // platform di bawah. Bila pengambilannya gagal, connect harus gagal.
      let username = "";
      // Batas kedaluwarsa token yang disimpan. Default 60 hari (dipakai
      // Instagram); cabang YouTube/TikTok/Threads menimpanya dengan
      // expires_in ASLI dari token response masing-masing.
      let expiresAtMs = Date.now() + 60 * 24 * 3600 * 1000;

      // A. YOUTUBE TOKEN EXCHANGE
      if (p === "YouTube") {
        if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) {
          throw new Error("GOOGLE_CLIENT_ID_atau_GOOGLE_CLIENT_SECRET_belum_diset");
        }
        const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: process.env.GOOGLE_CLIENT_ID,
            client_secret: process.env.GOOGLE_CLIENT_SECRET,
            redirect_uri: DEFAULT_REDIRECT_URI,
            grant_type: "authorization_code"
          })
        });
        const tokenData = await tokenRes.json();
        if (tokenData.error) throw new Error(tokenData.error_description || tokenData.error);
        accessToken = tokenData.access_token;
        refreshToken = tokenData.refresh_token || "";

        // Google mengembalikan expires_in 3600 (1 jam). WAJIB dipakai —
        // default 60 hari membuat IsTokenExpiring mengira token segar dan
        // tidak pernah me-refresh, padahal access token mati ~1 jam
        // setelah connect (bug token Cuan 8 Des 2026: worker 401 padahal
        // expires_at mengklaim Feb 2027).
        if (tokenData.expires_in) expiresAtMs = Date.now() + Number(tokenData.expires_in) * 1000;

        const ytRes = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        const ytData = await ytRes.json();
        if (!ytData.items || ytData.items.length === 0) {
          throw new Error("Gagal_mengambil_nama_channel_YouTube_dari_API");
        }
        platformUserId = ytData.items[0].id;
        username = ytData.items[0].snippet.title;
      }

      // B. INSTAGRAM UNIFIED LOGIN TOKEN EXCHANGE (redirect_uri memakai root URL sesuai Meta)
      else if (p === "Instagram") {
        const clientId = process.env.META_APP_ID;
        const clientSecret = process.env.META_APP_SECRET;
        if (!clientId || !clientSecret) throw new Error("META_APP_ID_atau_META_APP_SECRET_belum_diset");
        const igRedirectUri = `${BASE_URL}/`;
        const tokenUrl = `https://graph.facebook.com/v21.0/oauth/access_token?client_id=${clientId}&redirect_uri=${encodeURIComponent(igRedirectUri)}&client_secret=${clientSecret}&code=${encodeURIComponent(code)}`;
        const tokenRes = await fetch(tokenUrl);
        const tokenData = await tokenRes.json();
        if (tokenData.error) throw new Error(tokenData.error.message || "Gagal tukar token Instagram Unified Login");
        accessToken = tokenData.access_token;

        const igRes = await fetch(`https://graph.facebook.com/v21.0/me/accounts?fields=instagram_business_account{id,username}&access_token=${accessToken}`);
        const igData = await igRes.json();
        if (igData.error) throw new Error(igData.error.message || "Gagal_mengambil_akun_Instagram_dari_API");
        const linkedPage = (igData.data || []).find(page => page.instagram_business_account);
        if (!linkedPage || !linkedPage.instagram_business_account) {
          throw new Error("Akun_IG_Business_belum_tertaut_ke_Facebook_Page");
        }
        platformUserId = linkedPage.instagram_business_account.id;
        username = linkedPage.instagram_business_account.username;
      }

      // C. THREADS TOKEN EXCHANGE
      else if (p === "Threads") {
        const clientId = process.env.THREADS_APP_ID || process.env.META_APP_ID;
        const clientSecret = process.env.THREADS_APP_SECRET || process.env.META_APP_SECRET;
        if (!clientId || !clientSecret) throw new Error("THREADS_APP_ID_atau_APP_SECRET_belum_diset");
        const tokenRes = await fetch("https://graph.threads.net/oauth/access_token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            grant_type: "authorization_code",
            redirect_uri: DEFAULT_REDIRECT_URI,
            code
          })
        });
        const tokenData = await tokenRes.json();
        if (tokenData.error_message) throw new Error(`Gagal_tukar_token_Threads_HTTP${tokenRes.status}_${String(tokenData.error_message).slice(0, 120)}`);
        if (!tokenData.access_token) throw new Error("Gagal_tukar_token_Threads_tanpa_access_token");
        accessToken = tokenData.access_token;

        // Token dari authorization_code HANYA berumur 1 jam (short-lived).
        // WAJIB ditukar ke long-lived (60 hari) via th_exchange_token —
        // tanpa ini token mati ~1 jam setelah connect padahal expires_at
        // mengklaim 60 hari (bug status Threads basi 29 Nov 2026: /me
        // masih OK 28 menit pasca-reconnect, social-sync gagal 83 menit
        // kemudian dengan "Session has expired on 29-Nov-26 04:00 PST").
        const llRes = await fetch(
          `https://graph.threads.net/access_token?grant_type=th_exchange_token&client_secret=${encodeURIComponent(clientSecret)}&access_token=${encodeURIComponent(accessToken)}`
        );
        const llData = await llRes.json();
        if (!llRes.ok || llData.error || !llData.access_token) {
          const llMsg = String(llData.error?.message || llData.error_message || "").slice(0, 120);
          throw new Error(`Gagal_menukar_token_Threads_jangka_panjang_HTTP${llRes.status}${llMsg ? "_" + llMsg : ""}`);
        }
        accessToken = llData.access_token;
        if (llData.expires_in) expiresAtMs = Date.now() + Number(llData.expires_in) * 1000;

        // Ambil username ASLI dari API Threads — wajib berhasil. Sebelumnya
        // username dikarang dari nama brand ("@ferry_threads"), padahal
        // username asli akun Ferry adalah "trashtalknfer".
        const meRes = await fetch("https://graph.threads.net/v1.0/me?fields=id,username", {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        if (!meRes.ok) {
          const meErr = await meRes.json().catch(() => null);
          const meMsg = String(meErr?.error?.message || "").slice(0, 120);
          throw new Error(`Gagal_mengambil_username_Threads_dari_API_HTTP${meRes.status}${meMsg ? "_" + meMsg : ""}`);
        }
        const meData = await meRes.json();
        if (!meData.username) throw new Error("Gagal_mengambil_username_Threads_dari_API_tanpa_username");
        platformUserId = String(meData.id || tokenData.user_id || "");
        username = meData.username;
      }

      // D. TIKTOK TOKEN EXCHANGE
      else if (p === "TikTok") {
        if (!process.env.TIKTOK_CLIENT_KEY || !process.env.TIKTOK_CLIENT_SECRET) {
          throw new Error("TIKTOK_CLIENT_KEY_atau_TIKTOK_CLIENT_SECRET_belum_diset");
        }
        const tokenRes = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_key: process.env.TIKTOK_CLIENT_KEY,
            client_secret: process.env.TIKTOK_CLIENT_SECRET,
            code,
            grant_type: "authorization_code",
            redirect_uri: DEFAULT_REDIRECT_URI
          })
        });
        const tokenData = await tokenRes.json();
        if (tokenData.error) throw new Error(tokenData.error_description || tokenData.error);
        accessToken = tokenData.access_token;
        refreshToken = tokenData.refresh_token || "";

        // TikTok mengembalikan expires_in ~86400 (24 jam). WAJIB dipakai —
        // default 60 hari membuat IsTokenExpiring mengira token segar dan
        // tidak pernah me-refresh, padahal access token mati ~1 hari
        // setelah connect (bug yang sama dengan YouTube, 8 Des 2026).
        if (tokenData.expires_in) expiresAtMs = Date.now() + Number(tokenData.expires_in) * 1000;
        platformUserId = tokenData.open_id || "";

        // Ambil nama/username asli akun TikTok — wajib berhasil. Sebelumnya
        // kegagalan di sini tidak menggagalkan login, sehingga username
        // karangan dari nama brand bisa tersimpan.
        //
        // CATATAN 2 Des 2026: field `username` butuh scope user.info.profile,
        // sedangkan authorize hanya meminta user.info.basic (+stats/video).
        // Bila TikTok menolak field username, coba lagi hanya dengan field
        // basic (open_id, display_name) supaya login tetap jalan — username
        // yang tersimpan jadi display name asli dari API. Pesan error selalu
        // membawa kode asli TikTok supaya penyebabnya bisa dibaca.
        const ttIsOk = (res, body) => res.ok && (!body?.error?.code || body.error.code === "ok");
        const ttDetail = (res, body) => {
          const code = body?.error?.code || (typeof body?.error === "string" ? body.error : "");
          const msg = String(body?.error?.message || body?.error_description || "").slice(0, 120);
          return `Gagal_mengambil_username_TikTok_dari_API_HTTP${res.status}${code ? "_" + code : ""}${msg ? "_" + msg : ""}`;
        };
        let ttRes = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username", {
          headers: { Authorization: `Bearer ${accessToken}` }
        });
        let ttProfileJson = await ttRes.json().catch(() => null);
        if (!ttIsOk(ttRes, ttProfileJson)) {
          ttRes = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name", {
            headers: { Authorization: `Bearer ${accessToken}` }
          });
          ttProfileJson = await ttRes.json().catch(() => null);
        }
        if (!ttIsOk(ttRes, ttProfileJson)) {
          throw new Error(ttDetail(ttRes, ttProfileJson));
        }
        const uObj = ttProfileJson.data?.user;
        if (!uObj || (!uObj.username && !uObj.display_name)) {
          throw new Error(ttDetail(ttRes, ttProfileJson));
        }
        username = uObj.username || uObj.display_name;
      }

      // 3. SIMPAN TOKEN KE GAS (server-side saja; draft GAS wajib menyimpan
      //    token di Script Properties, BUKAN sebagai teks biasa di Sheets)
      // Jaminan akhir: jangan pernah simpan koneksi tanpa username asli
      // dari API platform — nama karangan dari brand tidak boleh lolos.
      if (!username || !String(username).trim()) {
        throw new Error("Gagal_mengambil_username_asli_dari_" + p);
      }
      if (!process.env.GAS_WEB_APP_URL || !process.env.GAS_API_SECRET) {
        throw new Error("GAS_WEB_APP_URL_atau_GAS_API_SECRET_belum_diset");
      }
      const saveRes = await fetch(process.env.GAS_WEB_APP_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: process.env.GAS_API_SECRET,
          action: "save_oauth_connection",
          payload: {
            brand_name: parsedState.brand,
            platform: p,
            platform_user_id: platformUserId,
            username: username,
            access_token: accessToken,
            refresh_token: refreshToken,
            expires_at: new Date(expiresAtMs).toISOString()
          }
        })
      });
      if (!saveRes.ok) throw new Error("Gagal_menyimpan_koneksi_OAuth_di_GAS");

      return res.redirect(`/?oauth_success=${encodeURIComponent(p)}`);
    } catch (err) {
      console.error("OAuth callback error:", err.message);
      return redirectError(res, err.message);
    }
  }

  return res.status(400).json({ error: "Invalid OAuth request" });
}
