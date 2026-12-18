/**
 * Tes murni Fase 2C: BestTime, learn_brand_style data kurang, validasi
 * state OAuth, AI tanpa GEMINI_API_KEY, Apify tanpa token, dan
 * simpan metrik/koneksi dengan db palsu. TIDAK memanggil API
 * platform/Gemini/Apify live.
 * Jalankan dari apps/api-worker: node --test test/ai-oauth.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { computeBestTime, saveContentMetrics } from "../src/actions/besttime.js";
import { actions as aiActions, checkAndConsumeQuota } from "../src/actions/ai.js";
import {
  buildConnectUrl,
  makeOAuthState,
  parseAndValidateState,
  saveOAuthConnection,
} from "../src/actions/oauth.js";
import { apifyHttp, apifyNormalizeItems } from "../src/actions/social.js";

/* ------------------------------ BestTime ------------------------------ */

function igRow(publishedAt, likes, comments, brand = "Monacruz") {
  return {
    brand_name: brand,
    platform: "Instagram",
    likes,
    comments,
    published_at: publishedAt,
  };
}

test("computeBestTime >=10 sampel: heatmap 7x24 + best day/hour Asia/Jakarta", () => {
  // 2026-12-07 = Senin. 19:00 WIB Senin engagement tertinggi.
  const rows = [
    igRow("2026-12-07T19:00:00+07:00", 100, 20),
    igRow("2026-12-14T19:30:00+07:00", 90, 10),
    igRow("2026-12-08T09:00:00+07:00", 10, 2),
    igRow("2026-12-09T09:00:00+07:00", 12, 1),
    igRow("2026-12-10T12:00:00+07:00", 8, 0),
    igRow("2026-12-11T12:00:00+07:00", 9, 3),
    igRow("2026-12-12T15:00:00+07:00", 20, 4),
    igRow("2026-12-13T15:00:00+07:00", 15, 5),
    igRow("2026-12-07T08:00:00+07:00", 5, 1),
    igRow("2026-12-08T20:00:00+07:00", 30, 6),
    // UTC 12:00 = 19:00 WIB Senin — konversi zona harus benar.
    igRow("2026-12-21T12:00:00Z", 110, 10),
    igRow("2026-12-09T21:00:00+07:00", 25, 5),
  ];
  const res = computeBestTime(rows, { brand: "Monacruz" });
  assert.equal(res.success, true);
  assert.equal(res.enoughData, true);
  assert.equal(res.sampleSize, 12);
  assert.equal(res.timezone, "Asia/Jakarta");
  assert.equal(res.bestPostingDay, "Monday");
  assert.equal(res.bestPostingHour, "19:00");
  assert.equal(res.postsByDayOfWeek.length, 7);
  assert.equal(res.postsByHour.length, 24);
  assert.equal(res.heatmap.length, 7);
  for (const row of res.heatmap) assert.equal(row.length, 24);
  assert.equal(res.heatmapPosts.length, 7);
  const totalPosts = res.heatmapPosts.flat().reduce((a, b) => a + b, 0);
  assert.equal(totalPosts, 12);
  // Senin (indeks 1) jam 19: rata-rata (120+100+120)/3 = 113.
  assert.equal(res.heatmap[1][19], 113);
  assert.equal(res.heatmapPosts[1][19], 3);
});

test("computeBestTime <10 sampel: data belum cukup, tanpa rekomendasi karangan", () => {
  const rows = [7, 8, 9, 10, 11].map((d) =>
    igRow(`2026-12-${String(d).padStart(2, "0")}T19:00:00+07:00`, 50, 5)
  );
  const res = computeBestTime(rows, { brand: "Monacruz" });
  assert.equal(res.success, true);
  assert.equal(res.enoughData, false);
  assert.equal(res.sampleSize, 5);
  assert.match(res.message, /belum cukup/i);
  assert.equal(res.bestPostingDay, undefined);
  assert.equal(res.bestPostingHour, undefined);
});

test("computeBestTime menolak platform selain Instagram dan baris invalid", () => {
  const res = computeBestTime([], { platform: "TikTok" });
  assert.equal(res.success, false);
  assert.match(res.error, /hanya mendukung Instagram/);

  const rows = [
    igRow("bukan-tanggal", 999, 999),
    { brand_name: "Monacruz", platform: "TikTok", likes: 999, comments: 999, published_at: "2026-12-07T19:00:00+07:00" },
    igRow("2026-12-07T19:00:00+07:00", 10, 1, "BrandLain"),
  ];
  const filtered = computeBestTime(rows, { brand: "Monacruz" });
  assert.equal(filtered.sampleSize, 0);
  assert.equal(filtered.enoughData, false);
});

test("saveContentMetrics: upsert per instagram_media_id, content_id FK aman", async () => {
  const upserts = [];
  const db = {
    async select(table) {
      return []; // tidak ada baris lama, content_id tidak dikenal
    },
    async upsert(table, rows, onConflict) {
      upserts.push({ table, rows, onConflict });
      return rows;
    },
  };
  const res = await saveContentMetrics(
    db,
    [
      {
        instagram_media_id: "media1",
        content_id: "media1", // gaya GAS lama — bukan id contents
        likes: 10,
        comments: 2,
        published_at: "2026-12-07T19:00:00+07:00",
      },
      { instagram_media_id: "media1", likes: 11, comments: 3 }, // dedup batch
      { likes: 1 }, // tanpa kunci -> skipped
    ],
    "Monacruz"
  );
  assert.equal(res.success, true);
  assert.equal(res.added, 1);
  assert.equal(res.skipped, 1);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].table, "content_metrics");
  assert.equal(upserts[0].rows[0].metric_id, "media1");
  assert.equal(upserts[0].rows[0].content_id, null);
  assert.equal(upserts[0].rows[0].likes, 11);
});

/* --------------------------- learn_brand_style --------------------------- */

test("learn_brand_style: caption <3 gagal jujur belum cukup data", async () => {
  const db = {
    async select() {
      return [
        { caption: "Caption satu #parfum", content_status: "Published" },
        { caption: "Caption dua", content_status: "Published" },
      ];
    },
    async selectOne() { return null; },
    async update() { throw new Error("tidak boleh menyimpan"); },
    async insert() { throw new Error("tidak boleh menyimpan"); },
  };
  const res = await aiActions.learn_brand_style(
    { env: {}, db, user: { email: "a@b.c" } },
    { brandName: "Monacruz" }
  );
  assert.equal(res.success, false);
  assert.match(res.error, /Belum cukup data/);
  assert.match(res.error, /baru 2 caption/);
});

/* ------------------------------- OAuth ------------------------------- */

test("validasi state OAuth menolak platform tak dikenal/kadaluarsa/rusak", () => {
  const good = makeOAuthState("Threads", "Monacruz");
  const parsed = parseAndValidateState(good);
  assert.equal(parsed.platform, "Threads");
  assert.equal(parsed.brand, "Monacruz");

  const badPlatform = encodeURIComponent(
    JSON.stringify({
      platform: "Facebook",
      brand: "Monacruz",
      nonce: "12345678-abcd",
      exp: Date.now() + 60000,
    })
  );
  assert.throws(() => parseAndValidateState(badPlatform), /STATE_platform_tidak_dikenal/);

  const expired = encodeURIComponent(
    JSON.stringify({
      platform: "Threads",
      brand: "Monacruz",
      nonce: "12345678-abcd",
      exp: Date.now() - 1000,
    })
  );
  assert.throws(() => parseAndValidateState(expired), /STATE_kadaluarsa/);
  assert.throws(() => parseAndValidateState("bukan-json"), /STATE_tidak_valid/);
  assert.throws(() => parseAndValidateState(""), /STATE_tidak_valid/);
});

test("buildConnectUrl: Threads scope insights, IG scope klasik, env kosong gagal jelas", () => {
  const base = "https://contentplanz.cv";
  const threads = buildConnectUrl(
    { THREADS_APP_ID: "tid" },
    "Threads",
    "Monacruz",
    base
  );
  assert.match(threads, /threads_manage_insights/);
  assert.match(threads, /redirect_uri=https%3A%2F%2Fcontentplanz\.cv%2Fapi%2Foauth/);

  const ig = buildConnectUrl(
    { META_APP_ID: "mid", META_IG_CONFIG_ID: "cfg" },
    "Instagram",
    "Monacruz",
    base
  );
  assert.match(ig, /client_id=mid/);
  assert.match(ig, /scope=pages_show_list/);
  assert.match(ig, /instagram_content_publish/);
  assert.match(ig, /redirect_uri=https%3A%2F%2Fcontentplanz\.cv%2F&/);

  const tiktok = buildConnectUrl(
    { TIKTOK_CLIENT_KEY: "ttkey" },
    "TikTok",
    "Clipper Indo",
    base
  );
  assert.match(
    tiktok,
    /scope=user\.info\.basic,user\.info\.profile,user\.info\.stats,video\.list,video\.publish,video\.upload&/
  );

  assert.throws(
    () => buildConnectUrl({}, "YouTube", "Babol", base),
    /GOOGLE_CLIENT_ID_belum_diset/
  );
  assert.throws(
    () => buildConnectUrl({}, "Instagram", "Monacruz", base),
    /META_APP_ID_belum_diset/
  );
});

test("saveOAuthConnection: metadata + token terpisah, per channel YouTube", async () => {
  const upserts = [];
  const db = {
    async selectOne() {
      return null;
    },
    async select() {
      return [];
    },
    async upsert(table, rows, onConflict) {
      upserts.push({ table, rows, onConflict });
      return rows;
    },
  };
  const res = await saveOAuthConnection(db, {
    brand_name: "Babol",
    platform: "YouTube",
    platform_user_id: "UCchannelGlobal",
    username: "Babol Global",
    access_token: "tok-akses",
    refresh_token: "tok-refresh",
    expires_at: "2026-12-12T14:00:00.000Z",
  });
  assert.equal(res.success, true);
  assert.ok(res.conn_id);
  const connUpsert = upserts.find((u) => u.table === "oauth_connections");
  const tokenUpsert = upserts.find((u) => u.table === "oauth_tokens");
  assert.equal(connUpsert.rows[0].platform_user_id, "UCchannelGlobal");
  assert.equal(connUpsert.rows[0].status, "Connected");
  assert.equal(connUpsert.rows[0].access_token, undefined);
  assert.equal(tokenUpsert.rows[0].connection_id, res.conn_id);
  assert.equal(tokenUpsert.rows[0].access_token, "tok-akses");
});

/* --------------------------------- AI --------------------------------- */

function fakeCtx(env = {}) {
  return {
    env,
    user: { email: "ferry@example.com" },
    authType: "user",
    db: {
      async selectOne() {
        return null;
      },
      async select() {
        return [];
      },
      async insert(rows) {
        return rows;
      },
      async upsert(table, rows) {
        return rows;
      },
      async update() {
        return [];
      },
      async delete() {
        return [];
      },
    },
  };
}

test("AI tanpa GEMINI_API_KEY: error jelas, bukan pura-pura", async () => {
  const ctx = fakeCtx({});
  const chat = await aiActions.ai_chat(ctx, { message: "halo", brand: "Monacruz" });
  assert.equal(chat.success, false);
  assert.match(chat.error, /GEMINI_API_KEY/);

  const caption = await aiActions.ai_caption(ctx, {
    prompt: "promo parfum",
    brandName: "Monacruz",
    platform: "Instagram",
  });
  assert.equal(caption.success, false);
  assert.match(caption.error, /GEMINI_API_KEY/);

  const gen = await aiActions.generate_ai_content(ctx, {
    type: "hook",
    topic: "parfum",
    brandName: "Monacruz",
  });
  assert.equal(gen.success, false);
  assert.match(gen.error, /GEMINI_API_KEY/);

  const improve = await aiActions.ai_improve(ctx, { text: "halo", mode: "casual" });
  assert.equal(improve.success, false);
  assert.match(improve.error, /GEMINI_API_KEY/);
});

test("kuota AI: 60/24 jam habis ditolak", async () => {
  const db = {
    async selectOne() {
      return {
        username: "ferry@example.com",
        window_start: new Date().toISOString(),
        request_count: 60,
      };
    },
    async update() {
      throw new Error("tidak boleh update saat kuota habis");
    },
  };
  const quota = await checkAndConsumeQuota(db, "ferry@example.com");
  assert.equal(quota.allowed, false);
  assert.equal(quota.remaining, 0);
  assert.equal(quota.limit, 60);
});

/* -------------------------------- Apify -------------------------------- */

test("Apify tanpa token: health false, start 503 jelas", async () => {
  const ctx = { env: {}, db: {}, user: { email: "a@b.c" } };
  const health = await apifyHttp(
    ctx,
    new Request("https://contentplanz.cv/api/apify"),
    {}
  );
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.apifyConnected, false);

  const start = await apifyHttp(
    ctx,
    new Request("https://contentplanz.cv/api/apify", { method: "POST" }),
    { platform: "tiktok", query: "parfum", days: 7 }
  );
  assert.equal(start.status, 503);
  const startJson = await start.json();
  assert.equal(startJson.success, false);
  assert.match(startJson.error, /APIFY_API_TOKEN/);
});

test("normalisasi Apify: filter hari + shares null untuk Instagram", () => {
  const now = Date.now();
  const items = apifyNormalizeItems(
    "instagram",
    [
      {
        caption: "baru",
        url: "https://instagram.com/p/1",
        timestamp: new Date(now - 86400000).toISOString(),
        likesCount: 10,
        commentsCount: 2,
      },
      {
        caption: "lama",
        url: "https://instagram.com/p/2",
        timestamp: new Date(now - 40 * 86400000).toISOString(),
        likesCount: 999,
        commentsCount: 999,
      },
    ],
    7
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "baru");
  assert.equal(items[0].shares, null);
});
