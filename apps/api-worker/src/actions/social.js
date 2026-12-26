/**
 * Social sync + Apify — port apps/api/api/social-sync.js (1108 baris),
 * apps/api/lib/refreshToken.js, apps/api/api/apify.js +
 * apify-actors.js ke Worker + Supabase.
 *
 * socialSyncHttp(ctx, request, body): GET ?mode=...&brand=... atau
 * POST {mode, brand, platform, msgId, replyText, rootId, action}.
 * ctx sudah terautentikasi pengguna oleh index.js. Mode:
 *   feeds        postingan terakhir tiap koneksi (paralel)
 *   analytics    ringkasan akun/konten + persist content_metrics &
 *                account_metrics (baru; GAS lama hanya mengembalikan
 *                ringkasan, metrik tidak pernah tersimpan)
 *   sync_inbox   komentar platform -> unified_inbox (upsert msg_id,
 *                status/reply/is_read lama tidak ditimpa)
 *   fetch_thread balasan satu thread -> unified_inbox
 *   send_reply   balas ke API platform + simpan reply_text
 *   inbox_action moderasi (like/hide/delete/report) per kemampuan API
 *   sync_metrics BARU: media Instagram -> content_metrics untuk Best
 *                Time (mode ini direncanakan BestTime.gs tapi tidak
 *                pernah ada di social-sync lama)
 * Token dari oauth_tokens (bukan GAS oauth_tokens action); refresh
 * per platform disimpan kembali ke oauth_tokens + expires_at
 * oauth_connections. Bentuk respons sama seperti lama.
 *
 * apifyHttp(ctx, request, body): health/start/poll persis apify.js
 * lama, token env APIFY_API_TOKEN. Hanya tren publik keyword
 * (aturan Ferry 28 Nov 2026); tidak ada input profil/akun.
 *
 * Secret dari env: GOOGLE_CLIENT_ID/SECRET, TIKTOK_CLIENT_KEY/
 * SECRET, META_APP_ID/SECRET, APIFY_API_TOKEN.
 */
import { fail, fetchWithTimeout, jakartaParts, jsonResponse } from "../lib/util.js";
import { eq } from "../lib/supabase.js";
import { listConnections, saveToken } from "../lib/tokens.js";
import { saveContentMetrics } from "./besttime.js";

/* ============================ koneksi + token ============================ */

/**
 * Koneksi aktif + tokennya (pengganti GET GAS oauth_tokens yang
 * memfilter status 'Connected'). Status disconnected/removed
 * dikecualikan; status kosong/'active' diterima (baris migrasi).
 */
async function loadConnections(ctx, brand) {
  const conns = await listConnections(ctx.db, {
    brand: brand && brand !== "ALL" ? brand : undefined,
  });
  const active = (conns || []).filter((c) => {
    const s = String(c.status || "").toLowerCase();
    return s !== "disconnected" && s !== "removed";
  });
  if (!active.length) return [];
  const tokenFilters = [];
  if (brand && brand !== "ALL") tokenFilters.push(`brand_name=${eq(brand)}`);
  const tokens =
    (await ctx.db.select("oauth_tokens", tokenFilters.join("&"))) || [];
  const byConn = new Map(tokens.map((t) => [String(t.connection_id), t]));
  return active.map((c) => {
    const t = byConn.get(String(c.conn_id)) || {};
    return {
      ...c,
      access_token: t.access_token || "",
      refresh_token: t.refresh_token || "",
      expires_at: t.expires_at || c.expires_at || null,
    };
  });
}

function isExpiring(conn, marginMs) {
  const exp = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
  if (!exp || Number.isNaN(exp)) return true;
  return exp - Date.now() < marginMs;
}

async function persistRefreshedToken(ctx, conn) {
  try {
    await saveToken(ctx.db, conn, {
      access_token: conn.access_token,
      // saveToken menimpa refresh_token apa adanya — selalu bawa yang
      // berlaku saat ini supaya tidak terhapus jadi null.
      refresh_token: conn.refresh_token || null,
      expires_at: conn.expires_at || null,
    });
    await ctx.db.update("oauth_connections", `conn_id=${eq(conn.conn_id)}`, {
      expires_at: conn.expires_at || null,
      updated_at: new Date().toISOString(),
    });
  } catch (err) {
    // Sync multi-koneksi tidak digagalkan satu simpan token; token
    // baru tetap dipakai untuk request ini. (Jalur publish memakai
    // aturan lebih keras: gagal simpan = gagal publish.)
    console.error(
      `Gagal menyimpan token ${conn.platform} (${conn.username}):`,
      err.message
    );
  }
}

/**
 * Refresh access token bila perlu (port ensureFreshToken social-sync
 * + margin refreshToken.js: YouTube/TikTok hanya bila kedaluwarsa
 * <5 menit atau expires_at tidak ada — versi lama me-refresh setiap
 * request; Threads <7 hari; Instagram fb_exchange hanya bila ada
 * refresh_token tersimpan, seperti lama).
 */
async function ensureFreshToken(ctx, conn) {
  const env = ctx.env || {};
  if (!conn.refresh_token && conn.platform !== "Threads") {
    return conn.access_token;
  }
  try {
    if (
      conn.platform === "YouTube" &&
      env.GOOGLE_CLIENT_ID &&
      env.GOOGLE_CLIENT_SECRET &&
      isExpiring(conn, 5 * 60 * 1000)
    ) {
      const r = await fetchWithTimeout(
        "https://oauth2.googleapis.com/token",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.GOOGLE_CLIENT_ID,
            client_secret: env.GOOGLE_CLIENT_SECRET,
            refresh_token: conn.refresh_token,
            grant_type: "refresh_token",
          }),
        },
        10000
      );
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        conn.access_token = j.access_token;
        if (j.expires_in) {
          conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
        }
        await persistRefreshedToken(ctx, conn);
      } else {
        console.error(
          `YouTube refresh ditolak (${conn.username}):`,
          j.error_description || j.error || r.status
        );
      }
    }

    if (
      conn.platform === "TikTok" &&
      env.TIKTOK_CLIENT_KEY &&
      env.TIKTOK_CLIENT_SECRET &&
      isExpiring(conn, 5 * 60 * 1000)
    ) {
      const r = await fetchWithTimeout(
        "https://open.tiktokapis.com/v2/oauth/token/",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_key: env.TIKTOK_CLIENT_KEY,
            client_secret: env.TIKTOK_CLIENT_SECRET,
            grant_type: "refresh_token",
            refresh_token: conn.refresh_token,
          }),
        },
        10000
      );
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        conn.access_token = j.access_token;
        if (j.refresh_token) conn.refresh_token = j.refresh_token;
        if (j.expires_in) {
          conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
        }
        await persistRefreshedToken(ctx, conn);
      } else {
        console.error(
          `TikTok refresh ditolak (${conn.username}):`,
          j.error_description || j.error || r.status
        );
      }
    }

    // Threads: refresh memakai access_token long-lived yang masih
    // berlaku (tidak ada refresh_token), hanya bila dekat kedaluwarsa.
    if (conn.platform === "Threads" && conn.access_token) {
      if (isExpiring(conn, 7 * 24 * 3600 * 1000)) {
        const r = await fetchWithTimeout(
          "https://graph.threads.net/refresh_access_token" +
            `?grant_type=th_refresh_token&access_token=${encodeURIComponent(conn.access_token)}`,
          {},
          10000
        );
        const j = await r.json().catch(() => ({}));
        if (j.access_token) {
          conn.access_token = j.access_token;
          if (j.expires_in) {
            conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
          }
          await persistRefreshedToken(ctx, conn);
        } else if (j.error) {
          console.error(
            "Threads token refresh failed:",
            j.error.message || "unknown error"
          );
        }
      }
    }

    if (
      conn.platform === "Instagram" &&
      conn.refresh_token &&
      env.META_APP_ID &&
      env.META_APP_SECRET &&
      isExpiring(conn, 7 * 24 * 3600 * 1000)
    ) {
      const r = await fetchWithTimeout(
        "https://graph.facebook.com/v21.0/oauth/access_token" +
          "?grant_type=fb_exchange_token" +
          `&client_id=${encodeURIComponent(env.META_APP_ID)}` +
          `&client_secret=${encodeURIComponent(env.META_APP_SECRET)}` +
          `&fb_exchange_token=${encodeURIComponent(conn.access_token)}`,
        {},
        10000
      );
      const j = await r.json().catch(() => ({}));
      if (j.access_token) {
        conn.access_token = j.access_token;
        if (j.expires_in) {
          conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
        }
        await persistRefreshedToken(ctx, conn);
      } else if (j.error) {
        console.error(
          "Instagram token refresh failed:",
          j.error.message || "unknown error"
        );
      }
    }
  } catch (e) {
    console.error(
      `Token refresh failed for ${conn.platform} (${conn.username}):`,
      e.message
    );
  }
  return conn.access_token;
}

/* ============================ tulis inbox ============================ */

function inList(values) {
  return `in.(${values
    .map((v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
    .join(",")})`;
}

/**
 * Port inboxSyncBatch_ GAS: komentar baru di-insert (status
 * Unreplied), yang sudah ada hanya diperbarui like/reply count +
 * parent/msg_type — reply_text/status/is_read TIDAK ditimpa.
 * parent_id yang induknya tidak ada di DB maupun batch di-null-kan
 * (FK unified_inbox.parent_id; di Sheets tidak ada FK).
 */
async function writeInboxBatch(db, comments) {
  const list = (comments || []).filter((c) => c && c.msg_id);
  if (!list.length) return { success: true, added: 0, updated: 0 };
  const ids = [...new Set(list.map((c) => String(c.msg_id)))];
  const parentIds = [
    ...new Set(list.map((c) => c.parent_id).filter(Boolean).map(String)),
  ];
  const existingRows =
    (await db.select(
      "unified_inbox",
      `select=msg_id&msg_id=${inList([...new Set([...ids, ...parentIds])])}`
    )) || [];
  const existing = new Set(existingRows.map((r) => String(r.msg_id)));
  const batchIds = new Set(ids);

  const toInsert = [];
  const updates = [];
  const seen = new Set();
  for (const c of list) {
    const id = String(c.msg_id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (!existing.has(id)) {
      const parentId =
        c.parent_id && (existing.has(String(c.parent_id)) || batchIds.has(String(c.parent_id)))
          ? String(c.parent_id)
          : null;
      toInsert.push({
        msg_id: id,
        brand_name: c.brand_name || null,
        platform: c.platform || null,
        post_id: c.post_id || null,
        post_title: c.post_title || null,
        sender_username: c.sender_username || null,
        comment_text: c.comment_text || null,
        reply_text: null,
        status: "Unreplied",
        received_at: c.received_at || null,
        msg_type: c.msg_type || "comment",
        parent_id: parentId,
        is_read: false,
        like_count: Number(c.like_count) || 0,
        reply_count: Number(c.reply_count) || 0,
        is_hidden: false,
        is_deleted: false,
        reported: false,
        platform_reply_id: null,
      });
      existing.add(id);
    } else {
      const patch = {};
      if (c.like_count !== undefined && c.like_count !== null) {
        patch.like_count = Number(c.like_count) || 0;
      }
      if (c.reply_count !== undefined && c.reply_count !== null) {
        patch.reply_count = Number(c.reply_count) || 0;
      }
      if (c.parent_id && existing.has(String(c.parent_id))) {
        patch.parent_id = String(c.parent_id);
      }
      if (c.msg_type) patch.msg_type = c.msg_type;
      if (Object.keys(patch).length) updates.push({ id, patch });
    }
  }
  if (toInsert.length) {
    await db.insert("unified_inbox", toInsert, { returning: false });
  }
  let updated = 0;
  await Promise.all(
    updates.map(async ({ id, patch }) => {
      try {
        await db.update("unified_inbox", `msg_id=${eq(id)}`, patch, {
          returning: false,
        });
        updated++;
      } catch {
        /* satu baris gagal tidak menggagalkan batch */
      }
    })
  );
  return { success: true, added: toInsert.length, updated };
}

/* ============================ mode: feeds ============================ */

async function modeFeeds(ctx, allConns, platform) {
  const targetConns =
    platform && platform !== "ALL"
      ? allConns.filter((c) => c.platform === platform)
      : allConns;

  const feedTasks = targetConns.map(async (conn) => {
    if (!conn.access_token) return [];
    const token = await ensureFreshToken(ctx, conn);
    const posts = [];
    try {
      if (conn.platform === "YouTube") {
        const chEndpoint = conn.platform_user_id
          ? `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${encodeURIComponent(conn.platform_user_id)}`
          : "https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true";
        const chRes = await fetchWithTimeout(chEndpoint, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const chJson = await chRes.json().catch(() => ({}));
        const uploadsPlaylistId =
          chJson.items &&
          chJson.items[0] &&
          chJson.items[0].contentDetails &&
          chJson.items[0].contentDetails.relatedPlaylists &&
          chJson.items[0].contentDetails.relatedPlaylists.uploads;
        let videoIds = [];
        if (uploadsPlaylistId) {
          const plRes = await fetchWithTimeout(
            `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsPlaylistId)}&maxResults=12`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          const plJson = await plRes.json().catch(() => ({}));
          videoIds = (plJson.items || [])
            .map((i) => i.contentDetails && i.contentDetails.videoId)
            .filter(Boolean);
        }
        if (videoIds.length > 0) {
          const vRes = await fetchWithTimeout(
            `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails,status&id=${videoIds.join(",")}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          const vJson = await vRes.json().catch(() => ({}));
          for (const v of vJson.items || []) {
            posts.push({
              id: v.id,
              platform: "YouTube",
              brand_name: conn.brand_name,
              username: conn.username,
              title: (v.snippet && v.snippet.title) || "YouTube Video",
              caption: (v.snippet && v.snippet.description) || "",
              thumbnail:
                (v.snippet &&
                  v.snippet.thumbnails &&
                  ((v.snippet.thumbnails.high && v.snippet.thumbnails.high.url) ||
                    (v.snippet.thumbnails.default &&
                      v.snippet.thumbnails.default.url))) ||
                "",
              published_at: (v.snippet && v.snippet.publishedAt) || "",
              views: parseInt((v.statistics && v.statistics.viewCount) || 0),
              likes: parseInt((v.statistics && v.statistics.likeCount) || 0),
              comments: parseInt((v.statistics && v.statistics.commentCount) || 0),
              permalink: `https://youtube.com/watch?v=${v.id}`,
            });
          }
        }
      }

      if (conn.platform === "Instagram" && conn.platform_user_id) {
        const igRes = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(conn.platform_user_id)}/media` +
            "?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count" +
            `&limit=12&access_token=${encodeURIComponent(token)}`
        );
        const igJson = await igRes.json().catch(() => ({}));
        for (const m of igJson.data || []) {
          posts.push({
            id: m.id,
            platform: "Instagram",
            brand_name: conn.brand_name,
            username: conn.username,
            title: (m.caption || "Instagram Post").split("\n")[0].slice(0, 60),
            caption: m.caption || "",
            thumbnail: m.thumbnail_url || m.media_url || "",
            published_at: m.timestamp || "",
            views: 0,
            likes: parseInt(m.like_count || 0),
            comments: parseInt(m.comments_count || 0),
            permalink: m.permalink || "",
          });
        }
      }

      if (conn.platform === "Threads") {
        const thRes = await fetchWithTimeout(
          "https://graph.threads.net/v1.0/me/threads" +
            "?fields=id,text,media_type,media_url,permalink,timestamp&limit=12" +
            `&access_token=${encodeURIComponent(token)}`
        );
        const thJson = await thRes.json().catch(() => ({}));
        for (const t of thJson.data || []) {
          posts.push({
            id: t.id,
            platform: "Threads",
            brand_name: conn.brand_name,
            username: conn.username,
            title: (t.text || "Threads Post").slice(0, 65),
            caption: t.text || "",
            thumbnail: t.media_url || "",
            published_at: t.timestamp || "",
            views: 0,
            likes: 0,
            comments: 0,
            permalink: t.permalink || "",
          });
        }
      }

      if (conn.platform === "TikTok") {
        const ttRes = await fetchWithTimeout(
          "https://open.tiktokapis.com/v2/video/list/?fields=id,title,cover_image_url,share_url,create_time,view_count,like_count,comment_count,share_count",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ max_count: 12 }),
          }
        );
        const ttJson = await ttRes.json().catch(() => ({}));
        for (const v of (ttJson.data && ttJson.data.videos) || []) {
          posts.push({
            id: v.id,
            platform: "TikTok",
            brand_name: conn.brand_name,
            username: conn.username,
            title: v.title || "TikTok Video",
            caption: v.title || "",
            thumbnail: v.cover_image_url || "",
            published_at: v.create_time
              ? new Date(v.create_time * 1000).toISOString()
              : "",
            views: parseInt(v.view_count || 0),
            likes: parseInt(v.like_count || 0),
            comments: parseInt(v.comment_count || 0),
            shares: parseInt(v.share_count || 0),
            permalink: v.share_url || "",
          });
        }
      }
    } catch (err) {
      console.error(`Feeds ${conn.platform} error:`, err.message);
    }
    return posts;
  });

  const results = await Promise.all(feedTasks);
  return {
    success: true,
    posts: results.flat(),
    connectedCount: targetConns.length,
  };
}

/* ========================== mode: analytics ========================== */

/**
 * Persist metrik analytics (best-effort): content_metrics per
 * postingan + account_metrics snapshot harian. account_metrics
 * butuh account_id FK ke accounts — dicari per brand+platform
 * (username cocok diutamakan); bila belum ada baris accounts
 * untuk koneksi ini, barisnya dibuat otomatis (id deterministik
 * per conn_id) supaya snapshot tidak lagi dilewati diam-diam.
 * Baris accounts lama tidak diubah.
 */
async function persistAnalyticsBatch(ctx, jobs) {
  const out = { contentMetrics: 0, accountMetrics: 0, skippedAccountMetrics: 0 };
  if (!jobs.length) return out;
  const allRows = jobs.flatMap((j) => j.metricRows || []);
  if (allRows.length) {
    const res = await saveContentMetrics(ctx.db, allRows, null);
    out.contentMetrics = (res.added || 0) + (res.updated || 0);
  }
  const accounts =
    (await ctx.db.select(
      "accounts",
      "select=account_id,username,brand_name,platform"
    )) || [];
  const strip = (x) => String(x || "").replace(/^@/, "").toLowerCase();
  const date = jakartaParts().date;
  const newAccounts = [];
  const metricUpserts = [];
  for (const job of jobs) {
    const { conn, followers, totalViews } = job;
    const scoped = accounts.filter(
      (a) => a.brand_name === conn.brand_name && a.platform === conn.platform
    );
    let account =
      scoped.find((a) => strip(a.username) === strip(conn.username)) ||
      (scoped.length === 1 ? scoped[0] : null);
    if (!account) {
      const accountId = conn.conn_id
        ? `oauth_${conn.conn_id}`
        : `oauth_${conn.brand_name}_${conn.platform}_${strip(conn.username)}`
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "_");
      account = { account_id: accountId, username: conn.username };
      newAccounts.push({
        account_id: accountId,
        brand_name: conn.brand_name,
        platform: conn.platform,
        account_name: conn.username || null,
        username: conn.username || null,
        current_followers: followers ?? null,
        account_status: "Connected",
        updated_at: new Date().toISOString(),
      });
      accounts.push({ ...account, brand_name: conn.brand_name, platform: conn.platform });
    }
    metricUpserts.push({
      metric_id: `acct_${account.account_id}_${date}`,
      account_id: account.account_id,
      date,
      followers: followers ?? null,
      total_views: totalViews ?? null,
      updated_at: new Date().toISOString(),
    });
  }
  const dedup = (rows, key) => [...new Map(rows.map((r) => [r[key], r])).values()];
  const newAcc = dedup(newAccounts, "account_id");
  if (newAcc.length)
    await ctx.db.upsert("accounts", newAcc, "account_id", { returning: false });
  const metUp = dedup(metricUpserts, "metric_id");
  if (metUp.length) {
    await ctx.db.upsert("account_metrics", metUp, "metric_id", {
      returning: false,
    });
    out.accountMetrics = metUp.length;
  }
  return out;
}


/* ================= YouTube Analytics (retensi asli) =================
 * Scope yt-analytics.readonly ditambahkan ke connect 27 Des 2026.
 * Token lama tanpa scope itu ditolak 403 insufficientPermissions:
 * tampilkan jujur perlu reconnect, bukan 0 palsu. */
export function parseIsoDuration(iso) {
  const m = String(iso || "").match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return null;
  return (+(m[1]||0))*3600 + (+(m[2]||0))*60 + (+(m[3]||0));
}
export function ytAnalyticsUrl({ channelId, metrics, dimensions, filters, maxResults }) {
  const q = new URLSearchParams({
    ids: channelId ? `channel==${channelId}` : "channel==MINE",
    startDate: "2005-02-14",
    endDate: new Date().toISOString().slice(0, 10),
    metrics,
  });
  if (dimensions) q.set("dimensions", dimensions);
  if (filters) q.set("filters", filters);
  if (maxResults) q.set("maxResults", String(maxResults));
  return `https://youtubeanalytics.googleapis.com/v2/reports?${q}`;
}
async function ytAnalyticsFetch(token, url) {
  const res = await fetchWithTimeout(url, { headers: { Authorization: `Bearer ${token}` } });
  const j = await res.json().catch(() => ({}));
  if (j.error) {
    const reason = ((j.error.errors || [])[0] || {}).reason || "";
    const scopeErr = res.status === 403 && /insufficient|forbidden/i.test(reason + " " + (j.error.message || ""));
    return { error: j.error.message || `HTTP ${res.status}`, needsReconnect: scopeErr };
  }
  const cols = (j.columnHeaders || []).map((c) => c.name);
  const rows = (j.rows || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
  return { rows };
}
/* Retensi per video satu panggilan: averageViewPercentage = % video
 * rata-rata ditonton, averageViewDuration = detik rata-rata ditonton. */
async function fetchYouTubeRetention(token, channelId, videoIds) {
  if (!videoIds.length) return { byVideo: new Map() };
  const out = await ytAnalyticsFetch(token, ytAnalyticsUrl({
    channelId,
    metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage",
    dimensions: "video",
    filters: `video==${videoIds.join(",")}`,
    maxResults: videoIds.length,
  }));
  if (out.error) return out;
  const byVideo = new Map();
  for (const r of out.rows) byVideo.set(r.video, {
    avgViewPercentage: r.averageViewPercentage != null ? Math.round(r.averageViewPercentage * 10) / 10 : null,
    avgViewDurationSec: r.averageViewDuration != null ? Math.round(r.averageViewDuration) : null,
    estimatedMinutesWatched: r.estimatedMinutesWatched != null ? Math.round(r.estimatedMinutesWatched) : null,
  });
  return { byVideo };
}
/* Swipe away tidak disediakan API sebagai metrik langsung. Turunan
 * jujur dari kurva audienceWatchRatio: penonton yang masih menonton
 * di ~3 detik pertama (elapsedVideoTimeRatio = 3/durasi); sisanya
 * dianggap swipe away. Diberi label estimasi turunan kurva. */
export function swipeAwayFromCurve(rows, durationSec) {
  if (!rows || !rows.length || !durationSec) return null;
  const target = Math.min(3 / durationSec, 0.1);
  let best = null;
  for (const r of rows) {
    const x = Number(r.elapsedVideoTimeRatio);
    if (!Number.isFinite(x)) continue;
    if (!best || Math.abs(x - target) < Math.abs(best.x - target)) best = { x, ratio: Number(r.audienceWatchRatio) };
  }
  if (!best || !Number.isFinite(best.ratio)) return null;
  const stayed = Math.min(100, Math.max(0, best.ratio * 100));
  return { stayedPct: Math.round(stayed * 10) / 10, swipeAwayPct: Math.round((100 - stayed) * 10) / 10, atRatio: best.x };
}
/* Status privasi konten apa adanya dari API resmi:
 * - YouTube: status.privacyStatus (public/unlisted/private) +
 *   status.publishAt masa depan = terjadwal.
 * - TikTok: privacy_level bila API mengembalikannya; bila tidak,
 *   video.list memang hanya mengembalikan video publik (dokumen
 *   Display API), jadi publik dengan catatan sumbernya.
 * - Instagram/Threads: Graph API tidak menyediakan field privasi
 *   per media/post, jadi null = tidak diketahui, jangan dikarang. */
export function contentPrivacy(platform, raw = {}) {
  if (platform === "YouTube") {
    const st = raw.status || {};
    if (st.publishAt && Date.parse(st.publishAt) > Date.now())
      return { privacy: "scheduled", privacyNote: `Terjadwal terbit ${st.publishAt} (YouTube status.publishAt).` };
    const v = String(st.privacyStatus || "").toLowerCase();
    return ["public", "unlisted", "private"].includes(v)
      ? { privacy: v, privacyNote: "Dari YouTube status.privacyStatus." }
      : { privacy: null, privacyNote: "YouTube tidak mengembalikan privacyStatus untuk video ini." };
  }
  if (platform === "TikTok") {
    const map = { PUBLIC_TO_EVERYONE: "public", MUTUAL_FOLLOW_FRIENDS: "friends", FOLLOWER_OF_CREATOR: "followers", SELF_ONLY: "private" };
    const v = map[String(raw.privacy_level || "").toUpperCase()];
    return v
      ? { privacy: v, privacyNote: "Dari TikTok privacy_level." }
      : { privacy: "public", privacyNote: "TikTok video.list hanya mengembalikan video publik; privacy_level tidak disediakan Display API." };
  }
  if (platform === "Instagram")
    return { privacy: null, privacyNote: "Media ini terbit di akun, tetapi Instagram Graph API tidak menyediakan status privasi per media." };
  if (platform === "Threads")
    return { privacy: null, privacyNote: "Post ini terbit di akun, tetapi Threads API tidak menyediakan status privasi per post." };
  return { privacy: null, privacyNote: "Status privasi tidak tersedia dari API platform." };
}
async function modeYouTubeRetention(ctx, allConns, params) {
  const videoId = String(params.videoId || "").trim();
  if (!/^[\w-]{6,20}$/.test(videoId)) return { success: false, error: "videoId tidak valid" };
  const yt = allConns.filter((c) => c.platform === "YouTube" && c.access_token);
  const conn = yt.find((c) => params.username && c.username === params.username) || yt[0];
  if (!conn) return { success: true, available: false, needsReconnect: false, note: "Tidak ada akun YouTube terhubung." };
  const token = await ensureFreshToken(ctx, conn);
  const durationSec = params.durationSec ? Number(params.durationSec) : null;
  const [sum, curve] = await Promise.all([
    ytAnalyticsFetch(token, ytAnalyticsUrl({ channelId: conn.platform_user_id,
      metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage",
      filters: `video==${videoId}` })),
    ytAnalyticsFetch(token, ytAnalyticsUrl({ channelId: conn.platform_user_id,
      metrics: "audienceWatchRatio,relativeRetentionPerformance",
      dimensions: "elapsedVideoTimeRatio", filters: `video==${videoId}` })),
  ]);
  if (sum.error || curve.error) {
    const e = sum.error ? sum : curve;
    return { success: true, available: false, needsReconnect: !!e.needsReconnect,
      note: e.needsReconnect
        ? "Akun YouTube ini terhubung sebelum izin retensi ditambahkan. Hubungkan ulang akunnya supaya data retensi & swipe away muncul."
        : `YouTube Analytics: ${e.error}` };
  }
  const r = sum.rows[0] || {};
  return { success: true, available: true, needsReconnect: false, videoId,
    avgViewPercentage: r.averageViewPercentage != null ? Math.round(r.averageViewPercentage * 10) / 10 : null,
    avgViewDurationSec: r.averageViewDuration != null ? Math.round(r.averageViewDuration) : null,
    estimatedMinutesWatched: r.estimatedMinutesWatched != null ? Math.round(r.estimatedMinutesWatched) : null,
    swipe: swipeAwayFromCurve(curve.rows, durationSec),
    curvePoints: curve.rows.length };
}

async function modeAnalytics(ctx, allConns) {
  const summary = {
    totalFollowers: 0,
    totalViews: 0,
    totalLikes: 0,
    totalComments: 0,
    totalShares: 0,
    avgEngagementRate: "0.00",
    avgRetentionScore: 0,
    retentionIsEstimate: true,
    avgRetentionScoreEstimated: true,
    byPlatform: {
      YouTube: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false, accounts: [] },
      Instagram: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false, accounts: [] },
      TikTok: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false, followersAvailable: false, viewsAvailable: false, metricsNote: "", accounts: [] },
      Threads: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false, accounts: [] },
    },
    topPosts: [],
    insights: [],
    persisted: { contentMetrics: 0, accountMetrics: 0, skippedAccountMetrics: 0 },
  };
  const apiWarnings = [];
  const apiNotes = [];
  const persistJobs = [];
  /* Mode banyak akun (Semua Brand) menabrak batas subrequest
   * Worker bila tiap akun menarik semua endpoint per postingan.
   * Mode hemat: channel YouTube di-batch, insight per postingan
   * Threads/IG dan video.list TikTok dilewati, persist di-batch.
   * Mode brand tunggal (sedikit koneksi) tetap jalur penuh. */
  const lean = allConns.length > 6;
  const ytPrefetch = new Map();
  if (lean) {
    const ytConns = allConns.filter(
      (c) => c.platform === "YouTube" && c.platform_user_id && c.access_token
    );
    if (ytConns.length > 1) {
      try {
        const batchToken = await ensureFreshToken(ctx, ytConns[0]);
        const ids = [...new Set(ytConns.map((c) => c.platform_user_id))];
        const chRes = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&id=" +
            ids.map(encodeURIComponent).join(","),
          { headers: { Authorization: `Bearer ${batchToken}` } }
        );
        const chJson = await chRes.json().catch(() => ({}));
        const byId = new Map((chJson.items || []).map((i) => [i.id, i]));
        const videoIdsByConn = new Map();
        await Promise.all(
          ytConns.map(async (c) => {
            const item = byId.get(c.platform_user_id);
            if (!item) return;
            ytPrefetch.set(c.conn_id, { channelItem: item, videos: [] });
            const uploadsId =
              item.contentDetails &&
              item.contentDetails.relatedPlaylists &&
              item.contentDetails.relatedPlaylists.uploads;
            if (!uploadsId) return;
            const plRes = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=5`,
              { headers: { Authorization: `Bearer ${batchToken}` } }
            );
            const plJson = await plRes.json().catch(() => ({}));
            videoIdsByConn.set(
              c.conn_id,
              (plJson.items || [])
                .map((x) => x.contentDetails && x.contentDetails.videoId)
                .filter(Boolean)
            );
          })
        );
        const allVideoIds = [...new Set([...videoIdsByConn.values()].flat())].slice(0, 50);
        if (allVideoIds.length) {
          const vRes = await fetchWithTimeout(
            `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails,status&id=${allVideoIds.join(",")}`,
            { headers: { Authorization: `Bearer ${batchToken}` } }
          );
          const vJson = await vRes.json().catch(() => ({}));
          const vById = new Map((vJson.items || []).map((v) => [v.id, v]));
          for (const [connId, vids] of videoIdsByConn) {
            const pre = ytPrefetch.get(connId);
            if (pre) pre.videos = vids.map((id) => vById.get(id)).filter(Boolean);
          }
        }
      } catch (err) {
        apiWarnings.push(`YouTube batch: ${err.message}`);
        ytPrefetch.clear();
      }
    }
  }

  const analyticsTasks = allConns.map(async (conn) => {
    /* Satu entri per akun terhubung di byPlatform[p].accounts —
     * mode Semua Brand menampilkan SEMUA akun, bukan koneksi
     * pertama saja; angka byPlatform adalah agregatnya. */
    const acct = summary.byPlatform[conn.platform]
      ? {
          username: conn.username,
          brand_name: conn.brand_name,
          conn_id: conn.conn_id || null,
          connected: false,
          followers: null,
          views: 0,
          engagement: 0,
          posts: 0,
          retention: 0,
          retentionEstimated: true,
        }
      : null;
    if (acct) summary.byPlatform[conn.platform].accounts.push(acct);
    if (!conn.access_token) return;
    const ytPre = ytPrefetch.get(conn.conn_id) || null;
    const token = ytPre ? conn.access_token : await ensureFreshToken(ctx, conn);
    const p = conn.platform;
    const metricRows = [];
    let followers = null;
    let accountTotalViews = null;
    try {
      if (p === "YouTube") {
        let channelItem = ytPre ? ytPre.channelItem : null;
        if (!channelItem) {
        const chUrl = conn.platform_user_id
          ? `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&id=${encodeURIComponent(conn.platform_user_id)}`
          : "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true";
        const chRes = await fetchWithTimeout(chUrl, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const chJson = await chRes.json().catch(() => ({}));
        if (chJson.error) {
          apiWarnings.push(`YouTube (${conn.username}): ${chJson.error.message}`);
          return;
        }
        channelItem = chJson.items && chJson.items[0];
        }
        if (!channelItem) {
          apiWarnings.push(
            `YouTube (${conn.username}): Channel tidak ditemukan pada akun Google ini. Pastikan memilih Brand Account channel saat login OAuth.`
          );
          return;
        }
        summary.byPlatform.YouTube.connected = true;
        if (acct) acct.connected = true;
        const subs = parseInt(
          (channelItem.statistics && channelItem.statistics.subscriberCount) || 0
        );
        const chTotalViews = parseInt(
          (channelItem.statistics && channelItem.statistics.viewCount) || 0
        );
        followers = subs;
        if (acct) acct.followers = subs;
        accountTotalViews = chTotalViews;
        summary.totalFollowers += subs;
        summary.byPlatform.YouTube.followers += subs;

        const uploadsId =
          channelItem.contentDetails &&
          channelItem.contentDetails.relatedPlaylists &&
          channelItem.contentDetails.relatedPlaylists.uploads;
        let ids = [];
        if (ytPre) {
          ids = ytPre.videos.map((v) => v.id);
        } else if (uploadsId) {
          const plRes = await fetchWithTimeout(
            `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=25`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          const plJson = await plRes.json().catch(() => ({}));
          ids = (plJson.items || [])
            .map((x) => x.contentDetails && x.contentDetails.videoId)
            .filter(Boolean);
        }
        if (ids.length > 0) {
          let vItems = ytPre ? ytPre.videos : null;
          if (!vItems) {
            const vRes = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics,contentDetails,status&id=${ids.join(",")}`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            const vJson = await vRes.json().catch(() => ({}));
            vItems = vJson.items || [];
          }
          /* Retensi asli YouTube Analytics (scope yt-analytics.readonly).
           * Mode lean (Semua Brand) dilewati demi batas subrequest;
           * modal detail menariknya per video lewat mode yt_retention. */
          let ytRetention = { byVideo: new Map() };
          if (!lean) {
            ytRetention = await fetchYouTubeRetention(token, conn.platform_user_id, vItems.map((v) => v.id));
            if (ytRetention.error) {
              summary.byPlatform.YouTube.retentionAvailable = false;
              if (ytRetention.needsReconnect) {
                summary.byPlatform.YouTube.retentionNeedsReconnect = true;
                apiNotes.push(`Retensi YouTube (${conn.username}) belum bisa ditarik: akun terhubung sebelum izin retensi ada, hubungkan ulang akunnya.`);
              } else apiWarnings.push(`YouTube Analytics (${conn.username}): ${ytRetention.error}`);
              ytRetention = { byVideo: new Map() };
            } else if (ytRetention.byVideo.size) {
              summary.byPlatform.YouTube.retentionAvailable = true;
            }
          }
          const realRetPcts = [];
          for (const v of vItems) {
            const views = parseInt((v.statistics && v.statistics.viewCount) || 0);
            const likes = parseInt((v.statistics && v.statistics.likeCount) || 0);
            const comments = parseInt(
              (v.statistics && v.statistics.commentCount) || 0
            );
            const eng = likes + comments;
            const er = views > 0 ? (eng / views) * 100 : 0;
            // ESTIMASI dari engagement rate — hanya bila retensi asli
            // YouTube Analytics tidak tersedia (scope belum ada/lean).
            const estRetention = views > 0 ? Math.min(94, Math.round(48 + er * 3.8)) : 0;
            const ret = ytRetention.byVideo.get(v.id) || null;
            const durationSec = parseIsoDuration(v.contentDetails && v.contentDetails.duration);
            if (ret && ret.avgViewPercentage != null) realRetPcts.push(ret.avgViewPercentage);
            summary.totalViews += views;
            summary.totalLikes += likes;
            summary.totalComments += comments;
            summary.byPlatform.YouTube.views += views;
            if (acct) { acct.views += views; acct.engagement += eng; acct.posts += 1; }
            summary.byPlatform.YouTube.engagement += eng;
            summary.byPlatform.YouTube.posts += 1;
            if (!realRetPcts.length) summary.byPlatform.YouTube.retention = estRetention;
            summary.topPosts.push({
              platform: "YouTube",
              brand: conn.brand_name,
              username: conn.username,
              title: (v.snippet && v.snippet.title) || "YouTube Video",
              url: "https://www.youtube.com/watch?v=" + v.id,
              thumbnail: (v.snippet && v.snippet.thumbnails && ((v.snippet.thumbnails.medium || v.snippet.thumbnails.default || {}).url)) || null,
              likes, comments, shares: null,
              date: (v.snippet && v.snippet.publishedAt) || null,
              format: durationSec && durationSec <= 180 ? "Shorts" : "Video",
              videoId: v.id,
              durationSec,
              ...contentPrivacy("YouTube", v),
              views,
              engagement: eng,
              er: er.toFixed(2) + "%",
              retention: ret && ret.avgViewPercentage != null ? ret.avgViewPercentage + "%" : estRetention + "%",
              retentionEstimated: !(ret && ret.avgViewPercentage != null),
              avgViewPercentage: ret ? ret.avgViewPercentage : null,
              avgViewDurationSec: ret ? ret.avgViewDurationSec : null,
              estimatedMinutesWatched: ret ? ret.estimatedMinutesWatched : null,
            });
            metricRows.push({
              metric_id: `youtube_${v.id}`,
              brand_name: conn.brand_name,
              platform: "YouTube",
              views,
              likes,
              comments,
              published_at: (v.snippet && v.snippet.publishedAt) || null,
            });
          }
          if (realRetPcts.length) {
            /* Retensi per akun = rata-rata akun INI saja (filter akun
             * frontend); agregat platform tetap di byPlatform. */
            const acctRetention = Math.round(realRetPcts.reduce((a, b) => a + b, 0) / realRetPcts.length);
            summary.byPlatform.YouTube.retention = acctRetention;
            summary.byPlatform.YouTube.retentionEstimated = false;
            if (acct) { acct.retention = acctRetention; acct.retentionEstimated = false; }
          }
        } else if (chTotalViews > 0) {
          summary.totalViews += chTotalViews;
          summary.byPlatform.YouTube.views += chTotalViews;
          if (acct) acct.views += chTotalViews;
        }
      }

      if (p === "Instagram") {
        let igUserId = conn.platform_user_id;
        if (!igUserId) {
          const pgRes = await fetchWithTimeout(
            "https://graph.facebook.com/v21.0/me/accounts" +
              "?fields=instagram_business_account{id,username}" +
              `&access_token=${encodeURIComponent(token)}`
          );
          const pgJson = await pgRes.json().catch(() => ({}));
          const linked = (pgJson.data || []).find(
            (pg) => pg.instagram_business_account
          );
          if (linked) igUserId = linked.instagram_business_account.id;
        }
        if (!igUserId) {
          apiWarnings.push(
            `Instagram (${conn.username}): Akun IG Business belum tertaut ke Facebook Page.`
          );
          return;
        }
        const [profRes, mediaRes] = await Promise.all([
          fetchWithTimeout(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}` +
              `?fields=followers_count,media_count&access_token=${encodeURIComponent(token)}`
          ),
          fetchWithTimeout(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media` +
              "?fields=id,caption,like_count,comments_count,media_type,media_product_type,permalink,thumbnail_url,media_url,timestamp&limit=20" +
              `&access_token=${encodeURIComponent(token)}`
          ),
        ]);
        const profJson = await profRes.json().catch(() => ({}));
        if (profJson.error) {
          apiWarnings.push(`Instagram (${conn.username}): ${profJson.error.message}`);
          return;
        }
        summary.byPlatform.Instagram.connected = true;
        if (acct) acct.connected = true;
        const foll = parseInt(profJson.followers_count || 0);
        followers = foll;
        if (acct) acct.followers = foll;
        summary.totalFollowers += foll;
        summary.byPlatform.Instagram.followers += foll;

        const mediaJson = await mediaRes.json().catch(() => ({}));
        const mediaItems = (mediaJson.data || []).slice(0, 10);
        const reachResults = lean
          ? mediaItems.map(() => 0)
          : await Promise.all(
          mediaItems.map(async (m) => {
            try {
              const insRes = await fetchWithTimeout(
                `https://graph.facebook.com/v21.0/${encodeURIComponent(m.id)}/insights` +
                  `?metric=reach&access_token=${encodeURIComponent(token)}`,
                {},
                8000
              );
              const insJson = await insRes.json().catch(() => ({}));
              return parseInt(
                (insJson.data &&
                  insJson.data[0] &&
                  insJson.data[0].values &&
                  insJson.data[0].values[0] &&
                  insJson.data[0].values[0].value) ||
                  0
              );
            } catch (e) {
              console.error(`Instagram reach fetch failed for media ${m.id}:`, e.message);
              return 0;
            }
          })
        );
        let reachSum = 0;
        mediaItems.forEach((m, idx) => {
          const reach = reachResults[idx] || 0;
          reachSum += reach;
          const likes = parseInt(m.like_count || 0);
          const comments = parseInt(m.comments_count || 0);
          const eng = likes + comments;
          const denom = reach > 0 ? reach : foll > 0 ? foll : 100;
          const er = (eng / denom) * 100;
          const estRetention = reach > 0 ? Math.min(92, Math.round(45 + er * 4)) : 0;
          summary.totalViews += reach;
          summary.totalLikes += likes;
          summary.totalComments += comments;
          summary.byPlatform.Instagram.views += reach;
          if (acct) { acct.views += reach; acct.engagement += eng; acct.posts += 1; }
          summary.byPlatform.Instagram.engagement += eng;
          summary.byPlatform.Instagram.posts += 1;
          summary.byPlatform.Instagram.retention = estRetention;
          summary.topPosts.push({
            platform: "Instagram",
            brand: conn.brand_name,
            username: conn.username,
            title: (m.caption || "Instagram Post").slice(0, 55),
            caption: m.caption || "",
            url: m.permalink || null,
            thumbnail: m.thumbnail_url || m.media_url || null,
            likes, comments, shares: null,
            date: m.timestamp || null,
            format: m.media_product_type === "REELS" ? "Reel" : (m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : m.media_type === "VIDEO" ? "Video" : "Foto"),
            ...contentPrivacy("Instagram", m),
            views: reach,
            engagement: eng,
            er: er.toFixed(2) + "%",
            retention: estRetention > 0 ? estRetention + "%" : "N/A",
            retentionEstimated: true,
          });
          metricRows.push({
            metric_id: `instagram_${m.id}`,
            instagram_media_id: String(m.id),
            brand_name: conn.brand_name,
            platform: "Instagram",
            views: reach,
            likes,
            comments,
            published_at: m.timestamp || null,
          });
        });
        accountTotalViews = reachSum;
      }

      if (p === "TikTok") {
        const tt = summary.byPlatform.TikTok;
        const markAccount = (connected) => {
          if (acct) acct.connected = connected;
          if (connected) tt.connected = true;
        };
        const scopeNote =
          "Data followers/views TikTok belum tersedia dari token lama: scope user.info.stats & video.list sudah disetujui, tetapi akun perlu dihubungkan ulang agar token membawa scope baru. Akun tetap terhubung untuk publish.";
        const ttUserInfo = async (fields) => {
          const r = await fetchWithTimeout(
            `https://open.tiktokapis.com/v2/user/info/?fields=${fields}`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          return r.json().catch(() => ({}));
        };

        // Coba field stats dulu (token hasil reconnect membawa scope
        // user.info.stats); bila ditolak, verifikasi token dengan
        // field basic agar token lama tidak disalahartikan mati.
        let uJson = await ttUserInfo(
          "open_id,display_name,follower_count,likes_count,video_count"
        );
        let statsOk = !(uJson.error && uJson.error.code !== "ok");
        if (!statsOk) {
          const basicJson = await ttUserInfo("open_id,display_name,avatar_url");
          if (basicJson.error && basicJson.error.code !== "ok") {
            // Field basic pun ditolak = token memang mati/ditolak.
            markAccount(false);
            apiWarnings.push(
              `TikTok (${conn.username}): ${basicJson.error.message || uJson.error.message}`
            );
            return;
          }
          uJson = basicJson;
        }
        markAccount(true);

        const userData = (uJson.data && uJson.data.user) || {};
        if (statsOk && userData.follower_count !== undefined) {
          const foll = parseInt(userData.follower_count || 0);
          followers = foll;
          if (acct) acct.followers = foll;
          summary.totalFollowers += foll;
          tt.followers += foll;
          tt.followersAvailable = true;
        } else {
          statsOk = false;
          tt.metricsNote = scopeNote;
          apiNotes.push(`TikTok (${conn.username}): ${scopeNote}`);
        }

        // video.list butuh scope video.list pada token hasil reconnect:
        // kegagalannya bukan offline, views saja yang tidak tersedia.
        const ttVideoList = async (fields) => {
          const r = await fetchWithTimeout(
            `https://open.tiktokapis.com/v2/video/list/?fields=${fields}`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ max_count: 20 }),
            }
          );
          return r.json().catch(() => ({}));
        };
        const ttFields = "id,title,cover_image_url,share_url,embed_link,create_time,duration,view_count,like_count,comment_count,share_count";
        let vJson = lean && !statsOk
          ? { error: { code: "scope_not_approved", message: "video.list scope belum ada di token lama" } }
          : await ttVideoList(ttFields + ",privacy_level");
        /* privacy_level tidak terdokumentasi di Display API: bila
         * field itu ditolak, ulangi tanpa field tersebut supaya
         * daftar video tetap masuk (status lalu dari sifat
         * video.list yang hanya video publik). */
        if (vJson.error && vJson.error.code !== "ok" && /privacy|field/i.test(String(vJson.error.message || ""))) {
          vJson = await ttVideoList(ttFields);
        }
        if (vJson.error && vJson.error.code !== "ok") {
          if (!tt.metricsNote) tt.metricsNote = scopeNote;
          if (statsOk) {
            apiNotes.push(`TikTok (${conn.username}): ${scopeNote}`);
          }
        } else {
          tt.viewsAvailable = true;
          let viewsSum = 0;
          for (const v of (vJson.data && vJson.data.videos) || []) {
            const views = parseInt(v.view_count || 0);
            viewsSum += views;
            const likes = parseInt(v.like_count || 0);
            const comments = parseInt(v.comment_count || 0);
            const shares = parseInt(v.share_count || 0);
            const eng = likes + comments + shares;
            const er = views > 0 ? (eng / views) * 100 : 0;
            const estRetention = views > 0 ? Math.min(95, Math.round(50 + er * 3.5)) : 0;
            summary.totalViews += views;
            summary.totalLikes += likes;
            summary.totalComments += comments;
            summary.totalShares += shares;
            tt.views += views;
            if (acct) { acct.views += views; acct.engagement += eng; acct.posts += 1; }
            tt.engagement += eng;
            tt.posts += 1;
            tt.retention = estRetention;
            summary.topPosts.push({
              platform: "TikTok",
              brand: conn.brand_name,
              username: conn.username,
              title: v.title || "TikTok Video",
              url: v.share_url || null,
              embed: v.embed_link || null,
              thumbnail: v.cover_image_url || null,
              likes, comments, shares,
              date: v.create_time ? new Date(v.create_time * 1000).toISOString() : null,
              format: "Video",
              durationSec: v.duration ? parseInt(v.duration) : null,
              ...contentPrivacy("TikTok", v),
              views,
              engagement: eng,
              er: er.toFixed(2) + "%",
              retention: estRetention + "%",
              retentionEstimated: true,
            });
            metricRows.push({
              metric_id: `tiktok_${v.id}`,
              brand_name: conn.brand_name,
              platform: "TikTok",
              views,
              likes,
              comments,
              shares,
              published_at: v.create_time
                ? new Date(v.create_time * 1000).toISOString()
                : null,
            });
          }
          accountTotalViews = viewsSum;
        }
      }

      if (p === "Threads") {
        const thIns = await fetchWithTimeout(
          "https://graph.threads.net/v1.0/me/threads_insights" +
            "?metric=views,likes,replies,reposts,followers_count" +
            `&access_token=${encodeURIComponent(token)}`
        );
        const thJson = await thIns.json().catch(() => ({}));
        if (thJson.error) {
          apiWarnings.push(`Threads (${conn.username}): ${thJson.error.message}`);
          return;
        }
        summary.byPlatform.Threads.connected = true;
        if (acct) acct.connected = true;
        for (const m of thJson.data || []) {
          const val = parseInt(
            (m.total_value && m.total_value.value) ||
              (m.values && m.values[0] && m.values[0].value) ||
              0
          );
          if (m.name === "followers_count") {
            followers = val;
            if (acct) acct.followers = val;
            summary.totalFollowers += val;
            summary.byPlatform.Threads.followers += val;
          } else if (m.name === "views") {
            accountTotalViews = val;
            if (acct) acct.views += val;
            summary.totalViews += val;
            summary.byPlatform.Threads.views += val;
          } else if (m.name === "likes") {
            summary.totalLikes += val;
            summary.byPlatform.Threads.engagement += val;
            if (acct) acct.engagement += val;
          } else if (m.name === "replies") {
            summary.totalComments += val;
            summary.byPlatform.Threads.engagement += val;
            if (acct) acct.engagement += val;
          } else if (m.name === "reposts") {
            summary.totalShares += val;
            summary.byPlatform.Threads.engagement += val;
            if (acct) acct.engagement += val;
          }
        }

        // Metrik per postingan: daftar thread terbaru + insights
        // tiap thread, disimpan ke content_metrics seperti platform
        // lain. Best-effort — gagal di sini tidak membatalkan
        // ringkasan level akun di atas.
        try {
          if (lean) throw Object.assign(new Error("lean"), { leanSkip: true });
          const listRes = await fetchWithTimeout(
            "https://graph.threads.net/v1.0/me/threads" +
              "?fields=id,text,timestamp,permalink&limit=10" +
              `&access_token=${encodeURIComponent(token)}`
          );
          const listJson = await listRes.json().catch(() => ({}));
          if (listJson.error) {
            apiWarnings.push(
              `Threads (${conn.username}): daftar postingan gagal: ${listJson.error.message}`
            );
          } else {
            const posts = (listJson.data || []).slice(0, 10);
            const insights = await Promise.all(
              posts.map(async (post) => {
                try {
                  const insRes = await fetchWithTimeout(
                    `https://graph.threads.net/v1.0/${encodeURIComponent(post.id)}/insights` +
                      "?metric=views,likes,replies,reposts,quotes" +
                      `&access_token=${encodeURIComponent(token)}`,
                    {},
                    8000
                  );
                  const insJson = await insRes.json().catch(() => ({}));
                  const vals = {};
                  for (const m of insJson.data || []) {
                    vals[m.name] = parseInt(
                      (m.total_value && m.total_value.value) ||
                        (m.values && m.values[0] && m.values[0].value) ||
                        0
                    );
                  }
                  return vals;
                } catch (e) {
                  console.error(
                    `Threads insights fetch failed for post ${post.id}:`,
                    e.message
                  );
                  return {};
                }
              })
            );
            posts.forEach((post, idx) => {
              const vals = insights[idx] || {};
              const views = vals.views || 0;
              const likes = vals.likes || 0;
              const comments = vals.replies || 0;
              const shares = (vals.reposts || 0) + (vals.quotes || 0);
              const eng = likes + comments + shares;
              summary.byPlatform.Threads.posts += 1;
              if (acct) acct.posts += 1;
              summary.topPosts.push({
                platform: "Threads",
                brand: conn.brand_name,
              username: conn.username,
                title: (post.text || "Threads Post").slice(0, 55),
                caption: post.text || "",
                url: post.permalink || null,
                thumbnail: null,
                likes, comments, shares,
                date: post.timestamp || null,
                format: "Post",
                ...contentPrivacy("Threads", post),
                views,
                engagement: eng,
                er:
                  views > 0 ? ((eng / views) * 100).toFixed(2) + "%" : "0.00%",
                retention: "N/A",
                retentionEstimated: true,
              });
              metricRows.push({
                metric_id: `threads_${post.id}`,
                brand_name: conn.brand_name,
                platform: "Threads",
                views,
                likes,
                comments,
                shares,
                published_at: post.timestamp || null,
              });
            });
          }
        } catch (e) {
          if (!e.leanSkip)
            apiWarnings.push(
              `Threads (${conn.username}): metrik per postingan gagal: ${e.message}`
            );
        }
      }
    } catch (err) {
      apiWarnings.push(`${p} (${conn.username}): ${err.message}`);
      return;
    }

    persistJobs.push({ conn, followers, totalViews: accountTotalViews, metricRows });
  });

  await Promise.all(analyticsTasks);
  /* Persist di-batch (bukan per akun) supaya mode Semua Brand
   * tidak kehabisan subrequest hanya untuk menyimpan metrik. */
  try {
    const persisted = await persistAnalyticsBatch(ctx, persistJobs);
    summary.persisted.contentMetrics += persisted.contentMetrics;
    summary.persisted.accountMetrics += persisted.accountMetrics;
    summary.persisted.skippedAccountMetrics += persisted.skippedAccountMetrics;
  } catch (err) {
    apiWarnings.push(`Metrik gagal disimpan: ${err.message}`);
  }
  for (const info of Object.values(summary.byPlatform)) {
    (info.accounts || []).sort((a, b) =>
      `${a.brand_name}|${a.username}`.localeCompare(`${b.brand_name}|${b.username}`)
    );
  }

  /* Agregat retensi platform dari retensi per akun (tertimbang konten),
   * bukan nilai akun terakhir yang selesai diproses. */
  for (const info of Object.values(summary.byPlatform)) {
    const withRet = (info.accounts || []).filter((a) => a.retention > 0);
    if (withRet.length) {
      const w = withRet.reduce((n, a) => n + Math.max(1, a.posts || 0), 0);
      info.retention = Math.round(withRet.reduce((n, a) => n + a.retention * Math.max(1, a.posts || 0), 0) / w);
      info.retentionEstimated = withRet.some((a) => a.retentionEstimated !== false);
    }
  }
  const totalEng = summary.totalLikes + summary.totalComments + summary.totalShares;
  summary.avgEngagementRate =
    summary.totalViews > 0
      ? ((totalEng / summary.totalViews) * 100).toFixed(2)
      : "0.00";
  const retValues = Object.values(summary.byPlatform)
    .map((x) => x.retention)
    .filter((r) => r > 0);
  summary.avgRetentionScore = retValues.length
    ? Math.round(retValues.reduce((a, b) => a + b, 0) / retValues.length)
    : 0;
  summary.topPosts.sort((a, b) => b.views - a.views);
  /* Simpan 80 teratas + 40 terbawah (unik): Bottom 10 + filter
   * tanggal/tabel Semua post frontend butuh pool lebih dalam. */
  const keepPosts = new Set([...summary.topPosts.slice(0, 80), ...summary.topPosts.slice(-40)]);
  summary.topPosts = summary.topPosts.filter((r) => keepPosts.has(r));

  for (const w of apiWarnings) summary.insights.push(`⚠️ ${w}`);
  for (const n of [...new Set(apiNotes)]) summary.insights.push(`ℹ️ ${n}`);
  if (summary.topPosts.length > 0) {
    summary.insights.push(
      `Konten performa tertinggi: "${summary.topPosts[0].title}" di ${summary.topPosts[0].platform} (${summary.topPosts[0].views.toLocaleString()} views, ER ${summary.topPosts[0].er}).`
    );
  }
  if (summary.avgRetentionScore > 0) {
    summary.insights.push(
      summary.byPlatform.YouTube.retentionEstimated === false ? `Rata-rata retensi YouTube asli (averageViewPercentage): ${summary.byPlatform.YouTube.retention}% dari video terhitung.` : `Rata-rata Hook & Watch Retention (ESTIMASI, bukan data retensi asli): ${summary.avgRetentionScore}% — ${summary.avgRetentionScore >= 65 ? "Sangat kuat, pertahankan pola 3 detik pertama!" : "Perkuat visual hook di 3 detik awal."}`
    );
  }
  if (allConns.length === 0) {
    summary.insights.push(
      "Belum ada akun OAuth berstatus Connected untuk brand ini. Klik 'Hubungkan' di panel kiri."
    );
  }
  return { success: true, summary };
}

/* ========================== mode: sync_inbox ========================== */

async function modeSyncInbox(ctx, allConns) {
  const inboxTasks = allConns.map(async (conn) => {
    if (!conn.access_token) {
      return { list: [], platform: conn.platform, error: "Token tidak tersedia." };
    }
    const token = await ensureFreshToken(ctx, conn);
    const list = [];
    try {
      if (conn.platform === "YouTube" && conn.platform_user_id) {
        const cRes = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/commentThreads?part=snippet" +
            `&allThreadsRelatedToChannelId=${encodeURIComponent(conn.platform_user_id)}&maxResults=15`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const cJson = await cRes.json().catch(() => ({}));
        for (const item of cJson.items || []) {
          const top = item.snippet && item.snippet.topLevelComment;
          if (top) {
            list.push({
              msg_id: top.id,
              brand_name: conn.brand_name,
              platform: "YouTube",
              post_id: (item.snippet && item.snippet.videoId) || "",
              post_title: "YouTube Video",
              sender_username:
                (top.snippet && top.snippet.authorDisplayName) || "@viewer",
              comment_text: (top.snippet && top.snippet.textDisplay) || "",
              received_at: top.snippet && top.snippet.publishedAt,
              msg_type: "comment",
              parent_id: "",
              like_count: (top.snippet && top.snippet.likeCount) || 0,
              reply_count:
                (item.snippet && item.snippet.totalReplyCount) || 0,
            });
          }
        }
      }

      if (conn.platform === "Instagram" && conn.platform_user_id) {
        const mRes = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(conn.platform_user_id)}/media` +
            "?fields=id,caption,comments{id,text,username,timestamp,like_count,replies{id,text,username,timestamp,like_count}}" +
            `&limit=5&access_token=${encodeURIComponent(token)}`
        );
        const mJson = await mRes.json().catch(() => ({}));
        for (const m of mJson.data || []) {
          for (const cm of (m.comments && m.comments.data) || []) {
            const replies = (cm.replies && cm.replies.data) || [];
            list.push({
              msg_id: cm.id,
              brand_name: conn.brand_name,
              platform: "Instagram",
              post_id: m.id,
              post_title: (m.caption || "Instagram Post").slice(0, 40),
              sender_username: `@${cm.username}`,
              comment_text: cm.text,
              received_at: cm.timestamp,
              msg_type: "comment",
              parent_id: "",
              like_count: cm.like_count || 0,
              reply_count: replies.length,
            });
            for (const rp of replies) {
              list.push({
                msg_id: rp.id,
                brand_name: conn.brand_name,
                platform: "Instagram",
                post_id: m.id,
                post_title: (m.caption || "Instagram Post").slice(0, 40),
                sender_username: `@${rp.username}`,
                comment_text: rp.text,
                received_at: rp.timestamp,
                msg_type: "comment",
                parent_id: cm.id,
                like_count: rp.like_count || 0,
                reply_count: 0,
              });
            }
          }
        }
      }

      if (conn.platform === "Threads") {
        const thRes = await fetchWithTimeout(
          "https://graph.threads.net/v1.0/me/threads?fields=id,text&limit=5" +
            `&access_token=${encodeURIComponent(token)}`
        );
        const thJson = await thRes.json().catch(() => ({}));
        const threads = thJson.data || [];
        await Promise.all(
          threads.map(async (t) => {
            const repRes = await fetchWithTimeout(
              `https://graph.threads.net/v1.0/${encodeURIComponent(t.id)}/replies` +
                `?fields=id,text,username,timestamp&access_token=${encodeURIComponent(token)}`
            );
            const repJson = await repRes.json().catch(() => ({}));
            for (const r of repJson.data || []) {
              list.push({
                msg_id: r.id,
                brand_name: conn.brand_name,
                platform: "Threads",
                post_id: t.id,
                post_title: (t.text || "Threads").slice(0, 40),
                sender_username: `@${r.username}`,
                comment_text: r.text,
                received_at: r.timestamp,
                msg_type: "comment",
                parent_id: "",
                like_count: 0,
                reply_count: 0,
              });
            }
          })
        );
      }

      // TikTok/Facebook: tidak ada endpoint komentar resmi — gagal
      // jujur per platform, bukan diam-diam kosong.
      if (conn.platform === "TikTok") {
        return {
          list,
          platform: conn.platform,
          error: "TikTok tidak menyediakan endpoint komentar resmi.",
        };
      }
      if (conn.platform === "Facebook") {
        return {
          list,
          platform: conn.platform,
          error: "Facebook belum terhubung (belum ada OAuth/Page).",
        };
      }
    } catch (err) {
      console.error(`Inbox ${conn.platform} error:`, err.message);
      return { list, platform: conn.platform, error: err.message };
    }
    return { list, platform: conn.platform, error: null };
  });

  const inboxResults = await Promise.all(inboxTasks);
  const fetchedComments = inboxResults.flatMap((r) => r.list);
  const perPlatform = inboxResults.map((r) => ({
    platform: r.platform,
    fetched: r.list.length,
    error: r.error || null,
  }));
  let saved = { added: 0, updated: 0 };
  if (fetchedComments.length > 0) {
    saved = await writeInboxBatch(ctx.db, fetchedComments);
  }
  return {
    success: true,
    fetchedCount: fetchedComments.length,
    added: saved.added,
    updated: saved.updated,
    perPlatform,
  };
}

/* ========================= mode: sync_metrics ========================= */

/**
 * BARU (direncanakan BestTime.gs, belum pernah ada di social-sync
 * lama): tarik media Instagram terakhir -> content_metrics supaya
 * get_best_time punya sampel. Platform lain dilaporkan unsupported
 * (Best Time v1 IG saja).
 */
async function modeSyncMetrics(ctx, allConns) {
  const tasks = allConns.map(async (conn) => {
    if (conn.platform !== "Instagram") {
      return {
        platform: conn.platform,
        fetched: 0,
        error: "Best Time v1 hanya Instagram; metrik platform ini tidak disinkronkan di mode ini.",
      };
    }
    if (!conn.access_token || !conn.platform_user_id) {
      return { platform: conn.platform, fetched: 0, error: "Token/platform_user_id tidak tersedia." };
    }
    try {
      const token = await ensureFreshToken(ctx, conn);
      const mRes = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(conn.platform_user_id)}/media` +
          "?fields=id,like_count,comments_count,timestamp&limit=25" +
          `&access_token=${encodeURIComponent(token)}`
      );
      const mJson = await mRes.json().catch(() => ({}));
      if (mJson.error) {
        return { platform: conn.platform, fetched: 0, error: mJson.error.message };
      }
      const metrics = (mJson.data || []).map((m) => ({
        instagram_media_id: String(m.id),
        brand_name: conn.brand_name,
        platform: "Instagram",
        likes: parseInt(m.like_count || 0),
        comments: parseInt(m.comments_count || 0),
        published_at: m.timestamp || null,
      }));
      const saved = await saveContentMetrics(ctx.db, metrics, conn.brand_name);
      return {
        platform: conn.platform,
        fetched: metrics.length,
        added: saved.added,
        updated: saved.updated,
        skipped: saved.skipped,
        error: null,
      };
    } catch (err) {
      return { platform: conn.platform, fetched: 0, error: err.message };
    }
  });
  const perPlatform = await Promise.all(tasks);
  return {
    success: true,
    fetchedCount: perPlatform.reduce((a, r) => a + (r.fetched || 0), 0),
    added: perPlatform.reduce((a, r) => a + (r.added || 0), 0),
    updated: perPlatform.reduce((a, r) => a + (r.updated || 0), 0),
    perPlatform,
  };
}

/* ========================= mode: fetch_thread ========================= */

async function modeFetchThread(ctx, allConns, params) {
  const { platform, msgId, rootId } = params;
  const conn = allConns.find((c) => c.platform === platform);
  if (!conn || !conn.access_token) {
    return { success: false, error: `Akun ${platform} tidak terhubung.` };
  }
  const token = await ensureFreshToken(ctx, conn);
  const threadRootId = rootId || msgId;
  const rows = [];
  try {
    if (platform === "YouTube") {
      const r = await fetchWithTimeout(
        "https://www.googleapis.com/youtube/v3/comments?part=snippet" +
          `&parentId=${encodeURIComponent(threadRootId)}&maxResults=20`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const j = await r.json().catch(() => ({}));
      for (const it of j.items || []) {
        rows.push({
          msg_id: it.id,
          brand_name: conn.brand_name,
          platform: "YouTube",
          post_id: "",
          post_title: "",
          sender_username:
            (it.snippet && it.snippet.authorDisplayName) || "@viewer",
          comment_text: (it.snippet && it.snippet.textDisplay) || "",
          received_at: it.snippet && it.snippet.publishedAt,
          msg_type: "comment",
          parent_id: threadRootId,
          like_count: (it.snippet && it.snippet.likeCount) || 0,
          reply_count: 0,
        });
      }
    } else if (platform === "Instagram") {
      const r = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(threadRootId)}/replies` +
          `?fields=id,text,username,timestamp,like_count&access_token=${encodeURIComponent(token)}`
      );
      const j = await r.json().catch(() => ({}));
      for (const rp of j.data || []) {
        rows.push({
          msg_id: rp.id,
          brand_name: conn.brand_name,
          platform: "Instagram",
          post_id: "",
          post_title: "",
          sender_username: `@${rp.username}`,
          comment_text: rp.text,
          received_at: rp.timestamp,
          msg_type: "comment",
          parent_id: threadRootId,
          like_count: rp.like_count || 0,
          reply_count: 0,
        });
      }
    } else if (platform === "Threads") {
      const r = await fetchWithTimeout(
        `https://graph.threads.net/v1.0/${encodeURIComponent(msgId)}/conversation` +
          `?fields=id,text,username,timestamp&access_token=${encodeURIComponent(token)}`
      );
      const j = await r.json().catch(() => ({}));
      for (const rp of j.data || []) {
        if (String(rp.id) === String(msgId)) continue;
        rows.push({
          msg_id: rp.id,
          brand_name: conn.brand_name,
          platform: "Threads",
          post_id: msgId,
          post_title: "",
          sender_username: `@${rp.username}`,
          comment_text: rp.text,
          received_at: rp.timestamp,
          msg_type: "comment",
          parent_id: msgId,
          like_count: 0,
          reply_count: 0,
        });
      }
    } else {
      return {
        success: true,
        added: 0,
        unsupported: `Balasan ${platform} belum bisa ditarik — tidak ada endpoint resmi.`,
      };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
  let added = 0;
  if (rows.length > 0) {
    const saved = await writeInboxBatch(ctx.db, rows);
    added = saved.added;
  }
  return { success: true, added };
}

/* ========================== mode: send_reply ========================== */

async function modeSendReply(ctx, allConns, params) {
  const { platform, msgId, rootId, replyText } = params;
  const conn = allConns.find((c) => c.platform === platform);
  let apiSent = false;
  let platformReplyId = "";
  // YouTube/Instagram menempel ke komentar top-level (rootId);
  // Threads bisa membalas balasan mana pun.
  const replyTargetId = platform === "Threads" ? msgId : rootId || msgId;

  if (conn && conn.access_token && msgId) {
    const token = await ensureFreshToken(ctx, conn);
    try {
      if (platform === "YouTube") {
        const r = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/comments?part=snippet",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              snippet: { parentId: replyTargetId, textOriginal: replyText },
            }),
          }
        );
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.id) {
          apiSent = true;
          platformReplyId = j.id;
        }
      } else if (platform === "Instagram") {
        const r = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(replyTargetId)}/replies`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ message: replyText, access_token: token }),
          }
        );
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.id) {
          apiSent = true;
          platformReplyId = j.id;
        }
      } else if (platform === "Threads") {
        const createRes = await fetchWithTimeout(
          "https://graph.threads.net/v1.0/me/threads",
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              media_type: "TEXT",
              text: replyText,
              reply_to_id: replyTargetId,
              access_token: token,
            }),
          }
        );
        const createJson = await createRes.json().catch(() => ({}));
        if (createJson.id) {
          const pubRes = await fetchWithTimeout(
            "https://graph.threads.net/v1.0/me/threads_publish",
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({
                creation_id: createJson.id,
                access_token: token,
              }),
            }
          );
          const pubJson = await pubRes.json().catch(() => ({}));
          if (pubRes.ok) {
            apiSent = true;
            platformReplyId = pubJson.id || createJson.id;
          }
        }
      }
    } catch (repErr) {
      console.error(`Reply error on ${platform}:`, repErr.message);
    }
  }

  // Simpan balasan (port inboxSaveReply GAS + replied_at kolom live).
  let sheetSaved = false;
  if (msgId) {
    try {
      const patch = {
        status: "Replied",
        reply_text: replyText || "",
        is_read: true,
        replied_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      if (platformReplyId) patch.platform_reply_id = platformReplyId;
      const rows = await ctx.db.update(
        "unified_inbox",
        `msg_id=${eq(msgId)}`,
        patch
      );
      sheetSaved = Array.isArray(rows) && rows.length > 0;
    } catch (err) {
      console.error("Gagal menyimpan balasan inbox:", err.message);
    }
  }
  return { success: true, apiSent, platformReplyId, sheetSaved };
}

/* ========================= mode: inbox_action ========================= */

async function modeInboxAction(ctx, allConns, params) {
  const { platform, msgId, action } = params;
  const conn = allConns.find((c) => c.platform === platform);
  if (!conn || !conn.access_token) {
    return { success: false, error: `Akun ${platform} tidak terhubung.` };
  }
  const token = await ensureFreshToken(ctx, conn);
  let apiApplied = false;
  let message = "";
  let unsupported = null;
  const sheetFlags = {};

  try {
    if (platform === "YouTube") {
      if (action === "like" || action === "unlike") {
        const r = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/comments/rate" +
            `?id=${encodeURIComponent(msgId)}&rating=${action === "like" ? "like" : "none"}`,
          { method: "POST", headers: { Authorization: `Bearer ${token}` } }
        );
        apiApplied = r.ok;
        message =
          action === "like"
            ? "Komentar disukai di YouTube."
            : "Suka dibatalkan di YouTube.";
      } else if (action === "hide" || action === "unhide" || action === "delete") {
        const status =
          action === "hide"
            ? "heldForReview"
            : action === "unhide"
              ? "published"
              : "rejected";
        const r = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/comments/setModerationStatus" +
            `?id=${encodeURIComponent(msgId)}&moderationStatus=${status}`,
          { method: "POST", headers: { Authorization: `Bearer ${token}` } }
        );
        apiApplied = r.ok;
        message =
          action === "hide"
            ? "Komentar disembunyikan di YouTube."
            : action === "unhide"
              ? "Komentar ditampilkan lagi di YouTube."
              : "Komentar dihapus di YouTube.";
        if (apiApplied) {
          if (action === "hide") sheetFlags.is_hidden = true;
          if (action === "unhide") sheetFlags.is_hidden = false;
          if (action === "delete") sheetFlags.is_deleted = true;
        }
      } else if (action === "report") {
        const r = await fetchWithTimeout(
          "https://www.googleapis.com/youtube/v3/comments/markAsSpam" +
            `?id=${encodeURIComponent(msgId)}`,
          { method: "POST", headers: { Authorization: `Bearer ${token}` } }
        );
        apiApplied = r.ok;
        message = "Komentar dilaporkan sebagai spam di YouTube.";
        sheetFlags.reported = true;
      } else {
        unsupported = `Aksi '${action}' tidak dikenal.`;
      }
    } else if (platform === "Instagram") {
      if (action === "like" || action === "unlike") {
        unsupported = "Instagram Graph API tidak menyediakan endpoint menyukai komentar.";
      } else if (action === "hide" || action === "unhide") {
        const r = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(msgId)}` +
            `?hide=${action === "hide" ? "true" : "false"}` +
            `&access_token=${encodeURIComponent(token)}`,
          { method: "POST" }
        );
        apiApplied = r.ok;
        message =
          action === "hide"
            ? "Komentar disembunyikan di Instagram."
            : "Komentar ditampilkan lagi di Instagram.";
        if (apiApplied) sheetFlags.is_hidden = action === "hide";
      } else if (action === "delete") {
        const r = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(msgId)}` +
            `?access_token=${encodeURIComponent(token)}`,
          { method: "DELETE" }
        );
        apiApplied = r.ok;
        message = "Komentar dihapus di Instagram.";
        if (apiApplied) sheetFlags.is_deleted = true;
      } else if (action === "report") {
        const r = await fetchWithTimeout(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(msgId)}` +
            `?hide=true&access_token=${encodeURIComponent(token)}`,
          { method: "POST" }
        );
        apiApplied = r.ok;
        message =
          "Komentar ditandai sebagai dilaporkan di Inbox" +
          (apiApplied ? " dan disembunyikan di Instagram." : " (gagal disembunyikan di Instagram).");
        sheetFlags.reported = true;
        if (apiApplied) sheetFlags.is_hidden = true;
      } else {
        unsupported = `Aksi '${action}' tidak dikenal.`;
      }
    } else if (platform === "Threads") {
      if (action === "like" || action === "unlike") {
        unsupported = "Threads API tidak menyediakan endpoint menyukai balasan.";
      } else if (action === "delete") {
        unsupported =
          "Threads hanya bisa menghapus balasan sendiri dan butuh scope threads_delete (belum diminta).";
      } else if (action === "hide" || action === "unhide") {
        const r = await fetchWithTimeout(
          `https://graph.threads.net/v1.0/${encodeURIComponent(msgId)}/manage_reply`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              hide: action === "hide" ? "true" : "false",
              access_token: token,
            }),
          }
        );
        apiApplied = r.ok;
        message =
          action === "hide"
            ? "Balasan disembunyikan di Threads."
            : "Balasan ditampilkan lagi di Threads.";
        if (apiApplied) sheetFlags.is_hidden = action === "hide";
      } else if (action === "report") {
        const r = await fetchWithTimeout(
          `https://graph.threads.net/v1.0/${encodeURIComponent(msgId)}/manage_reply`,
          {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ hide: "true", access_token: token }),
          }
        );
        apiApplied = r.ok;
        message =
          "Balasan ditandai sebagai dilaporkan di Inbox" +
          (apiApplied ? " dan disembunyikan di Threads." : " (gagal disembunyikan di Threads).");
        sheetFlags.reported = true;
        if (apiApplied) sheetFlags.is_hidden = true;
      } else {
        unsupported = `Aksi '${action}' tidak dikenal.`;
      }
    } else {
      unsupported = `Moderasi ${platform} belum didukung — tidak ada endpoint resmi.`;
    }
  } catch (err) {
    return { success: false, error: err.message };
  }

  if (unsupported) return { success: false, unsupported };

  let sheetSaved = Object.keys(sheetFlags).length === 0;
  if (Object.keys(sheetFlags).length > 0) {
    try {
      const rows = await ctx.db.update(
        "unified_inbox",
        `msg_id=${eq(msgId)}`,
        { ...sheetFlags, updated_at: new Date().toISOString() }
      );
      sheetSaved = Array.isArray(rows) && rows.length > 0;
    } catch {
      sheetSaved = false;
    }
  }
  return { success: true, apiApplied, message, sheetSaved };
}

/* ============================ HTTP entry ============================ */

/**
 * GET|POST /api/social-sync — ctx sudah terautentikasi (index.js).
 * Respons selalu JSON 200 {success,...} seperti lama (frontend
 * membaca success/error, bukan status HTTP).
 */
export async function socialSyncHttp(ctx, request, body = {}) {
  try {
    const url = new URL(request.url);
    const params = {
      ...Object.fromEntries(url.searchParams.entries()),
      ...(body || {}),
    };
    const { mode, brand, platform } = params;
    const allConns = await loadConnections(ctx, brand);

    let result;
    if (mode === "feeds") result = await modeFeeds(ctx, allConns, platform);
    else if (mode === "analytics") result = await modeAnalytics(ctx, allConns);
    else if (mode === "yt_retention") result = await modeYouTubeRetention(ctx, allConns, params);
    else if (mode === "sync_inbox") result = await modeSyncInbox(ctx, allConns);
    else if (mode === "sync_metrics") result = await modeSyncMetrics(ctx, allConns);
    else if (mode === "fetch_thread") result = await modeFetchThread(ctx, allConns, params);
    else if (mode === "send_reply") result = await modeSendReply(ctx, allConns, params);
    else if (mode === "inbox_action") result = await modeInboxAction(ctx, allConns, params);
    else result = { success: false, error: "Invalid mode" };
    return jsonResponse(result, 200);
  } catch (err) {
    return jsonResponse(fail(err && err.message ? err.message : err), 200);
  }
}

/* ================================ Apify ================================ */
/* Port apify.js + apify-actors.js. Actor ID terkonfirmasi Apify
 * Store 28 Nov 2026. Input minimal (25 hasil) hemat kredit bersama.
 * HANYA tren publik keyword — tanpa input profil/akun/directUrls. */

const APIFY_API_BASE = "https://api.apify.com/v2";
const APIFY_PLATFORMS = ["tiktok", "instagram", "youtube", "threads"];
const APIFY_DAYS_ALLOWED = [7, 14, 30];
const APIFY_DEFAULT_DAYS = 14;
const APIFY_RESULTS_PER_PAGE = 25;
const APIFY_TOKEN_NOT_SET =
  "Apify belum terhubung — set APIFY_API_TOKEN di env Worker";
const APIFY_CREDIT_EXHAUSTED =
  "Kredit gratis Apify habis — coba lagi bulan depan atau naikkan paket";

function apifyCutoffDate(days) {
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

const APIFY_ACTORS = {
  tiktok: {
    actorId: "clockworks/free-tiktok-scraper",
    buildInput: (query) => ({
      searchQueries: [query],
      resultsPerPage: APIFY_RESULTS_PER_PAGE,
      shouldDownloadVideos: false,
      shouldDownloadCovers: false,
      shouldDownloadSubtitles: false,
    }),
  },
  instagram: {
    actorId: "apify/instagram-scraper",
    buildInput: (query, days) => ({
      search: query,
      searchType: "hashtag",
      resultsType: "posts",
      resultsLimit: APIFY_RESULTS_PER_PAGE,
      onlyPostsNewerThan: apifyCutoffDate(days),
    }),
  },
  youtube: {
    actorId: "streamers/youtube-scraper",
    buildInput: (query, days) => ({
      searchQueries: [query],
      maxResults: APIFY_RESULTS_PER_PAGE,
      oldestPostDate: apifyCutoffDate(days),
    }),
  },
  threads: {
    actorId: "futurizerush/meta-threads-scraper",
    buildInput: (query, days) => ({
      searchTerms: [query],
      searchType: "top",
      maxPosts: APIFY_RESULTS_PER_PAGE,
      dateFilter: days <= 7 ? "this week" : "this month",
      scrapeComments: false,
      maxReplies: 0,
    }),
  },
};

function apifyPlatformFromActorId(actorId) {
  for (const [platform, cfg] of Object.entries(APIFY_ACTORS)) {
    if (cfg.actorId === actorId) return platform;
  }
  return null;
}

function isCreditExhausted(message, status) {
  if (status === 402) return true;
  if (typeof message !== "string" || !message) return false;
  return /insufficient credit|out of credit|not enough credit|credit (limit|exhausted|depleted)|usage limit|monthly (credit|usage|limit)|credit balance/i.test(
    message
  );
}

async function apifyFetch(token, path, { method = "GET", body, timeoutMs = 15000 } = {}) {
  let res;
  try {
    res = await fetchWithTimeout(
      `${APIFY_API_BASE}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      timeoutMs
    );
  } catch (e) {
    if (e && String(e.message).startsWith("timeout_")) {
      throw new Error("Permintaan ke Apify timeout. Coba lagi.");
    }
    throw new Error(`Gagal menghubungi Apify: ${e.message}`);
  }
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Apify mengembalikan respons bukan JSON (HTTP ${res.status}).`);
  }
  if (!res.ok) {
    const apifyMessage =
      (data && data.error && (data.error.message || data.error.type)) ||
      (data && data.message) ||
      `Apify error (HTTP ${res.status})`;
    const err = new Error(String(apifyMessage));
    err.status = res.status;
    if (isCreditExhausted(apifyMessage, res.status)) err.code = "CREDIT_EXHAUSTED";
    throw err;
  }
  return data;
}

/* --- normalisasi item actor (port apify-actors.js) --- */

function pickPath(raw, candidates) {
  for (const key of candidates) {
    const value = key
      .split(".")
      .reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), raw);
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return undefined;
}

export function apifyToNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value !== "string") return 0;
  const s = value.trim().replace(/,/g, ".");
  const m = s.match(/^([\d.]+)\s*([kKmMjJ]?)/);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const suffix = (m[2] || "").toLowerCase();
  if (suffix === "k") n *= 1000;
  else if (suffix === "m" || suffix === "j") n *= 1000000;
  return Math.round(n);
}

export function apifyParsePostedAt(value, nowMs = Date.now()) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "string") {
    const s = value.trim();
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
    const m = s.match(/^(\d+)\s*(second|minute|hour|day|week|detik|menit|jam|hari|minggu)/i);
    if (m) {
      const n = parseInt(m[1], 10);
      const unit = m[2].toLowerCase();
      const unitMs =
        unit.startsWith("second") || unit.startsWith("detik")
          ? 1000
          : unit.startsWith("minute") || unit.startsWith("menit")
            ? 60 * 1000
            : unit.startsWith("hour") || unit.startsWith("jam")
              ? 3600 * 1000
              : unit.startsWith("week") || unit.startsWith("minggu")
                ? 7 * 24 * 3600 * 1000
                : 24 * 3600 * 1000;
      return new Date(nowMs - n * unitMs).toISOString();
    }
  }
  return null;
}

const APIFY_WITHOUT_SHARES = ["instagram", "youtube"];

export function apifyNormalizeItem(platform, raw, cutoffMs = null) {
  if (!raw || typeof raw !== "object") return null;
  const postedAt = apifyParsePostedAt(
    pickPath(raw, [
      "createTimeISO",
      "createTime",
      "timestamp",
      "date",
      "publishedAt",
      "createdAt",
      "taken_at_timestamp",
      "videoMeta.createTime",
    ])
  );
  if (cutoffMs !== null && cutoffMs !== undefined) {
    if (!postedAt) return null;
    if (new Date(postedAt).getTime() < cutoffMs) return null;
  }
  const title = pickPath(raw, [
    "title",
    "desc",
    "caption",
    "text",
    "videoMeta.title",
    "snippet.title",
  ]);
  const url = pickPath(raw, [
    "url",
    "webVideoUrl",
    "permalink",
    "videoUrl",
    "postUrl",
    "id",
  ]);
  if (!title && !url) return null;
  const author = pickPath(raw, [
    "authorMeta.nickname",
    "authorMeta.nickName",
    "authorMeta.name",
    "author.nickname",
    "author.username",
    "author",
    "ownerUsername",
    "ownerFullName",
    "channelName",
    "channelTitle",
    "username",
    "user.username",
  ]);
  const authorUrl = pickPath(raw, [
    "authorMeta.profileUrl",
    "author.profileUrl",
    "authorUrl",
    "ownerProfileUrl",
    "channelUrl",
  ]);
  const thumbnail = pickPath(raw, [
    "covers.default",
    "covers.origin",
    "videoMeta.coverUrl",
    "displayUrl",
    "thumbnailUrl",
    "thumbnail",
    "thumbnails.high.url",
    "thumbnails.default.url",
    "media_url",
    "image",
  ]);
  const views = apifyToNumber(
    pickPath(raw, [
      "playCount",
      "viewCount",
      "viewsCount",
      "videoViewCount",
      "videoPlayCount",
      "views",
      "videoMeta.playCount",
      "statistics.viewCount",
    ])
  );
  const likes = apifyToNumber(
    pickPath(raw, [
      "diggCount",
      "likesCount",
      "likes",
      "likeCount",
      "statistics.likeCount",
    ])
  );
  const comments = apifyToNumber(
    pickPath(raw, [
      "commentCount",
      "commentsCount",
      "repliesCount",
      "comments",
      "numberOfComments",
      "statistics.commentCount",
    ])
  );
  const shares = APIFY_WITHOUT_SHARES.includes(platform)
    ? null
    : apifyToNumber(
        pickPath(raw, [
          "sharesCount",
          "shareCount",
          "repostsCount",
          "shares",
          "statistics.shareCount",
        ])
      );
  let finalUrl = typeof url === "string" ? url : "";
  if (!finalUrl && typeof raw.id === "string" && raw.id) {
    if (platform === "youtube") finalUrl = `https://www.youtube.com/watch?v=${raw.id}`;
    else if (platform === "tiktok") {
      finalUrl = `https://www.tiktok.com/@${author || "user"}/video/${raw.id}`;
    } else if (platform === "instagram") {
      finalUrl = `https://www.instagram.com/p/${raw.id}/`;
    }
  }
  return {
    platform,
    title: typeof title === "string" ? title.slice(0, 200) : "",
    author: typeof author === "string" ? author : "",
    authorUrl: typeof authorUrl === "string" ? authorUrl : "",
    url: finalUrl,
    views,
    likes,
    comments,
    shares,
    posted_at: postedAt || "",
    thumbnail: typeof thumbnail === "string" ? thumbnail : "",
  };
}

export function apifyNormalizeItems(platform, items, days) {
  const cutoffMs =
    typeof days === "number" ? Date.now() - days * 24 * 3600 * 1000 : null;
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const n = apifyNormalizeItem(platform, raw, cutoffMs);
    if (n) out.push(n);
  }
  out.sort(
    (a, b) => b.views + b.likes + b.comments - (a.views + a.likes + a.comments)
  );
  return out;
}

function apifyValidDays(value) {
  const n = Number(value);
  return APIFY_DAYS_ALLOWED.includes(n) ? n : null;
}

/**
 * GET|POST /api/apify — ctx sudah terautentikasi (index.js).
 * Health (GET tanpa runId) hanya boolean; start POST; poll GET
 * ?runId=. Status HTTP + bentuk respons sama seperti apify.js lama.
 */
export async function apifyHttp(ctx, request, body = {}) {
  const token = ctx.env && ctx.env.APIFY_API_TOKEN;
  const url = new URL(request.url);
  try {
    if (request.method === "GET") {
      const runId = url.searchParams.get("runId");
      if (!runId) {
        return jsonResponse({
          success: true,
          apifyConnected: Boolean(token),
          platforms: APIFY_PLATFORMS,
          daysAllowed: APIFY_DAYS_ALLOWED,
        });
      }
      if (!token) {
        return jsonResponse({ success: false, error: APIFY_TOKEN_NOT_SET }, 503);
      }
      const days = apifyValidDays(url.searchParams.get("days")) ?? APIFY_DEFAULT_DAYS;
      let run;
      try {
        run = await apifyFetch(
          token,
          `/actor-runs/${encodeURIComponent(String(runId))}`
        );
      } catch (e) {
        if (e.code === "CREDIT_EXHAUSTED") {
          return jsonResponse({ success: false, error: APIFY_CREDIT_EXHAUSTED }, 502);
        }
        const status = e.status === 404 ? 404 : 502;
        return jsonResponse(
          {
            success: false,
            error:
              e.status === 404
                ? `Run tidak ditemukan: ${runId}`
                : `Gagal memeriksa status run: ${e.message}`,
          },
          status
        );
      }
      const runData = run && run.data ? run.data : run;
      const status = runData.status;
      if (status === "RUNNING" || status === "READY") {
        return jsonResponse({ success: true, status: "RUNNING", runId: String(runId) });
      }
      if (status === "FAILED" || status === "TIMED-OUT" || status === "ABORTED") {
        return jsonResponse(
          {
            success: false,
            status,
            runId: String(runId),
            error: `Run Apify ${status.toLowerCase().replace("-", " ")}. Coba lagi dengan keyword lain atau periksa actor di Apify Console.`,
          },
          502
        );
      }
      if (status === "SUCCEEDED") {
        if (!runData.defaultDatasetId) {
          return jsonResponse(
            {
              success: false,
              status,
              runId: String(runId),
              error: "Run selesai tapi tidak ada dataset. Periksa actor di Apify Console.",
            },
            502
          );
        }
        const qPlatform = url.searchParams.get("platform");
        const platform =
          apifyPlatformFromActorId(runData.actId) ||
          (qPlatform && APIFY_PLATFORMS.includes(qPlatform) ? qPlatform : "tiktok");
        let rawItems = [];
        try {
          const itemsRes = await apifyFetch(
            token,
            `/actor-runs/${encodeURIComponent(String(runId))}/dataset/items?limit=100&clean=true`
          );
          rawItems = Array.isArray(itemsRes) ? itemsRes : itemsRes.data || [];
        } catch (e) {
          if (e.code === "CREDIT_EXHAUSTED") {
            return jsonResponse(
              { success: false, status, runId: String(runId), error: APIFY_CREDIT_EXHAUSTED },
              502
            );
          }
          return jsonResponse(
            {
              success: false,
              status,
              runId: String(runId),
              error: `Run selesai tapi gagal mengambil hasil: ${e.message}`,
            },
            502
          );
        }
        const items = apifyNormalizeItems(platform, rawItems, days);
        return jsonResponse({
          success: true,
          status: "SUCCEEDED",
          runId: String(runId),
          platform,
          days,
          count: items.length,
          items,
        });
      }
      return jsonResponse(
        {
          success: false,
          status: status || "UNKNOWN",
          runId: String(runId),
          error: `Status run Apify tidak dikenal: ${status || "UNKNOWN"}.`,
        },
        502
      );
    }

    if (request.method === "POST") {
      if (!token) {
        return jsonResponse({ success: false, error: APIFY_TOKEN_NOT_SET }, 503);
      }
      const platform =
        typeof body.platform === "string" ? body.platform.trim().toLowerCase() : "";
      if (!APIFY_PLATFORMS.includes(platform)) {
        return jsonResponse(
          {
            success: false,
            error: `Platform tidak dikenal: "${body.platform || ""}". Pilih salah satu: ${APIFY_PLATFORMS.join(", ")}.`,
          },
          400
        );
      }
      const query =
        typeof body.query === "string"
          ? body.query.trim()
          : typeof body.keyword === "string"
            ? body.keyword.trim()
            : "";
      if (!query) {
        return jsonResponse(
          { success: false, error: "Keyword/query wajib diisi." },
          400
        );
      }
      const days =
        body.days === undefined || body.days === null
          ? APIFY_DEFAULT_DAYS
          : apifyValidDays(body.days);
      if (days === null) {
        return jsonResponse(
          {
            success: false,
            error: `days tidak valid: "${body.days}". Pilih salah satu: ${APIFY_DAYS_ALLOWED.join(", ")}.`,
          },
          400
        );
      }
      const cfg = APIFY_ACTORS[platform];
      const input = cfg.buildInput(query, days);
      let started;
      try {
        started = await apifyFetch(
          token,
          `/acts/${encodeURIComponent(cfg.actorId)}/runs`,
          { method: "POST", body: input }
        );
      } catch (e) {
        if (e.code === "CREDIT_EXHAUSTED") {
          return jsonResponse({ success: false, error: APIFY_CREDIT_EXHAUSTED }, 502);
        }
        if (e.status === 404) {
          return jsonResponse(
            {
              success: false,
              error:
                `Actor Apify tidak ditemukan: ${cfg.actorId}. ` +
                "Periksa ID actor di Apify Store. " +
                `Detail Apify: ${e.message}`,
            },
            502
          );
        }
        return jsonResponse(
          { success: false, error: `Gagal menjalankan actor Apify: ${e.message}` },
          502
        );
      }
      const runData = started && started.data ? started.data : started;
      const runId = runData.id;
      if (!runId) {
        return jsonResponse(
          { success: false, error: "Apify tidak mengembalikan runId. Coba lagi." },
          502
        );
      }
      return jsonResponse({
        success: true,
        runId,
        status: "RUNNING",
        platform,
        query,
        days,
      });
    }

    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  } catch (err) {
    console.error("apify error:", err && err.message);
    return jsonResponse(fail(err && err.message ? err.message : err), 500);
  }
}
