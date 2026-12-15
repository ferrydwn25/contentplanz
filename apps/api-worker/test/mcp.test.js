import { test } from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS, callMcpTool, mcpHttp } from "../src/actions/mcp.js";

function fakeCtx() {
  const inserted = [];
  return {
    inserted,
    db: {
      async select(table, qs) {
        if (table === "activity_log")
          return [{ timestamp: "2026-12-14T00:00:00Z", action: "x", module: "m", details: "ok" }];
        return [];
      },
      async insert(table, rows) {
        inserted.push({ table, rows });
        return rows;
      },
    },
  };
}

test("tools/list berisi 5 tools", () => {
  assert.deepEqual(
    MCP_TOOLS.map((t) => t.name),
    ["list_schedule", "create_schedule", "get_analytics_summary", "list_connections", "list_activity"]
  );
});

test("create_schedule validasi platform/tanggal/media", async () => {
  const ctx = fakeCtx();
  assert.equal((await callMcpTool(ctx, "create_schedule", { brand: "B", platform: "X", scheduled_date: "2026-12-15", scheduled_time: "19:00" })).success, false);
  assert.equal((await callMcpTool(ctx, "create_schedule", { brand: "B", platform: "Threads", scheduled_date: "15-12-2026", scheduled_time: "19:00" })).success, false);
  assert.equal((await callMcpTool(ctx, "create_schedule", { brand: "B", platform: "YouTube", scheduled_date: "2026-12-15", scheduled_time: "19:00" })).success, false);
  assert.equal(ctx.inserted.length, 0);
});

test("create_schedule dari link video publik jadi Ready", async () => {
  const ctx = fakeCtx();
  const r = await callMcpTool(ctx, "create_schedule", {
    brand: "Ferry", platform: "tiktok", title: "Tes", caption: "halo",
    media_url: "https://cdn.example.com/v.mp4",
    scheduled_date: "2026-12-15", scheduled_time: "19:00",
  });
  assert.equal(r.success, true);
  assert.equal(r.platform, "TikTok");
  assert.equal(ctx.inserted[0].rows[0].content_status, "Ready");
  assert.equal(ctx.inserted[0].rows[0].video_url, "https://cdn.example.com/v.mp4");
});

test("create_schedule TikTok/YouTube link tanpa ekstensi tetap video_url", async () => {
  for (const platform of ["TikTok", "YouTube"]) {
    const ctx = fakeCtx();
    const url = "https://cdn.example.com/download?id=abc123&token=xyz";
    const r = await callMcpTool(ctx, "create_schedule", {
      brand: "Ferry", platform, title: "Tes", media_url: url,
      scheduled_date: "2027-01-01", scheduled_time: "19:00",
    });
    assert.equal(r.success, true);
    assert.equal(ctx.inserted[0].rows[0].video_url, url);
    assert.equal(ctx.inserted[0].rows[0].thumbnail_url, null);
  }
});

test("create_schedule media_type eksplisit + tebakan ekstensi platform gambar", async () => {
  const ctx = fakeCtx();
  await callMcpTool(ctx, "create_schedule", {
    brand: "Ferry", platform: "Threads", title: "V",
    media_url: "https://cdn.example.com/file?id=1", media_type: "video",
    scheduled_date: "2027-01-01", scheduled_time: "19:00",
  });
  assert.equal(ctx.inserted[0].rows[0].video_url, "https://cdn.example.com/file?id=1");
  await callMcpTool(ctx, "create_schedule", {
    brand: "Ferry", platform: "Instagram", title: "I",
    media_url: "https://cdn.example.com/foto.jpg",
    scheduled_date: "2027-01-01", scheduled_time: "19:00",
  });
  assert.equal(ctx.inserted[1].rows[0].thumbnail_url, "https://cdn.example.com/foto.jpg");
  assert.equal(ctx.inserted[1].rows[0].video_url, null);
  const bad = await callMcpTool(ctx, "create_schedule", {
    brand: "Ferry", platform: "Threads", media_type: "audio",
    scheduled_date: "2027-01-01", scheduled_time: "19:00",
  });
  assert.equal(bad.success, false);
});

test("mcpHttp initialize + tools/list JSON-RPC", async () => {
  const ctx = fakeCtx();
  const req = (body) => new Request("https://x/mcp", { method: "POST", body: JSON.stringify(body) });
  const init = await (await mcpHttp(ctx, req({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }))).json();
  assert.equal(init.result.serverInfo.name, "contentplanz");
  const list = await (await mcpHttp(ctx, req({ jsonrpc: "2.0", id: 2, method: "tools/list" }))).json();
  assert.equal(list.result.tools.length, 5);
  const bad = await (await mcpHttp(ctx, req({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope" } }))).json();
  assert.ok(bad.error);
});
