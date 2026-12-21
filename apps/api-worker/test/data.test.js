/**
 * Tes action data/inbox/projects dengan db palsu (tanpa jaringan).
 * Jalankan: cd apps/api-worker && node --test test/data.test.js
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { actions as dataActions } from "../src/actions/data.js";
import { actions as inboxActions } from "../src/actions/inbox.js";
import { actions as projectActions } from "../src/actions/projects.js";

/** db palsu: tabel in-memory + catatan panggilan. */
function makeFakeDb(seed = {}) {
  const tables = new Map(
    Object.entries(seed).map(([name, rows]) => [
      name,
      rows.map((r) => ({ ...r })),
    ])
  );
  const calls = [];
  const rowsOf = (table) => {
    if (!tables.has(table)) tables.set(table, []);
    return tables.get(table);
  };
  const parseFilters = (qs) => {
    const filters = [];
    for (const part of String(qs || "").split("&").filter(Boolean)) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const key = part.slice(0, idx);
      const raw = part.slice(idx + 1);
      if (key === "select" || key === "order") continue;
      const m = raw.match(/^(eq|neq)\.(.*)$/);
      if (!m) continue;
      let value = m[2];
      try {
        value = decodeURIComponent(value);
      } catch {
        /* biarkan apa adanya */
      }
      filters.push({ key, op: m[1], value });
    }
    return filters;
  };
  const matches = (row, filters) =>
    filters.every(({ key, op, value }) => {
      const actual = row[key] === null || row[key] === undefined
        ? ""
        : String(row[key]);
      return op === "eq" ? actual === value : actual !== value;
    });

  const db = {
    async select(table, qs = "") {
      calls.push({ method: "select", table, qs });
      const filters = parseFilters(qs);
      return rowsOf(table)
        .filter((r) => matches(r, filters))
        .map((r) => ({ ...r }));
    },
    async selectOne(table, qs = "") {
      const rows = await db.select(table, qs);
      return rows.length ? rows[0] : null;
    },
    async insert(table, rows) {
      calls.push({ method: "insert", table, rows });
      const inserted = rows.map((r) => ({ ...r }));
      rowsOf(table).push(...inserted);
      return inserted.map((r) => ({ ...r }));
    },
    async upsert(table, rows, onConflict) {
      calls.push({ method: "upsert", table, rows, onConflict });
      return db.insert(table, rows);
    },
    async update(table, filterQs, patch) {
      calls.push({ method: "update", table, filterQs, patch });
      const filters = parseFilters(filterQs);
      const updated = [];
      for (const row of rowsOf(table)) {
        if (matches(row, filters)) {
          Object.assign(row, patch);
          updated.push({ ...row });
        }
      }
      return updated;
    },
    async delete(table, filterQs) {
      calls.push({ method: "delete", table, filterQs });
      const filters = parseFilters(filterQs);
      const kept = [];
      const deleted = [];
      for (const row of rowsOf(table)) {
        (matches(row, filters) ? deleted : kept).push(row);
      }
      tables.set(table, kept);
      return deleted.map((r) => ({ ...r }));
    },
    async rpc(fn, args) {
      calls.push({ method: "rpc", fn, args });
      return null;
    },
  };
  return { db, calls, tables };
}

function ctxWith(seed = {}, extra = {}) {
  const fake = makeFakeDb(seed);
  return {
    ctx: {
      env: {},
      db: fake.db,
      user: { id: "user-1", email: "ferry@example.com" },
      authType: "user",
      request: null,
      ...extra,
    },
    ...fake,
  };
}

test("CRUD generik menolak oauth_tokens dan tab tak dikenal", async () => {
  const { ctx, calls } = ctxWith();
  for (const action of ["get_data", "create", "update", "delete"]) {
    const res = await dataActions[action](ctx, {
      sheet: "OAUTH_TOKENS",
      id: "x",
      payload: {},
    });
    assert.equal(res.success, false, action);
    assert.match(res.error, /oauth_tokens/);
  }
  const unknown = await dataActions.get_data(ctx, { sheet: "TAB_ANEH" });
  assert.equal(unknown.success, false);
  assert.match(unknown.error, /Tab tidak diizinkan: TAB_ANEH/);
  /* Tidak ada panggilan db sama sekali untuk penolakan di atas. */
  assert.equal(calls.length, 0);
});

test("CRUD generik: OAUTH_CONNECTIONS dan ACTIVITY_LOG tidak bisa ditulis", async () => {
  const { ctx } = ctxWith({
    oauth_connections: [{ conn_id: "c1", brand_name: "Babol", platform: "YouTube" }],
  });
  const read = await dataActions.get_data(ctx, { sheet: "OAUTH_CONNECTIONS" });
  assert.equal(read.success, true);
  assert.equal(read.data.length, 1);
  for (const sheet of ["OAUTH_CONNECTIONS", "ACTIVITY_LOG", "PROFILES"]) {
    const res = await dataActions.create(ctx, { sheet, payload: {} });
    assert.equal(res.success, false, sheet);
  }
});

test("save_composer_post menormalisasi 9:00 -> 09:00 dan menolak brand kosong", async () => {
  const { ctx, tables } = ctxWith({ contents: [] });
  const ok = await dataActions.save_composer_post(ctx, {
    payload: {
      content_id: "",
      brand_name: "Babol",
      platform: "YouTube",
      content_title: "Uji",
      content_status: "Ready",
      scheduled_date: "2026-12-13",
      scheduled_time: "9:00",
    },
    autoQueue: false,
  });
  assert.equal(ok.success, true);
  assert.equal(ok.scheduled_time, "09:00");
  assert.equal(ok.data.scheduled_time, "09:00");
  assert.ok(ok.data.content_id);
  assert.equal(tables.get("contents")[0].scheduled_time, "09:00");

  const noBrand = await dataActions.save_composer_post(ctx, {
    payload: { brand_name: "", content_title: "Tanpa brand" },
    autoQueue: false,
  });
  assert.equal(noBrand.success, false);
  assert.match(noBrand.error, /brand_name wajib/);
});

test("save_feed_order/get_feed_order bentuk respons dan saring id tidak valid", async () => {
  const { ctx } = ctxWith({
    contents: [
      { content_id: "a", brand_name: "Monacruz", platform: "Instagram", content_status: "Ready" },
      { content_id: "b", brand_name: "Monacruz", platform: "Instagram", content_status: "Draft" },
      { content_id: "c", brand_name: "Monacruz", platform: "Instagram", content_status: "Published" },
    ],
    feed_layout: [],
  });
  const empty = await dataActions.get_feed_order(ctx, {
    brandName: "Monacruz",
    platform: "Instagram",
  });
  assert.deepEqual(empty, { success: true, ordered_ids: [] });

  const saved = await dataActions.save_feed_order(ctx, {
    brandName: "Monacruz",
    platform: "Instagram",
    orderedIds: ["b", "a", "c", "tidak-ada", "b"],
  });
  assert.equal(saved.success, true);
  assert.deepEqual(saved.ordered_ids, ["b", "a"]);

  const loaded = await dataActions.get_feed_order(ctx, {
    brandName: "Monacruz",
    platform: "Instagram",
  });
  assert.deepEqual(loaded, { success: true, ordered_ids: ["b", "a"] });
});

test("init_drive_upload/finalize_drive_upload tanpa jembatan GAS gagal jelas", async () => {
  const { ctx, calls } = ctxWith();
  for (const action of ["init_drive_upload", "finalize_drive_upload"]) {
    const res = await dataActions[action](ctx, {
      fileName: "video.mp4",
      mimeType: "video/mp4",
      fileSize: 12345,
    });
    assert.equal(res.success, false, action);
    assert.match(res.error, /Jembatan GAS belum aktif/);
  }
  assert.equal(calls.length, 0);
});

test("autoQueue=true menjadwalkan slot berikutnya, false tidak (keputusan Fase 6: tidak dibalik)", async () => {
  const slot = {
    slot_id: "s1", brand_name: "Babol", time_slot: "19:00",
    mon: true, tue: true, wed: true, thu: true, fri: true,
    sat: true, sun: true, is_active: true,
  };
  const queued = ctxWith({ contents: [], schedule_slots: [slot] });
  const resQueued = await dataActions.save_composer_post(queued.ctx, {
    payload: {
      brand_name: "Babol", platform: "YouTube",
      content_title: "Antre", content_status: "Ready",
    },
    autoQueue: true,
  });
  assert.equal(resQueued.success, true);
  assert.equal(resQueued.autoQueued, true);
  assert.match(resQueued.scheduled_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(resQueued.scheduled_time, "19:00");

  const manual = ctxWith({ contents: [], schedule_slots: [slot] });
  const resManual = await dataActions.save_composer_post(manual.ctx, {
    payload: {
      brand_name: "Babol", platform: "YouTube",
      content_title: "Manual", content_status: "Draft",
    },
    autoQueue: false,
  });
  assert.equal(resManual.success, true);
  assert.equal(resManual.autoQueued, false);
  assert.equal(resManual.scheduled_date, null);
  assert.equal(resManual.scheduled_time, null);
});

test("upload_asset tanpa bucket gagal jujur, tidak mencatat baris", async () => {
  const { ctx, tables } = ctxWith({ media_library: [] });
  const res = await dataActions.upload_asset(ctx, {
    fileName: "foto.png",
    mimeType: "image/png",
    base64Data: Buffer.from("png-palsu").toString("base64"),
    brandName: "Monacruz",
  });
  assert.equal(res.success, false);
  assert.match(res.error, /SUPABASE_STORAGE_BUCKET/);
  assert.equal(tables.get("media_library").length, 0);
});

test("upload_asset bucket private menghasilkan signed URL dan delete_asset menghapus objek", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || "GET" });
    if (String(url).includes("/object/sign/")) {
      return new Response(JSON.stringify({
        signedURL: "/object/sign/contentplanz-assets/General/test-foto.png?token=uji",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 200 });
  };
  try {
    const { ctx, tables } = ctxWith({ media_library: [] }, {
      env: {
        SUPABASE_URL: "https://contoh.supabase.co",
        SUPABASE_SECRET_KEY: "secret-uji",
        SUPABASE_STORAGE_BUCKET: "contentplanz-assets",
      },
    });
    const res = await dataActions.upload_asset(ctx, {
      fileName: "foto.png",
      mimeType: "image/png",
      base64Data: Buffer.from("png-palsu").toString("base64"),
      brandName: "General",
    });
    assert.equal(res.success, true);
    assert.match(res.file_url, /\/object\/sign\/contentplanz-assets\//);
    assert.equal(tables.get("media_library").length, 1);
    const deleted = await dataActions.delete_asset(ctx, { mediaId: res.media_id });
    assert.equal(deleted.success, true);
    assert.equal(tables.get("media_library").length, 0);
    assert.ok(calls.some((call) => call.method === "DELETE"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("bootstrap dual keys tanpa token", async () => {
  const { ctx } = ctxWith({
    brand_context: [{ brand_id: "b1", brand_name: "Babol" }],
    schedule_slots: [],
    contents: [],
    media_library: [{ media_id: "m1" }, { media_id: "m2" }],
    oauth_connections: [{ conn_id: "c1", brand_name: "Babol", platform: "YouTube" }],
    unified_inbox: [],
    notifications: [],
    settings: [],
    accounts: [],
    campaigns: [],
    content_metrics: [],
    account_metrics: [],
    feed_layout: [],
  });
  const res = await dataActions.bootstrap(ctx, {});
  assert.equal(res.success, true);
  for (const key of [
    "brands", "slots", "contents", "assets", "connections", "inbox",
    "notifications", "settings", "accounts", "campaigns", "media",
    "metrics", "accountMetrics", "scheduleSlots", "brandContext",
    "oauthConnections", "unifiedInbox", "feedOrders",
  ]) {
    assert.ok(key in res, `kunci ${key} hilang`);
  }
  assert.deepEqual(res.assets.map((a) => a.media_id), ["m2", "m1"]);
  assert.equal(JSON.stringify(res).includes("access_token"), false);
});

test("get_profile: pengguna dari ctx.user, server dari username", async () => {
  const seed = {
    profiles: [
      { id: "user-1", username: "ferry", role: "admin", is_active: true },
    ],
  };
  const { ctx } = ctxWith(seed);
  const mine = await dataActions.get_profile(ctx, {});
  assert.equal(mine.success, true);
  assert.equal(mine.profile.username, "ferry");

  const server = ctxWith(seed, { authType: "server", user: null });
  const byName = await dataActions.get_profile(server.ctx, {
    username: "ferry",
  });
  assert.equal(byName.success, true);
  assert.equal(byName.profile.id, "user-1");
});

test("inbox: mark_read tidak mengubah status, save_reply mencatat replied_at", async () => {
  const { ctx, tables } = ctxWith({
    unified_inbox: [
      {
        msg_id: "m1", brand_name: "Babol", platform: "YouTube",
        status: "Unreplied", is_read: false, reply_text: null,
      },
    ],
  });
  const read = await inboxActions.inbox_mark_read(ctx, { msgId: "m1" });
  assert.equal(read.success, true);
  assert.equal(tables.get("unified_inbox")[0].is_read, true);
  assert.equal(tables.get("unified_inbox")[0].status, "Unreplied");

  const reply = await inboxActions.inbox_save_reply(ctx, {
    msgId: "m1",
    replyText: "Makasih!",
    platformReplyId: "r1",
  });
  assert.equal(reply.success, true);
  const row = tables.get("unified_inbox")[0];
  assert.equal(row.status, "Replied");
  assert.equal(row.reply_text, "Makasih!");
  assert.ok(row.replied_at);
  assert.equal(row.platform_reply_id, "r1");
});

test("projects: create -> submit -> approve masuk Scheduled", async () => {
  const { ctx } = ctxWith({ project_tasks: [], project_comments: [] });
  const created = await projectActions.create_task(ctx, {
    payload: { title: "Brief Desember", brand_name: "Monacruz" },
  });
  assert.equal(created.success, true);
  assert.equal(created.task.status, "Draft");
  const taskId = created.task.task_id;

  const early = await projectActions.approve_task(ctx, { taskId });
  assert.equal(early.success, false);

  const submitted = await projectActions.submit_for_approval(ctx, { taskId });
  assert.equal(submitted.success, true);
  assert.equal(submitted.task.approval_status, "pending");

  const approved = await projectActions.approve_task(ctx, {
    taskId,
    comment: "Gas",
    reviewer: "ferry",
  });
  assert.equal(approved.success, true);
  assert.equal(approved.task.status, "Scheduled");
  assert.equal(approved.task.approval_status, "approved");
});
