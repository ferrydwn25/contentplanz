/**
 * Otomasi keyword komentar ContentPlanz (adopsi NeuraGrowth/Repliz,
 * perintah Ferry 15 Des 2026 setelah audit TikTok Live).
 *
 * Dua level: per akun (semua postingan terbaru akun) dan per
 * postingan (satu platform_post_id). Fitur: keyword -> balasan
 * (variasi, variabel {name}), pencocokan memuat/persis, jeda,
 * batas per orang, kata dilewati, balasan cadangan, aktif/nonaktif.
 *
 * Platform jujur:
 * - Threads: scope threads_manage_replies ada di OAuth; balas
 *   komentar bisa. DM Threads tidak ada API -> komentar->DM tidak.
 * - Instagram: instagram_manage_comments + instagram_manage_messages
 *   ada di OAuth klasik; balas komentar + private reply (DM) bisa.
 * - TikTok: scope user.info.basic/profile/stats, video.list,
 *   video.publish, video.upload; tidak ada scope komentar ->
 *   aturan TikTok ditolak tegas.
 *
 * Keamanan: default tidak ada aturan aktif. Engine hanya jalan dari
 * cron per jam yang sudah ada (dispatcher) atau action manual, satu
 * balasan per komentar (log anti-dobel unik), guard rate limit,
 * komentar sendiri dilewati, dry-run tidak mengirim apa pun.
 */
import { eq } from "../lib/supabase.js";
import { fetchWithTimeout, newId } from "../lib/util.js";
import { getConnection, listConnections, readToken } from "../lib/tokens.js";

export const AUTOMATION_PLATFORMS = {
  Threads: { commentReply: true, commentDm: false, note: "Balas komentar bisa (threads_manage_replies). DM Threads tidak ada API resmi." },
  Instagram: { commentReply: true, commentDm: true, note: "Balas komentar + DM private reply bisa (instagram_manage_comments/messages)." },
  TikTok: { commentReply: false, commentDm: false, note: "TikTok tidak bisa otomasi komentar: tidak ada scope komentar resmi untuk app ini." },
};

const MAX_REPLIES_PER_RULE_RUN = 10;
const MAX_REPLIES_PER_RUN = 25;
const RECENT_POSTS = 10;

function asArray(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split("\n").map((x) => x.trim()).filter(Boolean);
  return [];
}

function norm(s) {
  return String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Keputusan murni satu aturan vs satu komentar (diekspor untuk tes).
 * Mengembalikan {action:'reply'|'skip', reason, replyText?, matched}
 */
export function matchRule(rule, commentText, commenterName = "") {
  const text = norm(commentText);
  if (!text) return { action: "skip", reason: "komentar_kosong" };
  for (const w of asArray(rule.skip_words)) {
    if (w && text.includes(norm(w))) {
      return { action: "skip", reason: "kata_dilewati:" + w };
    }
  }
  const keyword = norm(rule.keyword);
  let matched = false;
  if (keyword) {
    matched = rule.match_type === "exact" ? text === keyword : text.includes(keyword);
  }
  let pool = [];
  if (matched) pool = asArray(rule.replies);
  else if (rule.fallback_enabled && String(rule.fallback_reply || "").trim()) {
    pool = [String(rule.fallback_reply).trim()];
  }
  if (!pool.length) {
    return { action: "skip", reason: matched ? "balasan_kosong" : "keyword_tidak_cocok", matched };
  }
  // Variasi deterministik per komentar supaya tidak acak tak terlacak.
  const seed = String(commentText) + "|" + String(commenterName);
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  const picked = pool[h % pool.length];
  const name = String(commenterName || "").replace(/^@/, "");
  return {
    action: "reply",
    reason: matched ? "keyword_cocok" : "balasan_cadangan",
    matched,
    replyText: picked.replaceAll("{name}", name ? "@" + name : "kak"),
  };
}

export function validateRuleInput(body, conn) {
  const platform = conn ? conn.platform : String(body.platform || "");
  const cap = AUTOMATION_PLATFORMS[platform];
  if (!conn) return "Koneksi akun tidak ditemukan.";
  if (!cap || !cap.commentReply) {
    return cap ? cap.note : `Platform ${platform} belum mendukung otomasi komentar.`;
  }
  if (String(conn.status || "").toLowerCase() === "disconnected") {
    return "Akun ini statusnya disconnected, hubungkan ulang dulu.";
  }
  const scope = body.scope_level === "post" ? "post" : "account";
  if (scope === "post" && !String(body.platform_post_id || "").trim()) {
    return "Level per postingan butuh platform_post_id (pilih postingan tayang).";
  }
  const keyword = String(body.keyword || "").trim();
  const replies = asArray(body.replies);
  if (!keyword && !(body.fallback_enabled && String(body.fallback_reply || "").trim())) {
    return "Isi keyword, atau aktifkan balasan cadangan sebagai pemicu semua komentar.";
  }
  if (keyword && !replies.length) return "Isi minimal satu balasan untuk keyword ini.";
  if (body.send_dm && !cap.commentDm) {
    return `Komentar ke DM tidak bisa di ${platform}. ${cap.note}`;
  }
  if (body.send_dm && !String(body.dm_reply || "").trim()) {
    return "Isi teks DM bila komentar ke DM diaktifkan.";
  }
  return null;
}

function ruleRow(body, conn, existingId) {
  const scope = body.scope_level === "post" ? "post" : "account";
  return {
    automation_id: existingId || newId(),
    name: String(body.name || "").trim().slice(0, 120),
    scope_level: scope,
    connection_id: conn.conn_id,
    brand_name: conn.brand_name || "",
    platform: conn.platform,
    content_id: scope === "post" ? (body.content_id || null) : null,
    platform_post_id: scope === "post" ? String(body.platform_post_id).trim() : null,
    keyword: String(body.keyword || "").trim().slice(0, 120),
    match_type: body.match_type === "exact" ? "exact" : "contains",
    replies: asArray(body.replies).slice(0, 10),
    fallback_reply: String(body.fallback_reply || "").trim().slice(0, 1000),
    fallback_enabled: !!body.fallback_enabled,
    dm_reply: String(body.dm_reply || "").trim().slice(0, 1000),
    send_dm: !!body.send_dm,
    skip_words: asArray(body.skip_words).slice(0, 50),
    delay_seconds: Math.min(3600, Math.max(0, parseInt(body.delay_seconds || 0, 10) || 0)),
    max_per_person: Math.min(20, Math.max(1, parseInt(body.max_per_person || 1, 10) || 1)),
    is_active: !!body.is_active,
    updated_at: new Date().toISOString(),
  };
}

async function listCommentAutomations(ctx) {
  const [rules, conns, logs, posts] = await Promise.all([
    ctx.db.select("comment_automations", "order=created_at.desc"),
    listConnections(ctx.db),
    ctx.db.select("comment_automation_log", "order=created_at.desc&limit=30"),
    ctx.db.select(
      "contents",
      "platform_post_id=not.is.null&content_status=eq.Published" +
        "&select=content_id,brand_name,platform,content_title,caption,platform_post_id,published_date" +
        "&order=published_date.desc&limit=50"
    ).catch(() => []),
  ]);
  const connections = conns
    .filter((c) => ["Threads", "Instagram", "TikTok"].includes(c.platform))
    .map((c) => ({
      conn_id: c.conn_id,
      brand_name: c.brand_name,
      platform: c.platform,
      username: c.username,
      status: c.status,
      capability: AUTOMATION_PLATFORMS[c.platform],
    }));
  return { success: true, rules, connections, log: logs, publishedPosts: posts };
}

async function saveCommentAutomation(ctx, body) {
  const conn = await getConnection(ctx.db, body.connection_id);
  const err = validateRuleInput(body, conn);
  if (err) return { success: false, error: err };
  let existingId = null;
  if (body.automation_id) {
    const existing = await ctx.db.selectOne(
      "comment_automations",
      `automation_id=${eq(body.automation_id)}`
    );
    if (!existing) return { success: false, error: "Aturan tidak ditemukan." };
    existingId = existing.automation_id;
  }
  const row = ruleRow(body, conn, existingId);
  const saved = existingId
    ? await ctx.db.update("comment_automations", `automation_id=${eq(existingId)}`, row)
    : await ctx.db.insert("comment_automations", [row]);
  return { success: true, rule: Array.isArray(saved) ? saved[0] : row };
}

async function deleteCommentAutomation(ctx, body) {
  if (!body.automation_id) return { success: false, error: "automation_id kosong." };
  await ctx.db.delete("comment_automations", `automation_id=${eq(body.automation_id)}`);
  return { success: true };
}

async function toggleCommentAutomation(ctx, body) {
  if (!body.automation_id) return { success: false, error: "automation_id kosong." };
  const rows = await ctx.db.update(
    "comment_automations",
    `automation_id=${eq(body.automation_id)}`,
    { is_active: !!body.is_active, updated_at: new Date().toISOString() }
  );
  if (!rows || !rows.length) return { success: false, error: "Aturan tidak ditemukan." };
  return { success: true, rule: rows[0] };
}

/** Tes manual dry-run: cocokkan teks contoh, tidak mengirim apa pun. */
async function testCommentAutomation(ctx, body) {
  let rule = body.rule || null;
  if (!rule && body.automation_id) {
    rule = await ctx.db.selectOne(
      "comment_automations",
      `automation_id=${eq(body.automation_id)}`
    );
    if (!rule) return { success: false, error: "Aturan tidak ditemukan." };
  }
  if (!rule) return { success: false, error: "Aturan kosong." };
  const result = matchRule(rule, body.comment_text || "", body.commenter_name || "contoh");
  return { success: true, dryRun: true, ...result };
}

/* ================= engine polling ================= */

async function fetchThreadsComments(token, rule) {
  let postIds = [];
  if (rule.scope_level === "post") postIds = [rule.platform_post_id];
  else {
    const r = await fetchWithTimeout(
      `https://graph.threads.net/v1.0/me/threads?fields=id&limit=${RECENT_POSTS}&access_token=${encodeURIComponent(token)}`,
      {}, 20000
    );
    const j = await r.json().catch(() => ({}));
    if (j.error) throw new Error("threads_posts: " + (j.error.message || r.status));
    postIds = (j.data || []).map((p) => p.id);
  }
  const comments = [];
  for (const postId of postIds) {
    const r = await fetchWithTimeout(
      `https://graph.threads.net/v1.0/${encodeURIComponent(postId)}/replies?fields=id,text,username,timestamp&access_token=${encodeURIComponent(token)}`,
      {}, 20000
    );
    const j = await r.json().catch(() => ({}));
    if (j.error) throw new Error("threads_replies: " + (j.error.message || r.status));
    for (const c of j.data || []) {
      comments.push({
        id: c.id, postId, text: c.text || "", username: c.username || "",
        timestamp: c.timestamp || null,
      });
    }
  }
  return comments;
}

async function fetchInstagramComments(token, conn, rule) {
  const comments = [];
  const collect = (mediaId, list) => {
    for (const c of list || []) {
      comments.push({
        id: c.id, postId: mediaId, text: c.text || "",
        username: c.username || "", timestamp: c.timestamp || null,
      });
    }
  };
  if (rule.scope_level === "post") {
    const r = await fetchWithTimeout(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(rule.platform_post_id)}/comments` +
        `?fields=id,text,username,timestamp&limit=50&access_token=${encodeURIComponent(token)}`,
      {}, 20000
    );
    const j = await r.json().catch(() => ({}));
    if (j.error) throw new Error("ig_comments: " + (j.error.message || r.status));
    collect(rule.platform_post_id, j.data);
    return comments;
  }
  const r = await fetchWithTimeout(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(conn.platform_user_id)}/media` +
      `?fields=id,comments{id,text,username,timestamp}&limit=${RECENT_POSTS}&access_token=${encodeURIComponent(token)}`,
    {}, 20000
  );
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error("ig_media: " + (j.error.message || r.status));
  for (const m of j.data || []) collect(m.id, m.comments && m.comments.data);
  return comments;
}

async function sendThreadsReply(token, commentId, text) {
  const create = await fetchWithTimeout("https://graph.threads.net/v1.0/me/threads", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      media_type: "TEXT", text, reply_to_id: commentId, access_token: token,
    }),
  }, 30000);
  const cj = await create.json().catch(() => ({}));
  if (!cj.id) throw new Error("threads_reply_create: " + ((cj.error && cj.error.message) || create.status));
  const pub = await fetchWithTimeout("https://graph.threads.net/v1.0/me/threads_publish", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ creation_id: cj.id, access_token: token }),
  }, 30000);
  const pj = await pub.json().catch(() => ({}));
  if (!pub.ok || pj.error) {
    throw new Error("threads_reply_publish: " + ((pj.error && pj.error.message) || pub.status));
  }
  return pj.id || cj.id;
}

async function sendInstagramReply(token, commentId, text) {
  const r = await fetchWithTimeout(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(commentId)}/replies`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ message: text, access_token: token }),
    }, 30000
  );
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error || !j.id) {
    throw new Error("ig_reply: " + ((j.error && j.error.message) || r.status));
  }
  return j.id;
}

async function sendInstagramDm(token, commentId, text) {
  const r = await fetchWithTimeout(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(commentId)}/private_replies`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ message: text, access_token: token }),
    }, 30000
  );
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    throw new Error("ig_dm: " + ((j.error && j.error.message) || r.status));
  }
  return j.id || "";
}

/**
 * Satu putaran engine. opts: {dryRun, now, fetchCommentsFn, sendFn}
 * untuk tes. Tanpa aturan aktif = no-op jujur.
 */
export async function runCommentAutomations(ctx, opts = {}) {
  const dryRun = !!opts.dryRun;
  const now = opts.now ? new Date(opts.now) : new Date();
  const summary = {
    success: true, dryRun, rules: 0, checked: 0, replied: 0,
    dmSent: 0, skipped: 0, failed: 0, details: [],
  };
  const rules = await ctx.db.select(
    "comment_automations", "is_active=eq.true&order=created_at.asc"
  );
  summary.rules = rules.length;
  let budget = MAX_REPLIES_PER_RUN;

  for (const rule of rules) {
    if (budget <= 0) break;
    const detail = { automation_id: rule.automation_id, platform: rule.platform };
    try {
      const cap = AUTOMATION_PLATFORMS[rule.platform];
      if (!cap || !cap.commentReply) throw new Error(cap ? cap.note : "platform_tidak_didukung");
      const conn = await getConnection(ctx.db, rule.connection_id);
      if (!conn) throw new Error("koneksi_tidak_ditemukan");
      const tokenRow = opts.fetchCommentsFn ? null : await readToken(ctx.db, conn.conn_id);
      const token = tokenRow && tokenRow.access_token;
      if (!opts.fetchCommentsFn && !token) throw new Error("token_tidak_ada");

      const comments = opts.fetchCommentsFn
        ? await opts.fetchCommentsFn(rule, conn)
        : rule.platform === "Threads"
          ? await fetchThreadsComments(token, rule)
          : await fetchInstagramComments(token, conn, rule);

      let ruleBudget = Math.min(MAX_REPLIES_PER_RULE_RUN, budget);
      for (const comment of comments) {
        if (ruleBudget <= 0) break;
        summary.checked += 1;
        const username = String(comment.username || "").replace(/^@/, "");
        if (username && conn.username &&
            username.toLowerCase() === String(conn.username).toLowerCase()) {
          summary.skipped += 1;
          continue;
        }
        if (rule.delay_seconds > 0 && comment.timestamp) {
          const ageSec = (now.getTime() - new Date(comment.timestamp).getTime()) / 1000;
          if (ageSec < rule.delay_seconds) { summary.skipped += 1; continue; }
        }
        const decision = matchRule(rule, comment.text, username);
        if (decision.action !== "reply") { summary.skipped += 1; continue; }

        if (dryRun) {
          await ctx.db.insert("comment_automation_log", [{
            log_id: newId(), automation_id: rule.automation_id,
            connection_id: conn.conn_id, platform: rule.platform,
            platform_post_id: comment.postId, platform_comment_id: comment.id,
            commenter_username: username, comment_text: comment.text,
            matched_keyword: rule.keyword || "", reply_text: decision.replyText,
            status: "dry_run", detail: decision.reason,
          }], { returning: false }).catch(() => {});
          summary.replied += 1;
          ruleBudget -= 1; budget -= 1;
          continue;
        }

        // Batas per orang: hitung balasan sukses aturan ini ke orang sama.
        const prior = await ctx.db.select(
          "comment_automation_log",
          `automation_id=${eq(rule.automation_id)}` +
            `&commenter_username=${eq(username)}&status=in.(replied,dm_sent)&select=log_id`
        );
        if (prior.length >= rule.max_per_person) { summary.skipped += 1; continue; }

        // Klaim dulu (unik anti-dobel); konflik = sudah diproses.
        const logId = newId();
        try {
          await ctx.db.insert("comment_automation_log", [{
            log_id: logId, automation_id: rule.automation_id,
            connection_id: conn.conn_id, platform: rule.platform,
            platform_post_id: comment.postId, platform_comment_id: comment.id,
            commenter_username: username, comment_text: comment.text,
            matched_keyword: rule.keyword || "", reply_text: decision.replyText,
            status: "claimed", detail: decision.reason,
          }], { returning: false });
        } catch {
          summary.skipped += 1;
          continue;
        }

        try {
          const send = opts.sendFn || (async () => {
            const replyId = rule.platform === "Threads"
              ? await sendThreadsReply(token, comment.id, decision.replyText)
              : await sendInstagramReply(token, comment.id, decision.replyText);
            let dmId = null;
            if (rule.send_dm && rule.platform === "Instagram") {
              const dmText = String(rule.dm_reply || "")
                .replaceAll("{name}", username ? "@" + username : "kak");
              dmId = await sendInstagramDm(token, comment.id, dmText);
            }
            return { replyId, dmId };
          });
          const sent = await send(rule, conn, comment, decision);
          await ctx.db.update(
            "comment_automation_log", `log_id=${eq(logId)}`,
            {
              status: sent && sent.dmId ? "dm_sent" : "replied",
              detail: `reply_id=${(sent && sent.replyId) || ""}` +
                (sent && sent.dmId ? ` dm_id=${sent.dmId}` : ""),
            },
            { returning: false }
          );
          summary.replied += 1;
          if (sent && sent.dmId) summary.dmSent += 1;
          ruleBudget -= 1; budget -= 1;
        } catch (e) {
          await ctx.db.update(
            "comment_automation_log", `log_id=${eq(logId)}`,
            { status: "failed", detail: String(e && e.message || e).slice(0, 300) },
            { returning: false }
          ).catch(() => {});
          summary.failed += 1;
        }
      }
      detail.status = "ok";
    } catch (e) {
      summary.failed += 1;
      detail.status = "failed";
      detail.error = String(e && e.message || e).slice(0, 300);
    }
    summary.details.push(detail);
  }
  return summary;
}

async function runCommentAutomationsAction(ctx, body) {
  return runCommentAutomations(ctx, { dryRun: !!body.dry_run });
}

export const actions = {
  list_comment_automations: listCommentAutomations,
  save_comment_automation: saveCommentAutomation,
  delete_comment_automation: deleteCommentAutomation,
  toggle_comment_automation: toggleCommentAutomation,
  test_comment_automation: testCommentAutomation,
  run_comment_automations: runCommentAutomationsAction,
};
