import { test } from "node:test";
import assert from "node:assert/strict";
import {
  matchRule,
  validateRuleInput,
  runCommentAutomations,
} from "../src/actions/automation.js";

const rule = {
  automation_id: "r1",
  platform: "Threads",
  connection_id: "c1",
  scope_level: "account",
  keyword: "harga",
  match_type: "contains",
  replies: ["Halo {name}, cek DM ya", "Siap {name}, harga di bio"],
  fallback_reply: "Makasih sudah komen {name}",
  fallback_enabled: false,
  skip_words: ["judi", "spam"],
  delay_seconds: 0,
  max_per_person: 1,
  is_active: true,
};

test("keyword memuat cocok, variasi + {name} terisi", () => {
  const r = matchRule(rule, "Kak HARGA-nya berapa?", "budi");
  assert.equal(r.action, "reply");
  assert.match(r.replyText, /@budi/);
});

test("persis hanya cocok teks sama persis", () => {
  const exact = { ...rule, match_type: "exact" };
  assert.equal(matchRule(exact, "harga", "budi").action, "reply");
  assert.equal(matchRule(exact, "harga berapa", "budi").action, "skip");
});

test("kata dilewati menang atas keyword", () => {
  const r = matchRule(rule, "harga judi online", "budi");
  assert.equal(r.action, "skip");
  assert.match(r.reason, /kata_dilewati/);
});

test("cadangan hanya bila diaktifkan", () => {
  assert.equal(matchRule(rule, "halo kak", "budi").action, "skip");
  const fb = { ...rule, fallback_enabled: true };
  const r = matchRule(fb, "halo kak", "budi");
  assert.equal(r.action, "reply");
  assert.equal(r.reason, "balasan_cadangan");
});

test("validasi TikTok ditolak jujur, DM Threads ditolak", () => {
  const tiktok = { conn_id: "t1", platform: "TikTok", status: "Connected", brand_name: "Ferry" };
  assert.match(validateRuleInput({ keyword: "x", replies: ["y"] }, tiktok), /TikTok tidak bisa/);
  const threads = { conn_id: "c1", platform: "Threads", status: "Connected", brand_name: "Ferry" };
  assert.match(
    validateRuleInput({ keyword: "x", replies: ["y"], send_dm: true, dm_reply: "hi" }, threads),
    /DM tidak bisa di Threads/
  );
  assert.equal(validateRuleInput({ keyword: "x", replies: ["y"] }, threads), null);
  assert.match(
    validateRuleInput({ scope_level: "post", keyword: "x", replies: ["y"] }, threads),
    /platform_post_id/
  );
});

function fakeDb({ rules, prior = [], claimFails = false }) {
  const logs = [];
  return {
    logs,
    async select(table, qs = "") {
      if (table === "comment_automations") return rules;
      if (table === "comment_automation_log") return prior;
      if (table === "oauth_connections") {
        return [{ conn_id: "c1", platform: "Threads", username: "trashtalknfer", brand_name: "Ferry", status: "Connected" }];
      }
      return [];
    },
    async selectOne(table) {
      if (table === "oauth_connections") {
        return { conn_id: "c1", platform: "Threads", username: "trashtalknfer", brand_name: "Ferry", status: "Connected" };
      }
      return null;
    },
    async insert(table, rows) {
      if (claimFails && rows[0].status === "claimed") throw new Error("duplicate key");
      logs.push(...rows);
      return rows;
    },
    async update(table, qs, patch) {
      logs.push({ patch });
      return [patch];
    },
  };
}

const comments = [
  { id: "cm1", postId: "p1", text: "harga berapa kak", username: "budi", timestamp: new Date().toISOString() },
  { id: "cm2", postId: "p1", text: "harga dong", username: "trashtalknfer", timestamp: new Date().toISOString() },
  { id: "cm3", postId: "p1", text: "mantap", username: "sari", timestamp: new Date().toISOString() },
];

test("engine: balas yang cocok, lewati komentar sendiri + tak cocok", async () => {
  const db = fakeDb({ rules: [rule] });
  const sent = [];
  const summary = await runCommentAutomations(
    { db },
    {
      fetchCommentsFn: async () => comments,
      sendFn: async (r, conn, comment) => { sent.push(comment.id); return { replyId: "rep1" }; },
    }
  );
  assert.equal(summary.replied, 1);
  assert.deepEqual(sent, ["cm1"]);
  assert.equal(db.logs[0].status, "claimed");
});

test("engine dry-run tidak mengirim", async () => {
  const db = fakeDb({ rules: [rule] });
  let sends = 0;
  const summary = await runCommentAutomations(
    { db },
    {
      dryRun: true,
      fetchCommentsFn: async () => comments,
      sendFn: async () => { sends += 1; return {}; },
    }
  );
  assert.equal(sends, 0);
  assert.equal(summary.replied, 1);
  assert.equal(db.logs[0].status, "dry_run");
});

test("engine anti-dobel: klaim konflik = lewati", async () => {
  const db = fakeDb({ rules: [rule], claimFails: true });
  const summary = await runCommentAutomations(
    { db },
    {
      fetchCommentsFn: async () => [comments[0]],
      sendFn: async () => { throw new Error("tidak boleh terkirim"); },
    }
  );
  assert.equal(summary.replied, 0);
  assert.equal(summary.skipped, 1);
});

test("engine batas per orang", async () => {
  const db = fakeDb({ rules: [rule], prior: [{ log_id: "old" }] });
  const summary = await runCommentAutomations(
    { db },
    {
      fetchCommentsFn: async () => [comments[0]],
      sendFn: async () => { throw new Error("tidak boleh terkirim"); },
    }
  );
  assert.equal(summary.replied, 0);
});

test("engine tanpa aturan aktif = no-op", async () => {
  const db = fakeDb({ rules: [] });
  const summary = await runCommentAutomations({ db }, {});
  assert.equal(summary.rules, 0);
  assert.equal(summary.replied, 0);
});
