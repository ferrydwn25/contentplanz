/**
 * VERCEL SERVERLESS ENDPOINT (/api/social-sync)
 * Versi Parallel & Ultra-Fast (Promise.all + Timeout Guard) agar tidak pernah kena
 * batas timeout 10 detik Vercel saat menarik data GAS + YouTube + IG + TikTok + Threads.
 */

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
 * Auto-Refresh Access Token jika expired (YouTube 1 jam / TikTok 24 jam)
 * lalu simpan token baru ke Google Sheets agar tetap aktif.
 */
async function ensureFreshToken(conn, GAS_URL, API_SECRET) {
  // Threads TIDAK PUNYA refresh_token (refresh memakai access_token yang
  // masih berlaku). Early-return di sini membuat cabang refresh Threads
  // di bawah TIDAK PERNAH berjalan — token mati tidak pernah diperbarui.
  if (!conn.refresh_token && conn.platform !== "Threads") return conn.access_token;

  try {
    if (conn.platform === "YouTube" && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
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
      if (j.access_token) {
        conn.access_token = j.access_token;
        fetchWithTimeout(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            secret: API_SECRET,
            action: "save_oauth_connection",
            payload: { ...conn, access_token: j.access_token }
          })
        }, 3000).catch((saveErr) => console.error("Failed to save refreshed token:", saveErr.message));
      }
    }

    if (conn.platform === "TikTok" && process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_SECRET) {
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
      const j = await r.json();
      if (j.access_token) {
        conn.access_token = j.access_token;
        conn.refresh_token = j.refresh_token || conn.refresh_token;
        fetchWithTimeout(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            secret: API_SECRET,
            action: "save_oauth_connection",
            payload: { ...conn, access_token: j.access_token, refresh_token: conn.refresh_token }
          })
        }, 3000).catch((saveErr) => console.error("Failed to save refreshed token:", saveErr.message));
      }
    }
// Threads: token long-lived diperbarui dengan access_token yang masih
    // berlaku (bukan refresh_token). Hanya dicoba bila token sudah dekat
    // kedaluwarsa — field expires_at berasal dari data koneksi GAS bila ada.
    if (conn.platform === "Threads" && conn.access_token) {
      const expiresAt = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
      const needsRefresh = !expiresAt || expiresAt - Date.now() < 7 * 24 * 3600 * 1000;
      if (needsRefresh) {
        const r = await fetchWithTimeout(
          `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${conn.access_token}`,
          {}, 3500
        );
        const j = await r.json();
        if (j.access_token) {
          conn.access_token = j.access_token;
          // Simpan juga expires_at BARU dari expires_in respons refresh —
          // kalau tidak, expires_at lama (sudah lewat) membuat refresh
          // dicoba ulang di setiap panggilan social-sync.
          if (j.expires_in) conn.expires_at = new Date(Date.now() + j.expires_in * 1000).toISOString();
          fetchWithTimeout(GAS_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              secret: API_SECRET,
              action: "save_oauth_connection",
              payload: { ...conn, access_token: j.access_token }
            })
          }, 3000).catch((saveErr) => console.error("Failed to save refreshed Threads token:", saveErr.message));
        } else if (j.error) {
          console.error("Threads token refresh failed:", j.error.message || "unknown error");
        }
      }
    }

    // Instagram: alur OAuth saat ini tidak mengembalikan refresh_token
    // (token long-lived Meta). Cabang ini hanya berjalan bila suatu saat
    // GAS menyimpan refresh_token — dan tidak mengubah perilaku bila tidak ada.
    if (conn.platform === "Instagram" && conn.refresh_token && process.env.META_APP_ID && process.env.META_APP_SECRET) {
      const r = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/oauth/access_token?grant_type=fb_exchange_token&client_id=${process.env.META_APP_ID}&client_secret=${process.env.META_APP_SECRET}&fb_exchange_token=${conn.refresh_token}`,
        {}, 3500
      );
      const j = await r.json();
      if (j.access_token) {
        conn.access_token = j.access_token;
        fetchWithTimeout(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            secret: API_SECRET,
            action: "save_oauth_connection",
            payload: { ...conn, access_token: j.access_token }
          })
        }, 3000).catch((saveErr) => console.error("Failed to save refreshed Instagram token:", saveErr.message));
      } else if (j.error) {
        console.error("Instagram token refresh failed:", j.error.message || "unknown error");
      }
    }
  } catch (e) {
    console.error(`Token refresh failed for ${conn.platform} (${conn.username}):`, e.message);
  }

  return conn.access_token;
}

export default async function handler(req, res) {
  try {
    const GAS_URL = process.env.GAS_WEB_APP_URL;
    const API_SECRET = process.env.GAS_API_SECRET;

    if (!GAS_URL || !API_SECRET) {
      return res.status(200).json({
        success: false,
        error: "GAS_WEB_APP_URL atau GAS_API_SECRET belum diatur di Vercel Environment Variables."
      });
    }

    let bodyObj = {};
    if (req.method === "POST") {
      if (typeof req.body === "string") {
        try { bodyObj = JSON.parse(req.body); } catch (e) { console.error("social-sync: invalid JSON body:", e.message); bodyObj = {}; }
      } else if (req.body && typeof req.body === "object") {
        bodyObj = req.body;
      }
    }

    const params = req.method === "POST" ? bodyObj : (req.query || {});
    const { mode, brand, platform, msgId, replyText, rootId, action } = params;

    // 1. Ambil daftar koneksi OAuth & token dari GAS
    const tokenRes = await fetchWithTimeout(
      `${GAS_URL}?api=oauth_tokens&secret=${encodeURIComponent(API_SECRET)}`,
      { redirect: "follow" },
      6000
    );
    const rawTokenText = await tokenRes.text();
    let tokenData;
    try {
      tokenData = JSON.parse(rawTokenText);
    } catch (e) {
      return res.status(200).json({
        success: false,
        error: "GAS mengembalikan non-JSON. Pastikan sudah Deploy > Kelola Deployment > Edit > Versi Baru di Apps Script."
      });
    }

    if (!tokenData.success) {
      return res.status(200).json({
        success: false,
        error: tokenData.error || "Gagal membaca token OAuth dari GAS."
      });
    }

    const allConns = (tokenData.connections || []).filter(
      c => !brand || brand === "ALL" || c.brand_name === brand
    );

    // =========================================================================
    // MODE A: FETCH EXISTING FEEDS PER PLATFORM (PARALLEL)
    // =========================================================================
    if (mode === "feeds") {
      const targetConns = platform && platform !== "ALL"
        ? allConns.filter(c => c.platform === platform)
        : allConns;

      const feedTasks = targetConns.map(async (conn) => {
        if (!conn.access_token) return [];
        const token = await ensureFreshToken(conn, GAS_URL, API_SECRET);
        const posts = [];

        try {
          if (conn.platform === "YouTube") {
            const chEndpoint = conn.platform_user_id
              ? `https://www.googleapis.com/youtube/v3/channels?part=contentDetails&id=${conn.platform_user_id}`
              : "https://www.googleapis.com/youtube/v3/channels?part=contentDetails&mine=true";
            const chRes = await fetchWithTimeout(chEndpoint, { headers: { Authorization: `Bearer ${token}` } });
            const chJson = await chRes.json();
            const uploadsPlaylistId = chJson.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;

            let videoIds = [];
            if (uploadsPlaylistId) {
              const plRes = await fetchWithTimeout(
                `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${uploadsPlaylistId}&maxResults=12`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              const plJson = await plRes.json();
              videoIds = (plJson.items || []).map(i => i.contentDetails?.videoId).filter(Boolean);
            }

            if (videoIds.length > 0) {
              const vRes = await fetchWithTimeout(
                `https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${videoIds.join(",")}`,
                { headers: { Authorization: `Bearer ${token}` } }
              );
              const vJson = await vRes.json();
              (vJson.items || []).forEach(v => {
                posts.push({
                  id: v.id,
                  platform: "YouTube",
                  brand_name: conn.brand_name,
                  username: conn.username,
                  title: v.snippet?.title || "YouTube Video",
                  caption: v.snippet?.description || "",
                  thumbnail: v.snippet?.thumbnails?.high?.url || v.snippet?.thumbnails?.default?.url || "",
                  published_at: v.snippet?.publishedAt || "",
                  views: parseInt(v.statistics?.viewCount || 0),
                  likes: parseInt(v.statistics?.likeCount || 0),
                  comments: parseInt(v.statistics?.commentCount || 0),
                  permalink: `https://youtube.com/watch?v=${v.id}`
                });
              });
            }
          }

          if (conn.platform === "Instagram" && conn.platform_user_id) {
            const igRes = await fetchWithTimeout(
              `https://graph.facebook.com/v21.0/${conn.platform_user_id}/media?fields=id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count&limit=12&access_token=${conn.access_token}`
            );
            const igJson = await igRes.json();
            (igJson.data || []).forEach(m => {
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
                permalink: m.permalink || ""
              });
            });
          }

          if (conn.platform === "Threads") {
            const thRes = await fetchWithTimeout(
              `https://graph.threads.net/v1.0/me/threads?fields=id,text,media_type,media_url,permalink,timestamp&limit=12&access_token=${conn.access_token}`
            );
            const thJson = await thRes.json();
            (thJson.data || []).forEach(t => {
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
                permalink: t.permalink || ""
              });
            });
          }

          if (conn.platform === "TikTok") {
            const ttRes = await fetchWithTimeout(
              "https://open.tiktokapis.com/v2/video/list/?fields=id,title,cover_image_url,share_url,create_time,view_count,like_count,comment_count,share_count",
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${conn.access_token}`,
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({ max_count: 12 })
              }
            );
            const ttJson = await ttRes.json();
            (ttJson.data?.videos || []).forEach(v => {
              posts.push({
                id: v.id,
                platform: "TikTok",
                brand_name: conn.brand_name,
                username: conn.username,
                title: v.title || "TikTok Video",
                caption: v.title || "",
                thumbnail: v.cover_image_url || "",
                published_at: v.create_time ? new Date(v.create_time * 1000).toISOString() : "",
                views: parseInt(v.view_count || 0),
                likes: parseInt(v.like_count || 0),
                comments: parseInt(v.comment_count || 0),
                shares: parseInt(v.share_count || 0),
                permalink: v.share_url || ""
              });
            });
          }
        } catch (err) {
          console.error(`Feeds ${conn.platform} error:`, err.message);
        }

        return posts;
      });

      const results = await Promise.all(feedTasks);
      const existingPosts = results.flat();

      return res.status(200).json({
        success: true,
        posts: existingPosts,
        connectedCount: targetConns.length
      });
    }

    // =========================================================================
    // MODE B: FETCH ANALYTICS & RETENTION INSIGHTS (PARALLEL & FAST)
    // =========================================================================
    if (mode === "analytics") {
      let summary = {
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
          YouTube: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false },
          Instagram: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false },
          TikTok: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false },
          Threads: { followers: 0, views: 0, engagement: 0, retention: 0, retentionEstimated: true, posts: 0, connected: false }
        },
        topPosts: [],
        insights: []
      };

      let apiWarnings = [];

      const analyticsTasks = allConns.map(async (conn) => {
        if (!conn.access_token) return;
        const token = await ensureFreshToken(conn, GAS_URL, API_SECRET);
        const p = conn.platform;

        try {
          if (p === "YouTube") {
            const chUrl = conn.platform_user_id
              ? `https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&id=${conn.platform_user_id}`
              : "https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics,contentDetails&mine=true";

            const chRes = await fetchWithTimeout(chUrl, {
              headers: { Authorization: `Bearer ${token}` }
            });
            const chJson = await chRes.json();
            if (chJson.error) {
              apiWarnings.push(`YouTube (${conn.username}): ${chJson.error.message}`);
              return;
            }
            const channelItem = chJson.items?.[0];
            if (!channelItem) {
              apiWarnings.push(`YouTube (${conn.username}): Channel tidak ditemukan pada akun Google ini. Pastikan memilih Brand Account channel saat login OAuth.`);
              return;
            }

            // Badge "API Live" hanya setelah API YouTube menjawab sukses.
            summary.byPlatform.YouTube.connected = true;

            const subs = parseInt(channelItem.statistics?.subscriberCount || 0);
            const chTotalViews = parseInt(channelItem.statistics?.viewCount || 0);
            summary.totalFollowers += subs;
            summary.byPlatform.YouTube.followers += subs;

            const uploadsId = channelItem.contentDetails?.relatedPlaylists?.uploads;
            let ids = [];
            if (uploadsId) {
              const plRes = await fetchWithTimeout(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${uploadsId}&maxResults=15`, {
                headers: { Authorization: `Bearer ${token}` }
              });
              const plJson = await plRes.json();
              ids = (plJson.items || []).map(x => x.contentDetails?.videoId).filter(Boolean);
            }

            if (ids.length > 0) {
              const vRes = await fetchWithTimeout(`https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id=${ids.join(",")}`, {
                headers: { Authorization: `Bearer ${token}` }
              });
              const vJson = await vRes.json();
              (vJson.items || []).forEach(v => {
                const views = parseInt(v.statistics?.viewCount || 0);
                const likes = parseInt(v.statistics?.likeCount || 0);
                const comments = parseInt(v.statistics?.commentCount || 0);
                const eng = likes + comments;
                const er = views > 0 ? ((eng / views) * 100) : 0;
                // ESTIMASI dari engagement rate — bukan data retensi asli platform.
                const estRetention = views > 0 ? Math.min(94, Math.round(48 + er * 3.8)) : 0;

                summary.totalViews += views;
                summary.totalLikes += likes;
                summary.totalComments += comments;
                summary.byPlatform.YouTube.views += views;
                summary.byPlatform.YouTube.engagement += eng;
                summary.byPlatform.YouTube.posts += 1;
                summary.byPlatform.YouTube.retention = estRetention;

                summary.topPosts.push({
                  platform: "YouTube",
                  brand: conn.brand_name,
                  title: v.snippet?.title || "YouTube Video",
                  views,
                  engagement: eng,
                  er: er.toFixed(2) + "%",
                  retention: estRetention + "%",
                  retentionEstimated: true
                });
              });
            } else if (chTotalViews > 0) {
              summary.totalViews += chTotalViews;
              summary.byPlatform.YouTube.views += chTotalViews;
            }
          }

          if (p === "Instagram") {
            let igUserId = conn.platform_user_id;
            // Jika platform_user_id kosong saat login awal, coba cari otomatis dari me/accounts
            if (!igUserId) {
              const pgRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/me/accounts?fields=instagram_business_account{id,username}&access_token=${conn.access_token}`);
              const pgJson = await pgRes.json();
              const linked = (pgJson.data || []).find(pg => pg.instagram_business_account);
              if (linked) igUserId = linked.instagram_business_account.id;
            }

            if (!igUserId) {
              apiWarnings.push(`Instagram (${conn.username}): Akun IG Business belum tertaut ke Facebook Page.`);
              return;
            }

            const [profRes, mediaRes] = await Promise.all([
              fetchWithTimeout(`https://graph.facebook.com/v21.0/${igUserId}?fields=followers_count,media_count&access_token=${conn.access_token}`),
              fetchWithTimeout(`https://graph.facebook.com/v21.0/${igUserId}/media?fields=id,caption,like_count,comments_count,media_type&limit=10&access_token=${conn.access_token}`)
            ]);

            const profJson = await profRes.json();
            if (profJson.error) {
              apiWarnings.push(`Instagram (${conn.username}): ${profJson.error.message}`);
              return;
            }

            // Badge "API Live" hanya setelah API Instagram menjawab sukses.
            summary.byPlatform.Instagram.connected = true;

            const foll = parseInt(profJson.followers_count || 0);
            summary.totalFollowers += foll;
            summary.byPlatform.Instagram.followers += foll;

            const mediaJson = await mediaRes.json();
            const mediaItems = (mediaJson.data || []).slice(0, 6);

            // Tarik reach secara PARALEL (bukan sequential loop) agar <1 detik
            const reachResults = await Promise.all(
              mediaItems.map(async (m) => {
                try {
                  const insRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${m.id}/insights?metric=reach&access_token=${conn.access_token}`, {}, 2500);
                  const insJson = await insRes.json();
                  return parseInt(insJson.data?.[0]?.values?.[0]?.value || 0);
                } catch (e) {
                  console.error(`Instagram reach fetch failed for media ${m.id}:`, e.message);
                  return 0;
                }
              })
            );

            mediaItems.forEach((m, idx) => {
              const reach = reachResults[idx] || 0;
              const likes = parseInt(m.like_count || 0);
              const comments = parseInt(m.comments_count || 0);
              const eng = likes + comments;
              const denom = reach > 0 ? reach : (foll > 0 ? foll : 100);
              const er = (eng / denom) * 100;
              // ESTIMASI dari engagement rate — bukan data retensi asli platform.
              const estRetention = reach > 0 ? Math.min(92, Math.round(45 + er * 4)) : 0;

              summary.totalViews += reach;
              summary.totalLikes += likes;
              summary.totalComments += comments;
              summary.byPlatform.Instagram.views += reach;
              summary.byPlatform.Instagram.engagement += eng;
              summary.byPlatform.Instagram.posts += 1;
              summary.byPlatform.Instagram.retention = estRetention;

              summary.topPosts.push({
                platform: "Instagram",
                brand: conn.brand_name,
                title: (m.caption || "Instagram Post").slice(0, 55),
                views: reach,
                engagement: eng,
                er: er.toFixed(2) + "%",
                retention: estRetention > 0 ? estRetention + "%" : "N/A",
                retentionEstimated: true
              });
            });
          }

          if (p === "TikTok") {
            const [uRes, vRes] = await Promise.all([
              fetchWithTimeout("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,follower_count,likes_count,video_count", {
                headers: { Authorization: `Bearer ${token}` }
              }),
              fetchWithTimeout("https://open.tiktokapis.com/v2/video/list/?fields=id,title,view_count,like_count,comment_count,share_count", {
                method: "POST",
                headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
                body: JSON.stringify({ max_count: 15 })
              })
            ]);
            const uJson = await uRes.json();
            if (uJson.error && uJson.error.code !== "ok") {
              apiWarnings.push(`TikTok (${conn.username}): ${uJson.error.message} — Klik tombol × lalu Hubungkan ulang TikTok untuk izin user.info.stats & video.list.`);
              return;
            }

            // Badge "API Live" hanya setelah API TikTok menjawab sukses.
            summary.byPlatform.TikTok.connected = true;

            const userData = uJson.data?.user || {};
            if (userData.follower_count === undefined) {
              apiWarnings.push(`TikTok (${conn.username}): Token lama belum memiliki izin 'user.info.stats'. Silakan klik × di sidebar lalu klik Hubungkan TikTok ulang.`);
            }
            const foll = parseInt(userData.follower_count || 0);
            summary.totalFollowers += foll;
            summary.byPlatform.TikTok.followers += foll;

            const vJson = await vRes.json();
            if (vJson.error && vJson.error.code !== "ok") {
              apiWarnings.push(`TikTok Videos (${conn.username}): ${vJson.error.message}`);
            }
            (vJson.data?.videos || []).forEach(v => {
              const views = parseInt(v.view_count || 0);
              const likes = parseInt(v.like_count || 0);
              const comments = parseInt(v.comment_count || 0);
              const shares = parseInt(v.share_count || 0);
              const eng = likes + comments + shares;
              const er = views > 0 ? ((eng / views) * 100) : 0;
              // ESTIMASI dari engagement rate — bukan data retensi asli platform.
              const estRetention = views > 0 ? Math.min(95, Math.round(50 + er * 3.5)) : 0;

              summary.totalViews += views;
              summary.totalLikes += likes;
              summary.totalComments += comments;
              summary.totalShares += shares;
              summary.byPlatform.TikTok.views += views;
              summary.byPlatform.TikTok.engagement += eng;
              summary.byPlatform.TikTok.posts += 1;
              summary.byPlatform.TikTok.retention = estRetention;

              summary.topPosts.push({
                platform: "TikTok",
                brand: conn.brand_name,
                title: v.title || "TikTok Video",
                views,
                engagement: eng,
                er: er.toFixed(2) + "%",
                retention: estRetention + "%",
                retentionEstimated: true
              });
            });
          }

          if (p === "Threads") {
            const thIns = await fetchWithTimeout(`https://graph.threads.net/v1.0/me/threads_insights?metric=views,likes,replies,reposts,followers_count&access_token=${conn.access_token}`);
            const thJson = await thIns.json();
            if (thJson.error) {
              apiWarnings.push(`Threads (${conn.username}): ${thJson.error.message}`);
              return;
            }

            // Badge "API Live" hanya setelah API Threads menjawab sukses.
            summary.byPlatform.Threads.connected = true;

            (thJson.data || []).forEach(m => {
              const val = parseInt(m.total_value?.value || m.values?.[0]?.value || 0);
              if (m.name === "followers_count") {
                summary.totalFollowers += val;
                summary.byPlatform.Threads.followers += val;
              } else if (m.name === "views") {
                summary.totalViews += val;
                summary.byPlatform.Threads.views += val;
              } else if (m.name === "likes") {
                summary.totalLikes += val;
                summary.byPlatform.Threads.engagement += val;
              } else if (m.name === "replies") {
                summary.totalComments += val;
                summary.byPlatform.Threads.engagement += val;
              }
            });
          }
        } catch (err) {
          apiWarnings.push(`${p} (${conn.username}): ${err.message}`);
        }
      });

      await Promise.all(analyticsTasks);

      const totalEng = summary.totalLikes + summary.totalComments + summary.totalShares;
      summary.avgEngagementRate = summary.totalViews > 0 ? ((totalEng / summary.totalViews) * 100).toFixed(2) : "0.00";

      const retValues = Object.values(summary.byPlatform).map(x => x.retention).filter(r => r > 0);
      summary.avgRetentionScore = retValues.length > 0 ? Math.round(retValues.reduce((a, b) => a + b, 0) / retValues.length) : 0;

      summary.topPosts.sort((a, b) => b.views - a.views);
      summary.topPosts = summary.topPosts.slice(0, 10);

      if (apiWarnings.length > 0) {
        apiWarnings.forEach(w => summary.insights.push(`⚠️ ${w}`));
      }
      if (summary.topPosts.length > 0) {
        summary.insights.push(`Konten performa tertinggi: "${summary.topPosts[0].title}" di ${summary.topPosts[0].platform} (${summary.topPosts[0].views.toLocaleString()} views, ER ${summary.topPosts[0].er}).`);
      }
      if (summary.avgRetentionScore > 0) {
        summary.insights.push(`Rata-rata Hook & Watch Retention (ESTIMASI, bukan data retensi asli): ${summary.avgRetentionScore}% — ${summary.avgRetentionScore >= 65 ? "Sangat kuat, pertahankan pola 3 detik pertama!" : "Perkuat visual hook di 3 detik awal."}`);
      }
      if (allConns.length === 0) {
        summary.insights.push("Belum ada akun OAuth berstatus Connected untuk brand ini. Klik 'Hubungkan' di panel kiri.");
      }

      return res.status(200).json({ success: true, summary });
    }

    /* Unified Inbox (4 Des 2026): kirim batch komentar ke GAS. Action baru
     * 'inbox_sync_batch' menyimpan kolom baru (msg_type, parent_id,
     * like_count, reply_count); bila GAS belum di-deploy, jatuh kembali
     * ke action lama 'sync_inbox_batch' (kolom baru diabaikan, perilaku
     * lama tetap jalan). */
    async function postInboxBatchToGas(comments) {
      const r = await fetchWithTimeout(GAS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: API_SECRET, action: "inbox_sync_batch", comments })
      });
      let j = {};
      try { j = await r.json(); } catch (e) { j = {}; }
      if (j && j.success) return j;
      if (j && j.error && String(j.error).indexOf("tidak dikenal") !== -1) {
        await fetchWithTimeout(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: API_SECRET, action: "sync_inbox_batch", comments })
        });
        return { success: true, fallback: true };
      }
      return j;
    }

    // =========================================================================
    // MODE C: SYNC UNIFIED INBOX COMMENTS (PARALLEL)
    // =========================================================================
    if (mode === "sync_inbox") {
      const inboxTasks = allConns.map(async (conn) => {
        if (!conn.access_token) return { list: [], platform: conn.platform, error: "Token tidak tersedia." };
        const list = [];

        try {
          if (conn.platform === "YouTube" && conn.platform_user_id) {
            const cRes = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&allThreadsRelatedToChannelId=${conn.platform_user_id}&maxResults=15`,
              { headers: { Authorization: `Bearer ${conn.access_token}` } }
            );
            const cJson = await cRes.json();
            (cJson.items || []).forEach(item => {
              const top = item.snippet?.topLevelComment;
              if (top) {
                list.push({
                  msg_id: top.id,
                  brand_name: conn.brand_name,
                  platform: "YouTube",
                  post_id: item.snippet.videoId || "",
                  post_title: "YouTube Video",
                  sender_username: top.snippet.authorDisplayName || "@viewer",
                  comment_text: top.snippet.textDisplay || "",
                  received_at: top.snippet.publishedAt,
                  msg_type: "comment",
                  parent_id: "",
                  is_read: "0",
                  like_count: top.snippet.likeCount || 0,
                  reply_count: item.snippet.totalReplyCount || 0
                });
              }
            });
          }

          if (conn.platform === "Instagram" && conn.platform_user_id) {
            const mRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${conn.platform_user_id}/media?fields=id,caption,comments{id,text,username,timestamp,like_count,replies{id,text,username,timestamp,like_count}}&limit=5&access_token=${conn.access_token}`);
            const mJson = await mRes.json();
            (mJson.data || []).forEach(m => {
              (m.comments?.data || []).forEach(cm => {
                const replies = cm.replies?.data || [];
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
                  is_read: "0",
                  like_count: cm.like_count || 0,
                  reply_count: replies.length
                });
                replies.forEach(rp => {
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
                    is_read: "0",
                    like_count: rp.like_count || 0,
                    reply_count: 0
                  });
                });
              });
            });
          }

          if (conn.platform === "Threads") {
            const thRes = await fetchWithTimeout(`https://graph.threads.net/v1.0/me/threads?fields=id,text&limit=5&access_token=${conn.access_token}`);
            const thJson = await thRes.json();
            const threads = thJson.data || [];
            await Promise.all(threads.map(async (t) => {
              const repRes = await fetchWithTimeout(`https://graph.threads.net/v1.0/${t.id}/replies?fields=id,text,username,timestamp&access_token=${conn.access_token}`);
              const repJson = await repRes.json();
              (repJson.data || []).forEach(r => {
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
                  is_read: "0",
                  like_count: 0,
                  reply_count: 0
                });
              });
            }));
          }

          /* TikTok: TIDAK ADA endpoint komentar resmi (hanya comment_count
           * di video.list). Facebook: belum ada OAuth/Page. Keduanya
           * dilaporkan sebagai gagal sync yang jujur, bukan diam-diam. */
          if (conn.platform === "TikTok") {
            return { list, platform: conn.platform, error: "TikTok tidak menyediakan endpoint komentar resmi." };
          }
          if (conn.platform === "Facebook") {
            return { list, platform: conn.platform, error: "Facebook belum terhubung (belum ada OAuth/Page)." };
          }
        } catch (err) {
          console.error(`Inbox ${conn.platform} error:`, err.message);
          return { list, platform: conn.platform, error: err.message };
        }

        return { list, platform: conn.platform, error: null };
      });

      const inboxResults = await Promise.all(inboxTasks);
      const fetchedComments = inboxResults.flatMap(r => r.list);
      const perPlatform = inboxResults.map(r => ({ platform: r.platform, fetched: r.list.length, error: r.error || null }));

      if (fetchedComments.length > 0) {
        await postInboxBatchToGas(fetchedComments);
      }

      return res.status(200).json({ success: true, fetchedCount: fetchedComments.length, perPlatform });
    }

    // =========================================================================
    // MODE C2: FETCH REPLIES OF ONE THREAD (LAZY)
    // =========================================================================
    if (mode === "fetch_thread") {
      const conn = allConns.find(c => c.platform === platform);
      if (!conn || !conn.access_token) {
        return res.status(200).json({ success: false, error: `Akun ${platform} tidak terhubung.` });
      }
      /* YouTube/Instagram: balasan menempel ke komentar top-level. */
      const threadRootId = rootId || msgId;
      const rows = [];
      try {
        if (platform === "YouTube") {
          const r = await fetchWithTimeout(
            `https://www.googleapis.com/youtube/v3/comments?part=snippet&parentId=${threadRootId}&maxResults=20`,
            { headers: { Authorization: `Bearer ${conn.access_token}` } }
          );
          const j = await r.json();
          (j.items || []).forEach(it => {
            rows.push({
              msg_id: it.id, brand_name: conn.brand_name, platform: "YouTube",
              post_id: "", post_title: "",
              sender_username: it.snippet.authorDisplayName || "@viewer",
              comment_text: it.snippet.textDisplay || "", received_at: it.snippet.publishedAt,
              msg_type: "comment", parent_id: threadRootId, is_read: "0",
              like_count: it.snippet.likeCount || 0, reply_count: 0
            });
          });
        } else if (platform === "Instagram") {
          const r = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${threadRootId}/replies?fields=id,text,username,timestamp,like_count&access_token=${conn.access_token}`);
          const j = await r.json();
          (j.data || []).forEach(rp => {
            rows.push({
              msg_id: rp.id, brand_name: conn.brand_name, platform: "Instagram",
              post_id: "", post_title: "",
              sender_username: `@${rp.username}`,
              comment_text: rp.text, received_at: rp.timestamp,
              msg_type: "comment", parent_id: threadRootId, is_read: "0",
              like_count: rp.like_count || 0, reply_count: 0
            });
          });
        } else if (platform === "Threads") {
          const r = await fetchWithTimeout(`https://graph.threads.net/v1.0/${msgId}/conversation?fields=id,text,username,timestamp&access_token=${conn.access_token}`);
          const j = await r.json();
          (j.data || []).forEach(rp => {
            if (String(rp.id) === String(msgId)) return;
            rows.push({
              msg_id: rp.id, brand_name: conn.brand_name, platform: "Threads",
              post_id: msgId, post_title: "",
              sender_username: `@${rp.username}`,
              comment_text: rp.text, received_at: rp.timestamp,
              msg_type: "comment", parent_id: msgId, is_read: "0",
              like_count: 0, reply_count: 0
            });
          });
        } else {
          return res.status(200).json({ success: true, added: 0, unsupported: `Balasan ${platform} belum bisa ditarik — tidak ada endpoint resmi.` });
        }
      } catch (err) {
        return res.status(200).json({ success: false, error: err.message });
      }
      if (rows.length > 0) await postInboxBatchToGas(rows);
      return res.status(200).json({ success: true, added: rows.length });
    }

    // =========================================================================
    // MODE D: POST REAL REPLY TO PLATFORM API + UPDATE SHEET
    // =========================================================================
    // =========================================================================
    // MODE D: POST REAL REPLY TO PLATFORM API + UPDATE SHEET
    // =========================================================================
    if (mode === "send_reply") {
      const conn = allConns.find(c => c.platform === platform);
      let apiSent = false;
      let platformReplyId = "";

      /* Target balasan: YouTube/Instagram menempelkan balasan ke komentar
       * top-level (rootId); Threads bisa membalas balasan mana pun. */
      const replyTargetId = (platform === "Threads" ? msgId : (rootId || msgId));

      if (conn && conn.access_token && msgId) {
        try {
          if (platform === "YouTube") {
            const r = await fetchWithTimeout("https://www.googleapis.com/youtube/v3/comments?part=snippet", {
              method: "POST",
              headers: { Authorization: `Bearer ${conn.access_token}`, "Content-Type": "application/json" },
              body: JSON.stringify({ snippet: { parentId: replyTargetId, textOriginal: replyText } })
            });
            const j = await r.json().catch(() => ({}));
            if (r.ok && j.id) { apiSent = true; platformReplyId = j.id; }
          } else if (platform === "Instagram") {
            const r = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${replyTargetId}/replies`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ message: replyText, access_token: conn.access_token })
            });
            const j = await r.json().catch(() => ({}));
            if (r.ok && j.id) { apiSent = true; platformReplyId = j.id; }
          } else if (platform === "Threads") {
            const createRes = await fetchWithTimeout(`https://graph.threads.net/v1.0/me/threads`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ media_type: "TEXT", text: replyText, reply_to_id: replyTargetId, access_token: conn.access_token })
            });
            const createJson = await createRes.json();
            if (createJson.id) {
              const pubRes = await fetchWithTimeout(`https://graph.threads.net/v1.0/me/threads_publish`, {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ creation_id: createJson.id, access_token: conn.access_token })
              });
              const pubJson = await pubRes.json().catch(() => ({}));
              if (pubRes.ok) { apiSent = true; platformReplyId = pubJson.id || createJson.id; }
            }
          }
        } catch (repErr) {
          console.error(`Reply error on ${platform}:`, repErr.message);
        }
      }

      /* Simpan via action baru (kolom platform_reply_id + is_read); bila
       * GAS belum di-deploy, jatuh kembali ke action lama 'reply_inbox'. */
      const saveRes = await fetchWithTimeout(GAS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: API_SECRET,
          action: "inbox_save_reply",
          msgId,
          replyText,
          platformReplyId
        })
      });
      let saveJson = {};
      try { saveJson = await saveRes.json(); } catch (e) { saveJson = {}; }
      if (!(saveJson && saveJson.success) && saveJson.error && String(saveJson.error).indexOf("tidak dikenal") !== -1) {
        await fetchWithTimeout(GAS_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: API_SECRET, action: "reply_inbox", msgId, replyText })
        });
      }

      return res.status(200).json({ success: true, apiSent, platformReplyId });
    }

    // =========================================================================
    // MODE D2: MODERASI KOMENTAR (LIKE / HIDE / DELETE / REPORT)
    // Hanya aksi yang DIDUKUNG API platform yang dipanggil. Frontend sudah
    // menonaktifkan tombol yang tidak didukung; pemanggilan langsung ke
    // sini tetap ditolak dengan 'unsupported'. Sheet diperbarui lewat
    // action server-side 'inbox_moderate' (bila GAS sudah di-deploy).
    // =========================================================================
    if (mode === "inbox_action") {
      const conn = allConns.find(c => c.platform === platform);
      if (!conn || !conn.access_token) {
        return res.status(200).json({ success: false, error: `Akun ${platform} tidak terhubung.` });
      }
      let apiApplied = false;
      let message = "";
      let unsupported = null;
      const sheetFlags = {};

      try {
        if (platform === "YouTube") {
          if (action === "like" || action === "unlike") {
            const r = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/comments/rate?id=${encodeURIComponent(msgId)}&rating=${action === "like" ? "like" : "none"}`,
              { method: "POST", headers: { Authorization: `Bearer ${conn.access_token}` } }
            );
            apiApplied = r.ok;
            message = action === "like" ? "Komentar disukai di YouTube." : "Suka dibatalkan di YouTube.";
          } else if (action === "hide" || action === "unhide" || action === "delete") {
            const status = action === "hide" ? "heldForReview" : action === "unhide" ? "published" : "rejected";
            const r = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/comments/setModerationStatus?id=${encodeURIComponent(msgId)}&moderationStatus=${status}`,
              { method: "POST", headers: { Authorization: `Bearer ${conn.access_token}` } }
            );
            apiApplied = r.ok;
            message = action === "hide" ? "Komentar disembunyikan di YouTube." : action === "unhide" ? "Komentar ditampilkan lagi di YouTube." : "Komentar dihapus di YouTube.";
            if (apiApplied) {
              if (action === "hide") sheetFlags.hidden = true;
              if (action === "unhide") sheetFlags.hidden = false;
              if (action === "delete") sheetFlags.deleted = true;
            }
          } else if (action === "report") {
            const r = await fetchWithTimeout(
              `https://www.googleapis.com/youtube/v3/comments/markAsSpam?id=${encodeURIComponent(msgId)}`,
              { method: "POST", headers: { Authorization: `Bearer ${conn.access_token}` } }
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
              `https://graph.facebook.com/v21.0/${msgId}?hide=${action === "hide" ? "true" : "false"}&access_token=${conn.access_token}`,
              { method: "POST" }
            );
            apiApplied = r.ok;
            message = action === "hide" ? "Komentar disembunyikan di Instagram." : "Komentar ditampilkan lagi di Instagram.";
            if (apiApplied) sheetFlags.hidden = action === "hide";
          } else if (action === "delete") {
            const r = await fetchWithTimeout(
              `https://graph.facebook.com/v21.0/${msgId}?access_token=${conn.access_token}`,
              { method: "DELETE" }
            );
            apiApplied = r.ok;
            message = "Komentar dihapus di Instagram.";
            if (apiApplied) sheetFlags.deleted = true;
          } else if (action === "report") {
            /* Tidak ada endpoint laporkan komentar di IG Graph API:
             * tandai lokal + sembunyikan bila bisa. */
            const r = await fetchWithTimeout(
              `https://graph.facebook.com/v21.0/${msgId}?hide=true&access_token=${conn.access_token}`,
              { method: "POST" }
            );
            apiApplied = r.ok;
            message = "Komentar ditandai sebagai dilaporkan di Inbox" + (apiApplied ? " dan disembunyikan di Instagram." : " (gagal disembunyikan di Instagram).");
            sheetFlags.reported = true;
            if (apiApplied) sheetFlags.hidden = true;
          } else {
            unsupported = `Aksi '${action}' tidak dikenal.`;
          }
        } else if (platform === "Threads") {
          if (action === "like" || action === "unlike") {
            unsupported = "Threads API tidak menyediakan endpoint menyukai balasan.";
          } else if (action === "delete") {
            unsupported = "Threads hanya bisa menghapus balasan sendiri dan butuh scope threads_delete (belum diminta).";
          } else if (action === "hide" || action === "unhide") {
            const r = await fetchWithTimeout(`https://graph.threads.net/v1.0/${msgId}/manage_reply`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ hide: action === "hide" ? "true" : "false", access_token: conn.access_token })
            });
            apiApplied = r.ok;
            message = action === "hide" ? "Balasan disembunyikan di Threads." : "Balasan ditampilkan lagi di Threads.";
            if (apiApplied) sheetFlags.hidden = action === "hide";
          } else if (action === "report") {
            const r = await fetchWithTimeout(`https://graph.threads.net/v1.0/${msgId}/manage_reply`, {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ hide: "true", access_token: conn.access_token })
            });
            apiApplied = r.ok;
            message = "Balasan ditandai sebagai dilaporkan di Inbox" + (apiApplied ? " dan disembunyikan di Threads." : " (gagal disembunyikan di Threads).");
            sheetFlags.reported = true;
            if (apiApplied) sheetFlags.hidden = true;
          } else {
            unsupported = `Aksi '${action}' tidak dikenal.`;
          }
        } else {
          unsupported = `Moderasi ${platform} belum didukung — tidak ada endpoint resmi.`;
        }
      } catch (err) {
        return res.status(200).json({ success: false, error: err.message });
      }

      if (unsupported) {
        return res.status(200).json({ success: false, unsupported });
      }

      /* Persist ke Sheet (best-effort; GAS lama = tidak dikenal). */
      let sheetSaved = Object.keys(sheetFlags).length === 0;
      if (Object.keys(sheetFlags).length > 0) {
        try {
          const g = await fetchWithTimeout(GAS_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ secret: API_SECRET, action: "inbox_moderate", msgId, ...sheetFlags })
          });
          const gj = await g.json().catch(() => ({}));
          sheetSaved = !!(gj && gj.success);
        } catch (e) { sheetSaved = false; }
      }

      return res.status(200).json({ success: true, apiApplied, message, sheetSaved });
    }

    return res.status(200).json({ success: false, error: "Invalid mode" });
  } catch (err) {
    return res.status(200).json({ success: false, error: err.message });
  }
}
