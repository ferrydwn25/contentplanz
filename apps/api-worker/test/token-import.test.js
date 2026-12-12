import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTokenRow,
  groupRowsByColumns,
  importOAuthTokensFromGas,
  mapGasConnections,
} from "../src/actions/token-import.js";
import { ACTIONS, dispatch, SERVER_ONLY } from "../src/router.js";

const DUMMY_ACCESS = "dummy-access-token-value";
const DUMMY_REFRESH = "dummy-refresh-token-value";

const dbConnections = [
  { conn_id: "conn-yt-1", brand_name: "Babol", platform: "youtube", platform_user_id: "UC1", expires_at: null, status: "Connected" },
  { conn_id: "conn-yt-2", brand_name: "Babol", platform: "youtube", platform_user_id: "UC2", expires_at: null, status: "Connected" },
  { conn_id: "conn-th-1", brand_name: "Ferry", platform: "threads", platform_user_id: null, expires_at: null, status: "Connected" },
  { conn_id: "conn-tt-1", brand_name: "Retravia", platform: "tiktok", platform_user_id: "tt1", expires_at: null, status: "Connected" },
  { conn_id: "conn-tt-2", brand_name: "Retravia", platform: "tiktok", platform_user_id: "tt2", expires_at: null, status: "Connected" },
];

test("pemetaan: conn_id persis menang, lalu brand+platform+userId", () => {
  const { mapped, unmapped } = mapGasConnections(
    [
      { conn_id: "conn-yt-2", brand_name: "Babol", platform: "youtube", platform_user_id: "UC2", access_token: DUMMY_ACCESS },
      // conn_id tidak dikenal di DB: jatuh ke brand+platform+userId
      { conn_id: "conn-hilang", brand_name: " babol ", platform: "YouTube", platform_user_id: "UC1", access_token: DUMMY_ACCESS },
    ],
    dbConnections
  );
  assert.equal(unmapped.length, 0);
  assert.deepEqual(
    mapped.map((m) => m.conn.conn_id),
    ["conn-yt-2", "conn-yt-1"]
  );
});

test("legacy tanpa platform_user_id: kandidat tunggal dipetakan, ambigu dilaporkan", () => {
  const { mapped, unmapped } = mapGasConnections(
    [
      // Ferry/threads hanya satu kandidat -> dipetakan
      { brand_name: "Ferry", platform: "threads", platform_user_id: "", access_token: DUMMY_ACCESS },
      // Retravia/tiktok dua kandidat -> ambigu, tidak ditebak
      { brand_name: "Retravia", platform: "tiktok", platform_user_id: "", access_token: DUMMY_ACCESS },
      // Tidak ada kandidat sama sekali
      { brand_name: "Monacruz", platform: "instagram", platform_user_id: "ig1", access_token: DUMMY_ACCESS },
      // Tanpa token: dilewati, bukan unmapped
      { conn_id: "conn-tt-1", brand_name: "Retravia", platform: "tiktok", platform_user_id: "tt1", access_token: "", refresh_token: "" },
    ],
    dbConnections
  );
  assert.deepEqual(mapped.map((m) => m.conn.conn_id), ["conn-th-1"]);
  assert.deepEqual(
    unmapped.map((u) => u.reason),
    ["ambiguous_legacy_without_platform_user_id", "no_matching_connection"]
  );
});

test("buildTokenRow menghilangkan kolom token kosong; grouping memisah himpunan kolom", () => {
  const full = buildTokenRow(
    { access_token: DUMMY_ACCESS, refresh_token: DUMMY_REFRESH, expires_at: "2027-02-06T00:00:00Z" },
    dbConnections[0]
  );
  const noRefresh = buildTokenRow(
    { access_token: DUMMY_ACCESS, refresh_token: "", expires_at: "" },
    dbConnections[3]
  );
  assert.equal(full.refresh_token, DUMMY_REFRESH);
  assert.ok(!("refresh_token" in noRefresh));
  assert.equal(noRefresh.expires_at, null);
  assert.equal(groupRowsByColumns([full, noRefresh]).length, 2);
});

function fakeDb(existingTokens = []) {
  const calls = { upserts: [], updates: [], selects: [] };
  return {
    calls,
    async select(table, qs) {
      calls.selects.push({ table, qs });
      if (table === "oauth_connections") return dbConnections;
      if (table === "oauth_tokens") return existingTokens;
      return [];
    },
    async upsert(table, rows, onConflict) {
      calls.upserts.push({ table, rows, onConflict });
      return [];
    },
    async update(table, filter, patch) {
      calls.updates.push({ table, filter, patch });
      return [];
    },
  };
}

function gasFetch(payload, { ok = true, status = 200 } = {}) {
  return async (url) => {
    assert.match(url, /api=oauth_tokens&secret=dummy-gas-secret/);
    return {
      ok,
      status,
      async json() {
        return payload;
      },
    };
  };
}

const env = {
  GAS_EXEC_URL: "https://script.google.com/macros/s/DEPLOYMENT/exec",
  GAS_API_SECRET: "dummy-gas-secret",
};

test("impor penuh: hitungan benar dan respons tanpa nilai token", async () => {
  const db = fakeDb();
  const ctx = { env, db, user: null, authType: "server" };
  const result = await importOAuthTokensFromGas(ctx, {}, {
    fetchImpl: gasFetch({
      success: true,
      connections: [
        { conn_id: "conn-yt-1", brand_name: "Babol", platform: "youtube", platform_user_id: "UC1", access_token: DUMMY_ACCESS, refresh_token: DUMMY_REFRESH, expires_at: "2027-02-06T00:00:00Z" },
        { brand_name: "Ferry", platform: "threads", platform_user_id: "th-user-9", access_token: DUMMY_ACCESS, refresh_token: "", expires_at: "" },
        { brand_name: "Retravia", platform: "tiktok", platform_user_id: "", access_token: DUMMY_ACCESS },
      ],
    }),
    now: () => new Date("2026-12-12T13:00:00Z"),
  });
  assert.equal(result.success, true);
  assert.equal(result.received, 3);
  assert.equal(result.mapped, 2);
  assert.equal(result.imported, 2);
  assert.equal(result.unmapped_count, 1);
  assert.equal(result.unmapped[0].reason, "ambiguous_legacy_without_platform_user_id");
  // platform_user_id legacy dilengkapi di oauth_connections
  assert.equal(result.connections_updated, 2);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(DUMMY_ACCESS));
  assert.ok(!serialized.includes(DUMMY_REFRESH));
  assert.ok(!serialized.includes("dummy-gas-secret"));
  // Upsert hanya ke oauth_tokens per connection_id, token ada di payload DB
  assert.ok(db.calls.upserts.every((u) => u.table === "oauth_tokens" && u.onConflict === "connection_id"));
  const allRows = db.calls.upserts.flatMap((u) => u.rows);
  assert.equal(allRows.length, 2);
  assert.equal(allRows[0].access_token, DUMMY_ACCESS);
  // Query existing tidak pernah memilih kolom token
  const tokenSelect = db.calls.selects.find((s) => s.table === "oauth_tokens");
  assert.ok(!/access_token|refresh_token/.test(tokenSelect.qs));
});

test("baris existing lebih baru dari awal impor tidak ditimpa", async () => {
  const db = fakeDb([
    { connection_id: "conn-yt-1", updated_at: "2026-12-12T13:05:00Z" },
  ]);
  const ctx = { env, db, user: null, authType: "server" };
  const result = await importOAuthTokensFromGas(ctx, {}, {
    fetchImpl: gasFetch({
      success: true,
      connections: [
        { conn_id: "conn-yt-1", brand_name: "Babol", platform: "youtube", platform_user_id: "UC1", access_token: DUMMY_ACCESS },
      ],
    }),
    now: () => new Date("2026-12-12T13:00:00Z"),
  });
  assert.equal(result.imported, 0);
  assert.equal(result.skipped_newer_existing, 1);
  assert.equal(db.calls.upserts.length, 0);
});

test("kegagalan GAS: error generik tanpa isi respons dan tanpa secret", async () => {
  const ctx = { env, db: fakeDb(), user: null, authType: "server" };
  await assert.rejects(
    importOAuthTokensFromGas(ctx, {}, {
      fetchImpl: gasFetch({ success: false, error: DUMMY_ACCESS }, { ok: false, status: 500 }),
    }),
    (err) => {
      assert.equal(err.message, "gas_oauth_tokens_http_500");
      assert.ok(!err.message.includes(DUMMY_ACCESS));
      assert.ok(!err.message.includes("dummy-gas-secret"));
      return true;
    }
  );
  await assert.rejects(
    importOAuthTokensFromGas({ ...ctx, env: { GAS_EXEC_URL: env.GAS_EXEC_URL } }, {}, {
      fetchImpl: gasFetch({ success: true, connections: [] }),
    }),
    /GAS_API_SECRET belum diisi/
  );
});

test("action terdaftar dan server-only ditegakkan router", async () => {
  assert.ok(ACTIONS.import_oauth_tokens_from_gas);
  assert.ok(SERVER_ONLY.has("import_oauth_tokens_from_gas"));
  const asUser = await dispatch(
    { env, db: fakeDb(), user: { id: "u1" }, authType: "user" },
    "import_oauth_tokens_from_gas",
    {}
  );
  assert.equal(asUser.status, 403);
  const asAnon = await dispatch(
    { env, db: fakeDb(), user: null, authType: "none" },
    "import_oauth_tokens_from_gas",
    {}
  );
  assert.equal(asAnon.status, 403);
});
