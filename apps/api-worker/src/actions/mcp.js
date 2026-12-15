/**
 * MCP server ContentPlanz (adopsi tools NeuraGrowth/Repliz, 14 Des 2026):
 * jadwalin konten cukup chat ke AI (Claude/ChatGPT) lewat konektor MCP.
 *
 * Transport: Streamable HTTP sederhana, JSON-RPC 2.0 di POST /mcp.
 * Auth: Bearer WORKER_API_SECRET (server-ke-server), sama seperti worker
 * video besar. Tanpa auth -> 401, tidak ada data bocor.
 *
 * Tools:
 * - list_schedule        daftar konten terjadwal (filter brand/status/tanggal)
 * - create_schedule      buat jadwal dari link media publik + tanggal/jam WIB
 * - get_analytics_summary ringkasan analitik per brand
 * - list_connections     koneksi sosmed terhubung (metadata, TANPA token)
 * - list_activity        activity log terakhir (transparansi publish)
 */
import { fail, jsonResponse, newId } from "../lib/util.js";
import { actions as dataActions } from "./data.js";
import { actions as oauthActions } from "./oauth.js";

const PLATFORMS = ["YouTube", "TikTok", "Instagram", "Threads", "Facebook"];

export const MCP_TOOLS = [
  {
    name: "list_schedule",
    description:
      "Daftar konten terjadwal ContentPlanz. Filter opsional brand, status (Ready/Draft/Published/Failed), rentang tanggal scheduled_date (YYYY-MM-DD).",
    inputSchema: {
      type: "object",
      properties: {
        brand: { type: "string" },
        status: { type: "string" },
        from: { type: "string", description: "YYYY-MM-DD" },
        to: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "number", description: "maks 100, default 50" },
      },
    },
  },
  {
    name: "create_schedule",
    description:
      "Buat jadwal posting baru dari link media publik (https). Status Ready, diterbitkan dispatcher ContentPlanz pada scheduled_date + scheduled_time (WIB).",
    inputSchema: {
      type: "object",
      required: ["brand", "platform", "scheduled_date", "scheduled_time"],
      properties: {
        brand: { type: "string" },
        platform: { type: "string", enum: PLATFORMS },
        title: { type: "string" },
        caption: { type: "string" },
        media_url: {
          type: "string",
          description: "URL publik https video/gambar; harus bisa diunduh platform saat tayang",
        },
        media_type: {
          type: "string",
          enum: ["video", "image"],
          description:
            "Opsional. YouTube/TikTok selalu video; platform lain: video -> video_url, image -> thumbnail_url. Tanpa ini ditebak dari ekstensi URL.",
        },
        scheduled_date: { type: "string", description: "YYYY-MM-DD (WIB)" },
        scheduled_time: { type: "string", description: "HH:MM (WIB)" },
        youtube_privacy: { type: "string", enum: ["public", "private", "unlisted"] },
      },
    },
  },
  {
    name: "get_analytics_summary",
    description: "Ringkasan analitik (followers, views, likes, comments, engagement) per brand, atau semua brand.",
    inputSchema: {
      type: "object",
      properties: { brand: { type: "string" } },
    },
  },
  {
    name: "list_connections",
    description: "Daftar akun sosmed terhubung per brand/platform (metadata saja, tanpa token).",
    inputSchema: {
      type: "object",
      properties: { brand: { type: "string" } },
    },
  },
  {
    name: "list_activity",
    description: "Activity log terakhir ContentPlanz (aksi API/publish, ok/gagal) untuk transparansi.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "number", description: "maks 100, default 30" } },
    },
  },
];

function clampLimit(v, def = 50) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(Math.floor(n), 100);
}

function isHttpsUrl(s) {
  try {
    return new URL(String(s)).protocol === "https:";
  } catch {
    return false;
  }
}

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|m4v)(\?|#|$)/i;

export async function callMcpTool(ctx, name, args = {}) {
  switch (name) {
    case "list_schedule": {
      const parts = [
        "select=content_id,brand_name,platform,content_title,caption,scheduled_date,scheduled_time,content_status,video_url,thumbnail_url,platform_post_id,published_url,publish_error",
        "order=scheduled_date.asc,scheduled_time.asc",
        `limit=${clampLimit(args.limit)}`,
      ];
      if (args.brand) parts.push(`brand_name=eq.${encodeURIComponent(args.brand)}`);
      if (args.status) parts.push(`content_status=eq.${encodeURIComponent(args.status)}`);
      if (/^\d{4}-\d{2}-\d{2}$/.test(args.from || "")) parts.push(`scheduled_date=gte.${args.from}`);
      if (/^\d{4}-\d{2}-\d{2}$/.test(args.to || "")) parts.push(`scheduled_date=lte.${args.to}`);
      const rows = await ctx.db.select("contents", parts.join("&"));
      return { success: true, count: rows.length, schedule: rows };
    }
    case "create_schedule": {
      const brand = String(args.brand || "").trim();
      const platform = PLATFORMS.find(
        (p) => p.toLowerCase() === String(args.platform || "").trim().toLowerCase()
      );
      if (!brand) return fail("brand wajib diisi.");
      if (!platform) return fail("platform harus salah satu: " + PLATFORMS.join(", "));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.scheduled_date || ""))
        return fail("scheduled_date format YYYY-MM-DD.");
      if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(args.scheduled_time || ""))
        return fail("scheduled_time format HH:MM (WIB).");
      const mediaUrl = String(args.media_url || "").trim();
      if (mediaUrl && !isHttpsUrl(mediaUrl))
        return fail("media_url harus URL publik https.");
      if ((platform === "YouTube" || platform === "TikTok") && !mediaUrl)
        return fail(`media_url wajib untuk ${platform}.`);
      // YouTube/TikTok selalu video (link query tanpa ekstensi tetap video_url,
      // bukan thumbnail_url yang bikin row gagal video_kosong). Platform lain:
      // media_type eksplisit menang, sisanya tebak ekstensi.
      const mediaType = String(args.media_type || "").trim().toLowerCase();
      if (mediaType && mediaType !== "video" && mediaType !== "image")
        return fail("media_type harus video atau image.");
      const isVideo =
        platform === "YouTube" ||
        platform === "TikTok" ||
        mediaType === "video" ||
        (!mediaType && mediaUrl && VIDEO_EXT.test(mediaUrl));
      const row = {
        content_id: newId(),
        brand_name: brand,
        platform,
        content_title: String(args.title || args.caption || "Konten terjadwal").slice(0, 200),
        caption: String(args.caption || ""),
        scheduled_date: args.scheduled_date,
        scheduled_time: args.scheduled_time,
        content_status: "Ready",
        video_url: isVideo ? mediaUrl : null,
        thumbnail_url: mediaUrl && !isVideo ? mediaUrl : null,
        youtube_privacy:
          platform === "YouTube" ? args.youtube_privacy || "public" : null,
        notes: "Dibuat via MCP ContentPlanz",
      };
      const inserted = await ctx.db.insert("contents", [row]);
      const saved = Array.isArray(inserted) ? inserted[0] : row;
      return {
        success: true,
        content_id: saved.content_id,
        brand_name: brand,
        platform,
        scheduled_date: row.scheduled_date,
        scheduled_time: row.scheduled_time,
        status: "Ready",
        catatan:
          "Akan diterbitkan dispatcher per jam ContentPlanz pada waktunya (WIB), satu percobaan per slot.",
      };
    }
    case "get_analytics_summary":
      return dataActions.get_stats(ctx, { brand: args.brand || "ALL" });
    case "list_connections":
      return oauthActions.get_oauth_connections(ctx, { brand: args.brand || "" });
    case "list_activity": {
      const rows = await ctx.db.select(
        "activity_log",
        `select=timestamp,action,module,details&order=timestamp.desc&limit=${clampLimit(args.limit, 30)}`
      );
      return { success: true, count: rows.length, activity: rows };
    }
    default:
      return fail("Tool tidak dikenal: " + name);
  }
}

/** Handler HTTP POST /mcp. ctx harus authType server (dicek pemanggil). */
export async function mcpHttp(ctx, request) {
  let rpc;
  try {
    rpc = await request.json();
  } catch {
    return jsonResponse(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
      400
    );
  }
  const { id = null, method, params = {} } = rpc || {};
  const reply = (result) => jsonResponse({ jsonrpc: "2.0", id, result });
  const rpcError = (code, message) =>
    jsonResponse({ jsonrpc: "2.0", id, error: { code, message } });

  if (method === "initialize") {
    return reply({
      protocolVersion: params.protocolVersion || "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "contentplanz", version: "1.0.0" },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    return reply({});
  }
  if (method === "tools/list") {
    return reply({ tools: MCP_TOOLS });
  }
  if (method === "tools/call") {
    const name = params.name || "";
    if (!MCP_TOOLS.some((t) => t.name === name)) {
      return rpcError(-32602, "Tool tidak dikenal: " + name);
    }
    try {
      const result = await callMcpTool(ctx, name, params.arguments || {});
      return reply({
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: result && result.success === false,
      });
    } catch (err) {
      return reply({
        content: [
          { type: "text", text: JSON.stringify(fail(err && err.message ? err.message : err)) },
        ],
        isError: true,
      });
    }
  }
  return rpcError(-32601, "Method tidak dikenal: " + method);
}

/** Action dashboard: activity log transparan (pengguna login). */
export const actions = {
  async get_activity_log(ctx, body) {
    const rows = await ctx.db.select(
      "activity_log",
      `select=timestamp,action,module,details&order=timestamp.desc&limit=${clampLimit(body && body.limit, 30)}`
    );
    return { success: true, activity: rows };
  },
};
