/**
 * Router action ContentPlanz — meniru kontrak GAS doPost/doGet:
 * POST /api {action, ...params} dan GET /api?api=<action>&...
 * Nama action dan bentuk respons {success, ...} sama seperti GAS v17
 * supaya perubahan frontend saat cutover minimal.
 *
 * Auth (pengganti secret GAS + sesi SESSIONS):
 * - Server-ke-server: header x-api-secret == env.WORKER_API_SECRET
 *   (atau body.secret, kompatibel worker video besar lama).
 * - Pengguna: Authorization Bearer <JWT Supabase Auth>.
 * Action SERVER_ONLY hanya menerima jalur server. login/logout/
 * validate_session sengaja tidak diport: Supabase Auth yang pegang.
 */
import { fail, newId, timingSafeEqual } from "./lib/util.js";
import { makeDb, verifyUser } from "./lib/supabase.js";
import { actions as dataActions } from "./actions/data.js";
import { actions as inboxActions } from "./actions/inbox.js";
import { actions as projectActions } from "./actions/projects.js";
import { actions as publishActions } from "./actions/publish.js";
import { actions as oauthActions } from "./actions/oauth.js";
import { actions as aiActions } from "./actions/ai.js";
import { actions as bestTimeActions } from "./actions/besttime.js";
import { actions as tokenImportActions } from "./actions/token-import.js";
import { actions as mcpActions } from "./actions/mcp.js";
import { actions as automationActions } from "./actions/automation.js";

export const ACTIONS = {
  ...dataActions,
  ...inboxActions,
  ...projectActions,
  ...publishActions,
  ...oauthActions,
  ...aiActions,
  ...bestTimeActions,
  ...tokenImportActions,
  ...mcpActions,
  ...automationActions,
};

/** Hanya server-ke-server (worker video besar, dispatcher, internal). */
export const SERVER_ONLY = new Set([
  "mark_publish_result",
  "get_youtube_source",
  "get_large_upload_queue",
  "claim_large_upload",
  "mark_large_upload",
  "mark_upload_progress",
  "get_youtube_access_token",
  "oauth_tokens",
  "due_posts",
  "mark_published_by_cron",
  "save_oauth_connection",
  "save_content_metrics",
  "import_oauth_tokens_from_gas",
]);

/** Sengaja tidak diport; alasannya jelas, bukan hilang diam-diam. */
export const NOT_PORTED = {
  login: "Login sekarang lewat Supabase Auth, bukan action GAS login.",
  logout: "Logout sekarang lewat Supabase Auth, bukan action GAS logout.",
  validate_session:
    "Sesi sekarang JWT Supabase Auth; validasi lewat /auth/v1/user.",
};

export async function buildContext(env, request, body = {}) {
  const db = makeDb(env);
  const authHeader = request.headers.get("authorization") || "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const secret =
    request.headers.get("x-api-secret") || bearer || body.secret || "";
  if (env.WORKER_API_SECRET && timingSafeEqual(secret, env.WORKER_API_SECRET)) {
    return { env, db, user: null, authType: "server", request };
  }
  const jwt = bearer || body.session_token || "";
  const user = jwt ? await verifyUser(env, jwt) : null;
  return { env, db, user, authType: user ? "user" : "none", request };
}

/**
 * Jalankan satu action. Mengembalikan {status, body} siap JSON.
 * registry bisa disuntik untuk tes unit.
 */
export async function dispatch(ctx, action, body = {}, registry = ACTIONS) {
  if (!action) return { status: 400, body: fail("Action kosong.") };
  if (NOT_PORTED[action]) {
    return { status: 410, body: fail(NOT_PORTED[action]) };
  }
  const handler = registry[action];
  if (!handler) {
    return { status: 404, body: fail("Action tidak dikenal: " + action) };
  }
  if (SERVER_ONLY.has(action) && ctx.authType !== "server") {
    return {
      status: 403,
      body: fail("Action ini hanya untuk server-ke-server: " + action),
    };
  }
  if (ctx.authType === "none") {
    return { status: 401, body: fail("Unauthorized: login diperlukan.") };
  }
  try {
    const result = await handler(ctx, body);
    return { status: 200, body: result ?? { success: true } };
  } catch (err) {
    return { status: 500, body: fail(err && err.message ? err.message : err) };
  }
}

/** Log aktivitas seperti doPost GAS (fire-and-forget, tidak menggagalkan). */
export function logActivity(ctx, action, result) {
  const row = {
    activity_id: newId(),
    action: String(action || "unknown"),
    module: "api-worker",
    details:
      result && result.success
        ? "ok"
        : "gagal: " + String((result && result.error) || ""),
  };
  const p = ctx.db
    .insert("activity_log", [row], { returning: false })
    .catch(() => {});
  if (ctx.executionCtx && ctx.executionCtx.waitUntil) {
    ctx.executionCtx.waitUntil(p);
  }
  return p;
}
