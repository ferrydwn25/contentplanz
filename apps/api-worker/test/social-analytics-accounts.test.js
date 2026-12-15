import { test } from "node:test";
import assert from "node:assert/strict";
import { socialSyncHttp } from "../src/actions/social.js";

/* Mode Semua Brand: analitik harus memuat SEMUA akun terhubung
 * per platform (accounts[] + metrik per akun), bukan koneksi
 * pertama saja. Angka byPlatform adalah agregat semua akun. */

const exp = new Date(Date.now() + 3600e3).toISOString();
const conns = [
  { conn_id: "yt1", brand_name: "Babol", platform: "YouTube", platform_user_id: "UC1", username: "Babol Indo", status: "Connected", expires_at: exp },
  { conn_id: "yt2", brand_name: "Clipper Indo", platform: "YouTube", platform_user_id: "UC2", username: "Daily Mind Clip", status: "Connected", expires_at: exp },
  { conn_id: "th1", brand_name: "Ferry", platform: "Threads", platform_user_id: "t1", username: "trashtalknfer", status: "Connected", expires_at: exp },
  { conn_id: "th2", brand_name: "Clipper Indo", platform: "Threads", platform_user_id: "t2", username: "dailymindcl", status: "Connected", expires_at: exp },
];

function ctx() {
  return {
    env: {},
    db: {
      select: async (table) => {
        if (table === "oauth_connections") return conns;
        if (table === "oauth_tokens")
          return conns.map((c) => ({
            connection_id: c.conn_id,
            access_token: "tok-" + c.conn_id,
            refresh_token: "ref",
            expires_at: exp,
          }));
        if (table === "accounts")
          return conns.map((c) => ({ account_id: "a-" + c.conn_id, username: c.username }));
        return [];
      },
      upsert: async () => ({}),
      update: async () => [{}],
    },
  };
}

const jsonRes = (obj) =>
  new Response(JSON.stringify(obj), { headers: { "Content-Type": "application/json" } });

test("analytics Semua Brand: semua akun YouTube & Threads tampil per akun", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("youtube/v3/channels")) {
      const id = new URL(u).searchParams.get("id");
      const subs = id === "UC1" ? "1000" : "500";
      return jsonRes({
        items: [{
          id,
          statistics: { subscriberCount: subs, viewCount: "9000" },
          contentDetails: { relatedPlaylists: { uploads: "PL" + id } },
        }],
      });
    }
    if (u.includes("youtube/v3/playlistItems")) return jsonRes({ items: [] });
    if (u.includes("threads_insights"))
      return jsonRes({
        data: [
          { name: "followers_count", total_value: { value: 100 } },
          { name: "views", total_value: { value: 2000 } },
          { name: "likes", total_value: { value: 50 } },
        ],
      });
    if (u.includes("/me/threads")) return jsonRes({ data: [] });
    return jsonRes({});
  };
  try {
    const res = await socialSyncHttp(
      ctx(),
      new Request("https://contentplanz.cv/api/social-sync?mode=analytics&brand=ALL")
    );
    const body = await res.json();
    assert.equal(body.success, true);
    const yt = body.summary.byPlatform.YouTube;
    assert.equal(yt.accounts.length, 2);
    assert.deepEqual(
      yt.accounts.map((a) => a.username).sort(),
      ["Babol Indo", "Daily Mind Clip"]
    );
    assert.equal(yt.followers, 1500);
    assert.equal(
      yt.accounts.reduce((n, a) => n + (a.followers || 0), 0),
      1500
    );
    assert.ok(yt.accounts.every((a) => a.connected));
    const th = body.summary.byPlatform.Threads;
    assert.equal(th.accounts.length, 2);
    assert.equal(th.followers, 200);
    assert.equal(th.views, 4000);
  } finally {
    globalThis.fetch = orig;
  }
});
