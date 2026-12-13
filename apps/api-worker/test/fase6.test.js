/**
 * Tes Fase 6: jembatan GAS (mock fetch), get_youtube_source Drive
 * privat, proxy init/finalize Drive + upsert media_library,
 * learn_brand_style jalur statistik, gerbang jadwal antrean worker,
 * dan wrapper TikTok/IG saat jembatan gagal. Tanpa jaringan live.
 * Jalankan: cd apps/api-worker && node --test test/fase6.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchDriveSource,
  gasBridgeAvailable,
  postGasAction,
} from "../src/lib/gas-bridge.js";
import { actions as publishActions, decideClaim } from "../src/actions/publish.js";
import { actions as dataActions } from "../src/actions/data.js";
import { actions as aiActions, summarizeCaptionStyle } from "../src/actions/ai.js";
import { publishTikTok } from "../src/publish/tiktok.js";
import { publishInstagram } from "../src/publish/instagram.js";

const GAS_ENV = {
  GAS_EXEC_URL: "https://script.google.com/macros/s/EXAMPLE/exec",
  GAS_API_SECRET: "secret-uji",
};

/** fetch palsu: handler(bodyJson) -> {status?, json} ; mencatat panggilan. */
function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, options, body });
    const out = handler(body, url, options);
    return {
      ok: (out.status || 200) < 400,
      status: out.status || 200,
      async json() {
        return out.json;
      },
    };
  };
  return { fetchImpl, calls };
}

test("jembatan GAS: env kosong gagal jelas, secret tidak bocor ke error", async () => {
  assert.equal(gasBridgeAvailable({}), false);
  assert.equal(gasBridgeAvailable(GAS_ENV), true);
  await assert.rejects(
    () => postGasAction({}, "init_drive_upload", {}),
    /GAS_EXEC_URL belum diisi/
  );
  await assert.rejects(
    () => postGasAction({ GAS_EXEC_URL: GAS_ENV.GAS_EXEC_URL }, "x", {}),
    /GAS_API_SECRET belum diisi/
  );
  const { fetchImpl, calls } = mockFetch(() => ({
    json: { success: false, error: "Jenis file tidak diizinkan: text/plain." },
  }));
  await assert.rejects(
    () => postGasAction(GAS_ENV, "init_drive_upload", { mimeType: "text/plain" }, { fetchImpl }),
    (err) => {
      assert.match(err.message, /Jenis file tidak diizinkan/);
      assert.equal(err.message.includes("secret-uji"), false);
      return true;
    }
  );
  // Secret + action memang terkirim di body server-ke-server.
  assert.equal(calls[0].body.secret, "secret-uji");
  assert.equal(calls[0].body.action, "init_drive_upload");
});

test("fetchDriveSource: mode large dan base64 dinormalisasi, kosong gagal", async () => {
  const large = mockFetch(() => ({
    json: {
      success: true, mode: "large",
      downloadUrl: "https://www.googleapis.com/drive/v3/files/abc?alt=media",
      accessToken: "tok-drive", fileSize: 123456789,
      mimeType: "video/mp4", fileName: "video.mp4",
    },
  }));
  const src = await fetchDriveSource(GAS_ENV, "abc", { fetchImpl: large.fetchImpl });
  assert.equal(src.mode, "large");
  assert.equal(src.fileSize, 123456789);
  assert.equal(src.accessToken, "tok-drive");

  const b64 = mockFetch(() => ({
    json: { success: true, mode: "base64", base64: "aGVsbG8=", fileSize: 5, mimeType: "video/mp4", fileName: "kecil.mp4" },
  }));
  const src2 = await fetchDriveSource(GAS_ENV, "abc", { fetchImpl: b64.fetchImpl });
  assert.equal(src2.mode, "base64");
  assert.equal(src2.base64, "aGVsbG8=");

  const empty = mockFetch(() => ({ json: { success: true, mode: "large", fileSize: 0 } }));
  await assert.rejects(
    () => fetchDriveSource(GAS_ENV, "abc", { fetchImpl: empty.fetchImpl }),
    /tidak mengembalikan sumber video yang valid/
  );
});

function publishCtx({ fetchImpl, contents = [] } = {}) {
  return {
    env: { ...GAS_ENV },
    fetchImpl,
    authType: "server",
    user: null,
    db: {
      async selectOne(table, qs) {
        if (table === "contents") {
          const id = decodeURIComponent(String(qs).split("eq.")[1] || "");
          return contents.find((c) => c.content_id === id) || null;
        }
        return null;
      },
      async select() { return []; },
    },
  };
}

test("get_youtube_source Drive privat: diteruskan dari jembatan GAS", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    json: {
      success: true, mode: "large",
      downloadUrl: "https://www.googleapis.com/drive/v3/files/FILE1?alt=media",
      accessToken: "tok-drive", fileSize: 200 * 1024 * 1024,
      mimeType: "video/mp4", fileName: "besar.mp4",
    },
  }));
  const ctx = publishCtx({
    fetchImpl,
    contents: [{
      content_id: "c1",
      video_url: "https://drive.google.com/file/d/FILE1/view",
    }],
  });
  const res = await publishActions.get_youtube_source(ctx, { content_id: "c1" });
  assert.equal(res.success, true);
  assert.equal(res.mode, "large");
  assert.equal(res.fileSize, 200 * 1024 * 1024);
  assert.equal(res.downloadUrl.includes("FILE1"), true);
  assert.equal(res.accessToken, "tok-drive");
  assert.equal(calls[0].body.action, "get_youtube_source");
  assert.equal(calls[0].body.fileId, "FILE1");
});

test("get_youtube_source jembatan gagal: success false, bukan sukses kosong", async () => {
  const { fetchImpl } = mockFetch(() => ({
    json: { success: false, error: "File tidak ditemukan di Drive." },
  }));
  const ctx = publishCtx({
    fetchImpl,
    contents: [{
      content_id: "c1",
      video_url: "https://drive.google.com/file/d/HILANG/view",
    }],
  });
  const res = await publishActions.get_youtube_source(ctx, { content_id: "c1" });
  assert.equal(res.success, false);
  assert.match(res.error, /gagal_mengambil_video_dari_drive/);
  assert.match(res.error, /tidak ditemukan/);
});

test("decideClaim: jadwal masa depan dan next_retry_at tidak boleh di-claim", () => {
  const now = new Date("2026-12-13T12:48:00.000Z"); // 19:48 WIB
  // Kasus live: Ready terjadwal besok 17:00 WIB.
  const future = decideClaim(
    { content_status: "Ready", scheduled_date: "2026-12-14", scheduled_time: "17:00" },
    now
  );
  assert.equal(future.allowed, false);
  assert.equal(future.error, "belum_waktunya");

  const due = decideClaim(
    { content_status: "Ready", scheduled_date: "2026-12-13", scheduled_time: "19:00" },
    now
  );
  assert.equal(due.allowed, true);

  const noSchedule = decideClaim({ content_status: "Ready" }, now);
  assert.equal(noSchedule.allowed, true);

  const retryWait = decideClaim(
    {
      content_status: "Retry",
      scheduled_date: "2026-12-13", scheduled_time: "19:00",
      next_retry_at: "2026-12-13T13:30:00.000Z",
    },
    now
  );
  assert.equal(retryWait.allowed, false);
  assert.equal(retryWait.error, "belum_waktunya");

  const retryDue = decideClaim(
    {
      content_status: "Retry",
      next_retry_at: "2026-12-13T12:00:00.000Z",
    },
    now
  );
  assert.equal(retryDue.allowed, true);

  const freshClaim = decideClaim(
    { content_status: "Uploading", worker_last_seen: now.toISOString() },
    now
  );
  assert.equal(freshClaim.allowed, false);
  assert.equal(freshClaim.error, "already_claimed");
});

test("init_drive_upload proxy: payload diteruskan ke GAS, respons apa adanya", async () => {
  const { fetchImpl, calls } = mockFetch(() => ({
    json: { success: true, uploadUrl: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=x", fileId: "FILE9", fileName: "v.mp4", fileSize: 999 },
  }));
  const ctx = { env: { ...GAS_ENV }, fetchImpl, db: {} };
  const res = await dataActions.init_drive_upload(ctx, {
    fileName: "v.mp4", mimeType: "video/mp4", fileSize: 999,
    secret: "jangan-diteruskan",
  });
  assert.equal(res.success, true);
  assert.equal(res.fileId, "FILE9");
  assert.equal(calls[0].body.action, "init_drive_upload");
  assert.equal(calls[0].body.fileName, "v.mp4");
  assert.equal(calls[0].body.secret, "secret-uji"); // secret jembatan, bukan body pengguna
});

test("finalize_drive_upload: sukses GAS + upsert media_library Supabase", async () => {
  const { fetchImpl } = mockFetch(() => ({
    json: {
      success: true, file_id: "FILE9", file_name: "v.mp4",
      file_url: "https://drive.google.com/file/d/FILE9/view",
      file_size: 999, mime_type: "video/mp4",
    },
  }));
  const upserts = [];
  const ctx = {
    env: { ...GAS_ENV }, fetchImpl,
    db: {
      async upsert(table, rows, onConflict) {
        upserts.push({ table, rows, onConflict });
        return rows;
      },
    },
  };
  const res = await dataActions.finalize_drive_upload(ctx, {
    fileId: "FILE9", fileName: "v.mp4", mimeType: "video/mp4", brandName: "Babol",
  });
  assert.equal(res.success, true);
  assert.equal(res.media_library_recorded, true);
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].table, "media_library");
  assert.equal(upserts[0].onConflict, "media_id");
  assert.equal(upserts[0].rows[0].media_id, "FILE9");
  assert.equal(upserts[0].rows[0].brand_name, "Babol");
  assert.equal(upserts[0].rows[0].type, "video/mp4");
});

test("finalize_drive_upload: catat Supabase gagal dilaporkan, sukses Drive tidak disembunyikan", async () => {
  const { fetchImpl } = mockFetch(() => ({
    json: { success: true, file_id: "FILE9", file_name: "v.mp4", file_url: "https://drive.google.com/file/d/FILE9/view", mime_type: "video/mp4" },
  }));
  const ctx = {
    env: { ...GAS_ENV }, fetchImpl,
    db: {
      async upsert() { throw new Error("PostgREST 500"); },
    },
  };
  const res = await dataActions.finalize_drive_upload(ctx, {
    fileId: "FILE9", brandName: "Babol",
  });
  assert.equal(res.success, true);
  assert.equal(res.media_library_recorded, false);
  assert.match(res.warning, /media_library Supabase gagal/);
});

test("summarizeCaptionStyle: statistik jujur dari caption nyata", () => {
  const stats = summarizeCaptionStyle([
    { caption: "Hook pertama yang nendang\nIsi caption #parfum #wangi", hashtag: "#parfum" },
    { caption: "Hook kedua\nCaption lain #parfum", hashtag: "" },
    { caption: "Hook ketiga #promo", hashtag: "#promo" },
  ]);
  assert.equal(stats.sampleSize, 3);
  assert.ok(stats.avgChars > 0);
  assert.equal(stats.topHashtags[0].tag, "#parfum");
  assert.equal(stats.topHashtags[0].count, 3);
  assert.equal(stats.hookExamples[0], "Hook pertama yang nendang");
  assert.match(stats.summary, /3 caption/);
});

test("learn_brand_style tanpa Gemini: simpan ringkasan statistik ke brand_context", async () => {
  const updates = [];
  const db = {
    async select() {
      return [
        { caption: "Hook A\nIsi #parfum", hashtag: "#parfum", content_status: "Published" },
        { caption: "Hook B\nIsi lain #parfum", hashtag: "", content_status: "Published" },
        { caption: "Hook C #promo", hashtag: "#promo", content_status: "Ready" },
        { caption: "Hook D", hashtag: "", content_status: "Draft" },
      ];
    },
    async selectOne() {
      return { brand_id: "b1", brand_name: "Monacruz" };
    },
    async update(table, filter, patch) {
      updates.push({ table, filter, patch });
      return [patch];
    },
    async insert() { throw new Error("brand sudah ada"); },
  };
  const res = await aiActions.learn_brand_style(
    { env: {}, db, user: { email: "a@b.c" } },
    { brandName: "Monacruz" }
  );
  assert.equal(res.success, true);
  assert.equal(res.source, "statistik");
  assert.equal(res.sample_size, 4);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].table, "brand_context");
  assert.match(updates[0].patch.learned_patterns, /Ringkasan statistik/);
  assert.match(updates[0].patch.learned_patterns, /#parfum/);
});

test("wrapper TikTok/IG Drive privat: jembatan gagal = retryable jelas", async () => {
  const { fetchImpl } = mockFetch(() => ({
    json: { success: false, error: "GAS lagi cold start, coba lagi." },
  }));
  const ctx = { env: { ...GAS_ENV }, fetchImpl, db: {} };
  const post = {
    content_id: "c1", brand_name: "Babol", caption: "Judul",
    video_url: "https://drive.google.com/file/d/FILE1/view",
  };
  const tt = await publishTikTok(ctx, post, {
    conn: { conn_id: "t1", platform_user_id: "openid1" },
    accessToken: "tok-tiktok",
  });
  assert.equal(tt.ok, false);
  assert.equal(tt.reason, "gagal_mengambil_video_dari_drive");
  assert.equal(tt.retryable, true);

  const ig = await publishInstagram(ctx, post, {
    conn: { conn_id: "i1", platform_user_id: "ig123" },
    accessToken: "tok-ig",
  });
  assert.equal(ig.ok, false);
  assert.equal(ig.reason, "gagal_mengambil_video_dari_drive");
  assert.equal(ig.retryable, true);
});
