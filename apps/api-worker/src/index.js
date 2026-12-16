/**
 * Entry Cloudflare Worker API ContentPlanz (Fase 2 migrasi).
 *
 * Rute meniru permukaan lama supaya frontend berubah minimal:
 * - POST /api dan /api/gas-proxy   {action, ...}  (router GAS)
 * - GET  /api?api=<action>&...                    (router GAS GET)
 * - POST /api/publish                             (Terbitkan Sekarang)
 * - POST /api/youtube-direct-session|complete     (upload besar langsung)
 * - GET  /api/oauth?action=connect|callback       (hubungkan akun)
 * - GET|POST /api/social-sync?mode=...            (sinkron metrik/inbox)
 * - GET|POST /api/apify                           (riset Apify)
 * - POST /api/cron-publish                        (dispatcher manual, server)
 * - scheduled() cron per jam                      (dispatcher terjadwal)
 *
 * JANGAN deploy sebelum cutover disetujui Ferry.
 */
import { fail, jsonResponse } from "./lib/util.js";
import { buildContext, dispatch, logActivity } from "./router.js";
import {
  publishNow,
  youtubeDirectComplete,
  youtubeDirectSession,
} from "./actions/publish.js";
import { oauthHttp } from "./actions/oauth.js";
import { apifyHttp, socialSyncHttp } from "./actions/social.js";
import { runDispatcher } from "./publish/dispatcher.js";
import { mcpHttp } from "./actions/mcp.js";
import { runCommentAutomations } from "./actions/automation.js";

async function readJson(request) {
  try {
    return (await request.json()) || {};
  } catch {
    return {};
  }
}

async function handleAction(env, request, executionCtx) {
  const url = new URL(request.url);
  let body = {};
  let action = "";
  if (request.method === "GET") {
    body = Object.fromEntries(url.searchParams.entries());
    action = body.api || body.action || "";
  } else {
    body = await readJson(request);
    action = String(body.action || url.searchParams.get("api") || "");
  }
  const ctx = await buildContext(env, request, body);
  ctx.executionCtx = executionCtx;
  const { status, body: result } = await dispatch(ctx, action, body);
  if (ctx.authType !== "none") logActivity(ctx, action, result);
  return jsonResponse(result, status);
}

async function handleUserEndpoint(env, request, executionCtx, handler) {
  const body =
    request.method === "GET" ? {} : await readJson(request.clone());
  const ctx = await buildContext(env, request, body);
  ctx.executionCtx = executionCtx;
  if (ctx.authType === "none") {
    return jsonResponse(fail("Unauthorized: login diperlukan."), 401);
  }
  try {
    return await handler(ctx, request, body);
  } catch (err) {
    return jsonResponse(fail(err && err.message ? err.message : err), 500);
  }
}

export default {
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/health") {
      return jsonResponse({ success: true, service: "contentplanz-api" });
    }
    if (path === "/api" || path === "/api/gas-proxy") {
      return handleAction(env, request, executionCtx);
    }
    if (path === "/api/publish") {
      return handleUserEndpoint(env, request, executionCtx, publishNow);
    }
    if (path === "/api/youtube-direct-session") {
      return handleUserEndpoint(
        env,
        request,
        executionCtx,
        youtubeDirectSession
      );
    }
    if (path === "/api/youtube-direct-complete") {
      return handleUserEndpoint(
        env,
        request,
        executionCtx,
        youtubeDirectComplete
      );
    }
    if (path === "/api/oauth") {
      // Alur redirect browser: tanpa JWT, keamanan lewat state di handler.
      const ctx = await buildContext(env, request, {});
      ctx.executionCtx = executionCtx;
      try {
        return await oauthHttp(ctx, request);
      } catch (err) {
        return jsonResponse(fail(err && err.message ? err.message : err), 500);
      }
    }
    if (path === "/api/social-sync") {
      return handleUserEndpoint(env, request, executionCtx, socialSyncHttp);
    }
    if (path === "/api/apify") {
      return handleUserEndpoint(env, request, executionCtx, apifyHttp);
    }
    if (path === "/mcp") {
      // MCP server (chat-to-schedule): hanya Bearer WORKER_API_SECRET.
      const ctx = await buildContext(env, request, {});
      ctx.executionCtx = executionCtx;
      if (ctx.authType !== "server") {
        return jsonResponse(fail("Unauthorized: MCP butuh Bearer secret."), 401);
      }
      try {
        return await mcpHttp(ctx, request);
      } catch (err) {
        return jsonResponse(fail(err && err.message ? err.message : err), 500);
      }
    }
    if (path === "/api/cron-publish") {
      const body = await readJson(request.clone());
      const ctx = await buildContext(env, request, body);
      ctx.executionCtx = executionCtx;
      if (ctx.authType !== "server") {
        return jsonResponse(
          fail("Dispatcher manual hanya untuk server-ke-server."),
          403
        );
      }
      try {
        const result = await runDispatcher(ctx, body);
        return jsonResponse(result);
      } catch (err) {
        return jsonResponse(fail(err && err.message ? err.message : err), 500);
      }
    }
    // Root publik: homepage resmi untuk pengunjung belum login (syarat
    // review TikTok/Meta: Website URL harus homepage, bukan login).
    // Pengguna yang sudah login (cookie penanda cpz_auth dari auth.js)
    // dan callback OAuth (?oauth_success/?oauth_error) tetap masuk
    // dashboard seperti biasa.
    if (path === "/" && env.ASSETS && typeof env.ASSETS.fetch === "function") {
      const cookie = request.headers.get("cookie") || "";
      const loggedIn = /(?:^|;\s*)cpz_auth=1(?:;|$)/.test(cookie);
      const oauthReturn =
        url.searchParams.has("oauth_success") ||
        url.searchParams.has("oauth_error");
      const target = new URL(request.url);
      target.pathname = loggedIn || oauthReturn ? "/index.html" : "/home.html";
      target.search = oauthReturn ? url.search : "";
      return env.ASSETS.fetch(new Request(target, request));
    }
    // Selain rute API: sajikan frontend statis (apps/web) dari binding
    // ASSETS bila ada, supaya satu Worker melayani dashboard + API.
    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }
    return jsonResponse(fail("Rute tidak dikenal: " + path), 404);
  },

  async scheduled(event, env, executionCtx) {
    const request = new Request("https://contentplanz-api.internal/cron");
    const ctx = await buildContext(env, request, {});
    ctx.authType = "server"; // cron Worker sendiri, bukan request luar
    ctx.executionCtx = executionCtx;
    // Satu cron per jam yang sama: dispatcher publish dulu, lalu
    // engine otomasi keyword komentar (no-op bila tidak ada aturan
    // aktif). Tidak ada cron kedua supaya tidak dobel publish.
    executionCtx.waitUntil(
      runDispatcher(ctx, { source: "cron", cron: event.cron })
        .catch((err) =>
          console.error("dispatcher cron gagal:", err && err.message)
        )
        .then(() => runCommentAutomations(ctx, { source: "cron" }))
        .catch((err) =>
          console.error("otomasi komentar cron gagal:", err && err.message)
        )
    );
  },
};
