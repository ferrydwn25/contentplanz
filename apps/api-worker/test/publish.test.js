import assert from "node:assert/strict";
import test from "node:test";

import { normalizeTime, publishBackoffMinutes } from "../src/lib/util.js";
import { resolveConnection } from "../src/lib/tokens.js";
import {
  decideClaim,
  dueParams,
  markPublishResult,
} from "../src/actions/publish.js";
import {
  decideDispatcherAction,
  runDispatcher,
} from "../src/publish/dispatcher.js";
import { computeChunkPlan } from "../src/publish/tiktok.js";
import { isValidYouTubeVideoId, parseDriveFileId } from "../src/publish/youtube.js";
import { resolvePublishConnection } from "../src/publish/refresh.js";

test("publishBackoffMinutes: 5/15/30/60 lalu Failed", () => {
  assert.equal(publishBackoffMinutes(1), 5);
  assert.equal(publishBackoffMinutes(2), 15);
  assert.equal(publishBackoffMinutes(3), 30);
  assert.equal(publishBackoffMinutes(4), 60);
  assert.equal(publishBackoffMinutes(5), null);
  assert.equal(publishBackoffMinutes(6), null);
});

test("normalizeTime dua digit untuk due", () => {
  assert.equal(normalizeTime("9:00"), "09:00");
  assert.equal(normalizeTime("19:00"), "19:00");
  assert.equal(normalizeTime("9:00:00"), "09:00");
  assert.equal(normalizeTime("25:00"), null);
  assert.equal(normalizeTime(""), null);
  assert.equal(normalizeTime(null), null);
});

test("dueParams: jam satu digit dinormalisasi, default Asia/Jakarta", () => {
  assert.deepEqual(dueParams({ date: "2026-12-12", hour: "9" }), {
    date: "2026-12-12",
    hour: "09",
  });
  // 2026-12-12T02:30:00Z = 09:30 WIB.
  assert.deepEqual(dueParams({}, new Date("2026-12-12T02:30:00Z")), {
    date: "2026-12-12",
    hour: "09",
  });
});

test("decideClaim: Ready/Retry boleh, Uploading segar already_claimed, basi boleh", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  assert.equal(decideClaim({ content_status: "Ready" }, now).allowed, true);
  assert.equal(decideClaim({ content_status: "Retry" }, now).allowed, true);
  const fresh = decideClaim(
    { content_status: "Uploading", worker_last_seen: "2026-12-12T11:30:00Z" },
    now
  );
  assert.equal(fresh.allowed, false);
  assert.equal(fresh.error, "already_claimed");
  const stale = decideClaim(
    { content_status: "Uploading", worker_last_seen: "2026-12-12T10:00:00Z" },
    now
  );
  assert.equal(stale.allowed, true);
  assert.equal(decideClaim({ content_status: "Published" }, now).error, "already_claimed");
  assert.equal(decideClaim(null, now).allowed, false);
});

function fakeDb({ connections = [], contents = {} } = {}) {
  const calls = { updates: [], rpc: [] };
  return {
    calls,
    async selectOne(table, query) {
      if (table === "oauth_connections") {
        const m = query.match(/conn_id=eq\.([^&]+)/);
        return connections.find((c) => c.conn_id === (m && m[1])) || null;
      }
      if (table === "contents") {
        const m = query.match(/content_id=eq\.([^&]+)/);
        return contents[m && m[1]] || null;
      }
      return null;
    },
    async select(table, query) {
      if (table !== "oauth_connections") return [];
      return connections.filter((c) => {
        const brand = query.match(/brand_name=eq\.([^&]+)/);
        const platform = query.match(/platform=eq\.([^&]+)/);
        return (
          (!brand || c.brand_name === brand[1]) &&
          (!platform || c.platform === platform[1])
        );
      });
    },
    async update(table, filter, patch) {
      calls.updates.push({ table, filter, patch });
      return [{ ok: true }];
    },
    async rpc(fn, args) {
      calls.rpc.push({ fn, args });
      throw new Error("rpc belum ada");
    },
  };
}

test("resolveConnection: conn_id tak dikenal gagal tegas, tidak fallback channel lain", async () => {
  const db = fakeDb({
    connections: [
      { conn_id: "conn-babol-global", brand_name: "Babol", platform: "YouTube", status: "Connected" },
    ],
  });
  await assert.rejects(
    resolveConnection(db, { connId: "conn-ngawur", brand: "Babol", platform: "YouTube" }),
    /conn_id_tidak_dikenal/
  );
  await assert.rejects(
    resolvePublishConnection(db, { connId: "conn-ngawur", brand: "Babol", platform: "youtube" }),
    /conn_id_tidak_dikenal/
  );
  const known = await resolvePublishConnection(db, {
    connId: "conn-babol-global",
    brand: "Babol",
    platform: "youtube",
  });
  assert.equal(known.conn_id, "conn-babol-global");
});

test("decideDispatcherAction: YouTube >100MB ke antrean large", () => {
  const big = decideDispatcherAction({
    content_id: "c1",
    platform: "YouTube",
    file_size_bytes: 150 * 1024 * 1024,
    scheduled_time: "19:00",
  });
  assert.equal(big.action, "queue_large");
  const small = decideDispatcherAction({
    content_id: "c2",
    platform: "YouTube",
    file_size_bytes: 50 * 1024 * 1024,
    scheduled_time: "19:00",
  });
  assert.equal(small.action, "publish");
  const already = decideDispatcherAction({
    content_id: "c3",
    platform: "YouTube",
    large_upload: true,
  });
  assert.equal(already.action, "queue_large");
  assert.equal(already.alreadyQueued, true);
  // TikTok besar tidak masuk antrean YouTube.
  assert.equal(
    decideDispatcherAction({ content_id: "c4", platform: "TikTok", file_size_bytes: 500 * 1024 * 1024 }).action,
    "publish"
  );
  assert.equal(
    decideDispatcherAction({ content_id: "c5", platform: "Threads", platform_post_id: "x" }).reason,
    "already_published"
  );
});

test("runDispatcher: video >100MB diantrekan tanpa publish, kegagalan tidak menghentikan antrean", async () => {
  const updates = [];
  const db = {
    async rpc(fn, args) {
      assert.equal(fn, "due_posts");
      assert.equal(args.p_hour, "19");
      return [
        {
          content_id: "yt-big",
          brand_name: "Babol",
          platform: "YouTube",
          file_size_bytes: 200 * 1024 * 1024,
          scheduled_time: "19:00",
          content_status: "Ready",
        },
        {
          content_id: "th-1",
          brand_name: "Monacruz",
          platform: "Threads",
          scheduled_time: "19:00",
          content_status: "Ready",
        },
        {
          content_id: "ig-1",
          brand_name: "Monacruz",
          platform: "Instagram",
          scheduled_time: "19:00",
          content_status: "Ready",
        },
      ];
    },
    async update(table, filter, patch) {
      updates.push({ table, filter, patch });
      return [{ content_id: "yt-big" }];
    },
    async selectOne() {
      return null;
    },
  };
  const publishedIds = [];
  const summary = await runDispatcher(
    { env: {}, db },
    {
      date: "2026-12-12",
      hour: "19",
      publishOneFn: async (ctx, post) => {
        publishedIds.push(post.content_id);
        if (post.content_id === "th-1") {
          return { ok: false, reason: "gagal_menerbitkan_threads", detail: "x", retryable: true };
        }
        return { ok: true, platformPostId: "ig-post-1" };
      },
    }
  );
  assert.equal(summary.success, true);
  assert.equal(summary.processed, 3);
  assert.equal(summary.queued, 1);
  assert.equal(summary.published, 1);
  assert.equal(summary.failed, 1);
  assert.deepEqual(publishedIds, ["th-1", "ig-1"]); // yt-big tidak di-publish di sini
  assert.equal(updates.length, 1);
  assert.equal(updates[0].patch.large_upload, true);
  assert.match(updates[0].filter, /yt-big/);
  // Ringkasan tidak membawa token.
  assert.equal(JSON.stringify(summary).includes("access_token"), false);
});

test("runDispatcher: RPC due_posts gagal = success false jelas, tanpa fallback", async () => {
  const db = {
    async rpc() {
      throw new Error("function due_posts does not exist");
    },
  };
  const summary = await runDispatcher({ env: {}, db }, { date: "2026-12-12", hour: "9" });
  assert.equal(summary.success, false);
  assert.match(summary.error, /due_posts gagal/);
  assert.equal(summary.checkedAt, "2026-12-12 09:00 WIB");
  assert.equal(summary.processed, 0);
});

test("markPublishResult fallback RPC: backoff Retry lalu Failed di percobaan 5", async () => {
  const db = fakeDb({
    contents: { c1: { content_id: "c1", publish_attempts: 0 } },
  });
  const ctx = { env: {}, db };
  const first = await markPublishResult(ctx, {
    content_id: "c1",
    success: false,
    error: "token_youtube_ditolak",
  });
  assert.equal(first.success, true);
  assert.equal(first.status, "Retry");
  assert.equal(first.publish_attempts, 1);
  assert.equal(first.rpc_fallback, true);
  const patch = db.calls.updates.at(-1).patch;
  assert.equal(patch.content_status, "Retry");
  assert.ok(new Date(patch.next_retry_at) > new Date());

  const db5 = fakeDb({
    contents: { c1: { content_id: "c1", publish_attempts: 4 } },
  });
  const fifth = await markPublishResult(
    { env: {}, db: db5 },
    { content_id: "c1", status: "Retry", publish_error: "gagal lagi" }
  );
  assert.equal(fifth.status, "Failed");
  assert.equal(fifth.publish_attempts, 5);
  assert.equal(db5.calls.updates.at(-1).patch.next_retry_at, null);
});

test("computeChunkPlan TikTok: chunk 5-64MB, sisa ke chunk terakhir", () => {
  assert.deepEqual(computeChunkPlan(3 * 1024 * 1024), {
    chunkSize: 3 * 1024 * 1024,
    totalChunkCount: 1,
  });
  const plan = computeChunkPlan(25 * 1024 * 1024);
  assert.equal(plan.chunkSize, 10 * 1024 * 1024);
  assert.equal(plan.totalChunkCount, 2);
  assert.throws(
    () => computeChunkPlan(0),
    (err) => err.code === "ukuran_video_tidak_valid"
  );
});

test("validasi video id YouTube 11 karakter + parse Drive id", () => {
  assert.equal(isValidYouTubeVideoId("dQw4w9WgXcQ"), true);
  assert.equal(isValidYouTubeVideoId("pendek"), false);
  assert.equal(isValidYouTubeVideoId("terlalu-panjang-sekali"), false);
  assert.equal(
    parseDriveFileId("https://drive.google.com/file/d/1AbC_dEf-123/view?usp=sharing"),
    "1AbC_dEf-123"
  );
  assert.equal(parseDriveFileId("https://example.com/video.mp4"), "");
});
