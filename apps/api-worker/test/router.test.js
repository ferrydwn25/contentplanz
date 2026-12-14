import { test } from "node:test";
import assert from "node:assert/strict";
import { ACTIONS, dispatch, NOT_PORTED, SERVER_ONLY } from "../src/router.js";
import { normalizeTime, publishBackoffMinutes } from "../src/lib/util.js";

const userCtx = { env: {}, db: {}, user: { id: "u1" }, authType: "user" };
const serverCtx = { env: {}, db: {}, user: null, authType: "server" };
const anonCtx = { env: {}, db: {}, user: null, authType: "none" };

test("router menolak action tak dikenal", async () => {
  const r = await dispatch(userCtx, "action_ngawur", {});
  assert.equal(r.status, 404);
  assert.equal(r.body.success, false);
  assert.match(r.body.error, /tidak dikenal/);
});

test("login/logout/validate_session sengaja tidak diport, alasannya jelas", async () => {
  for (const action of ["login", "logout", "validate_session"]) {
    const r = await dispatch(anonCtx, action, {});
    assert.equal(r.status, 410);
    assert.match(r.body.error, /Supabase Auth/);
    assert.ok(NOT_PORTED[action]);
  }
});

test("action server-only menolak pengguna biasa dan anonim", async () => {
  for (const action of SERVER_ONLY) {
    const asUser = await dispatch(userCtx, action, {}, ACTIONS);
    assert.equal(asUser.status, 403, action);
    const asAnon = await dispatch(anonCtx, action, {}, ACTIONS);
    assert.equal(asAnon.status, 403, action);
  }
});

test("action pengguna menolak anonim", async () => {
  const r = await dispatch(anonCtx, "get_stats", {});
  assert.equal(r.status, 401);
  assert.equal(r.body.success, false);
});

test("dispatch meneruskan ke handler dan membungkus hasil", async () => {
  const registry = {
    halo: async (ctx, body) => ({ success: true, echo: body.x, auth: ctx.authType }),
  };
  const r = await dispatch(serverCtx, "halo", { x: 42 }, registry);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { success: true, echo: 42, auth: "server" });
});

test("handler yang throw jadi {success:false,error} 500", async () => {
  const registry = {
    rusak: async () => {
      throw new Error("boom");
    },
  };
  const r = await dispatch(userCtx, "rusak", {}, registry);
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { success: false, error: "boom" });
});

test("cakupan: 81 action terdaftar (67 POST + 14 GET - 3 auth lama + get_profile + import_oauth_tokens_from_gas + get_activity_log)", () => {
  assert.equal(Object.keys(ACTIONS).length, 81);
  for (const name of [
    "bootstrap",
    "due_posts",
    "oauth_tokens",
    "publish_content",
    "get_best_time",
    "save_content_metrics",
    "get_profile",
  ]) {
    assert.equal(typeof ACTIONS[name], "function", name);
  }
});

test("normalizeTime dua digit", () => {
  assert.equal(normalizeTime("9:00"), "09:00");
  assert.equal(normalizeTime("19:00"), "19:00");
  assert.equal(normalizeTime("0:00"), "00:00");
  assert.equal(normalizeTime(""), null);
  assert.equal(normalizeTime("25:00"), null);
});

test("backoff publish 5/15/30/60 lalu Failed", () => {
  assert.equal(publishBackoffMinutes(1), 5);
  assert.equal(publishBackoffMinutes(2), 15);
  assert.equal(publishBackoffMinutes(3), 30);
  assert.equal(publishBackoffMinutes(4), 60);
  assert.equal(publishBackoffMinutes(5), null);
});
