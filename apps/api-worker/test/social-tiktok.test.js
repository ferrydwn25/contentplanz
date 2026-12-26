import { test } from "node:test";
import assert from "node:assert/strict";
import { socialSyncHttp } from "../src/actions/social.js";

/* Scope TikTok yang disetujui: user.info.basic/profile/stats,
 * video.list, video.publish, video.upload. Token lama hasil connect
 * sebelum persetujuan belum membawa stats/video.list, tapi itu BUKAN
 * token mati: analitik tetap connected, metrik ditandai tidak
 * tersedia, dan catatan jujur meminta reconnect. Token baru harus
 * benar-benar menarik followers + views video.list. */

function ctxWithTikTok() {
  const conn = {
    conn_id: "tt1",
    brand_name: "Clipper Indo",
    platform: "TikTok",
    platform_user_id: "open1",
    username: "dailymind",
    status: "Connected",
    expires_at: new Date(Date.now() + 3600e3).toISOString(),
  };
  return {
    env: {},
    db: {
      select: async (table) => {
        if (table === "oauth_connections") return [conn];
        if (table === "oauth_tokens")
          return [
            {
              connection_id: "tt1",
              access_token: "tok",
              refresh_token: "ref",
              expires_at: conn.expires_at,
            },
          ];
        if (table === "accounts")
          return [{ account_id: "a1", username: "dailymind" }];
        return [];
      },
      upsert: async () => ({}),
    },
  };
}

async function analyticsWithFetch(fetchImpl) {
  const orig = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const res = await socialSyncHttp(
      ctxWithTikTok(),
      new Request("https://contentplanz.cv/api/social-sync?mode=analytics&brand=Clipper%20Indo")
    );
    return res.json();
  } finally {
    globalThis.fetch = orig;
  }
}

const jsonRes = (obj) =>
  new Response(JSON.stringify(obj), {
    headers: { "Content-Type": "application/json" },
  });

test("TikTok scope stats ditolak: tetap connected, metrik tidak tersedia", async () => {
  const body = await analyticsWithFetch(async (url) => {
    const u = String(url);
    if (u.includes("/v2/user/info/") && u.includes("follower_count"))
      return jsonRes({
        error: { code: "scope_not_authorized", message: "scope not authorized" },
      });
    if (u.includes("/v2/user/info/"))
      return jsonRes({
        data: { user: { open_id: "open1", display_name: "dailymind" } },
        error: { code: "ok" },
      });
    if (u.includes("/v2/video/list/"))
      return jsonRes({
        error: { code: "scope_not_authorized", message: "scope not authorized" },
      });
    throw new Error("fetch tak terduga: " + u);
  });
  const tt = body.summary.byPlatform.TikTok;
  assert.equal(tt.connected, true);
  assert.equal(tt.followersAvailable, false);
  assert.equal(tt.viewsAvailable, false);
  assert.match(tt.metricsNote, /user\.info\.stats/);
  assert.deepEqual(tt.accounts, [
    { username: "dailymind", brand_name: "Clipper Indo", conn_id: "tt1", connected: true, followers: null, views: 0, engagement: 0, posts: 0, retention: 0, retentionEstimated: true },
  ]);
  assert.match(tt.metricsNote, /dihubungkan ulang/);
  assert.ok(
    body.summary.insights.some((i) => i.includes("dihubungkan ulang")),
    "fallback token lama harus jujur meminta reconnect"
  );
});

test("TikTok token benar-benar ditolak: connected false + warning", async () => {
  const body = await analyticsWithFetch(async (url) => {
    if (String(url).includes("/v2/user/info/"))
      return jsonRes({
        error: { code: "access_token_invalid", message: "token invalid" },
      });
    throw new Error("fetch tak terduga: " + url);
  });
  const tt = body.summary.byPlatform.TikTok;
  assert.equal(tt.connected, false);
  assert.deepEqual(tt.accounts, [
    { username: "dailymind", brand_name: "Clipper Indo", conn_id: "tt1", connected: false, followers: null, views: 0, engagement: 0, posts: 0, retention: 0, retentionEstimated: true },
  ]);
  assert.ok(body.summary.insights.some((i) => i.includes("token invalid")));
});

test("TikTok token baru: stats + video.list ditarik ke analitik", async () => {
  const body = await analyticsWithFetch(async (url) => {
    const u = String(url);
    if (u.includes("/v2/user/info/") && u.includes("follower_count"))
      return jsonRes({
        data: {
          user: {
            open_id: "open1",
            display_name: "dailymind",
            follower_count: 1234,
            likes_count: 5678,
            video_count: 9,
          },
        },
        error: { code: "ok" },
      });
    if (u.includes("/v2/video/list/"))
      return jsonRes({
        data: {
          videos: [
            {
              id: "v1",
              title: "Video satu",
              create_time: 1766000000,
              view_count: 1000,
              like_count: 50,
              comment_count: 5,
              share_count: 2,
            },
            {
              id: "v2",
              title: "Video dua",
              create_time: 1766100000,
              view_count: 500,
              like_count: 20,
              comment_count: 3,
              share_count: 1,
            },
          ],
        },
        error: { code: "ok" },
      });
    throw new Error("fetch tak terduga: " + u);
  });
  const tt = body.summary.byPlatform.TikTok;
  assert.equal(tt.connected, true);
  assert.equal(tt.followersAvailable, true);
  assert.equal(tt.viewsAvailable, true);
  assert.equal(tt.followers, 1234);
  assert.equal(tt.views, 1500);
  assert.equal(tt.engagement, 81);
  assert.equal(tt.posts, 2);
  assert.equal(tt.metricsNote, "");
  assert.deepEqual(tt.accounts, [
    { username: "dailymind", brand_name: "Clipper Indo", conn_id: "tt1", connected: true, followers: 1234, views: 1500, engagement: 81, posts: 2, retention: 0, retentionEstimated: true },
  ]);
});
