/**
 * Action inbox ContentPlanz (Fase 2 migrasi) — pengganti Inbox.gs +
 * alias lama VercelBridge.gs (sync_inbox_batch/reply_inbox) di atas
 * tabel unified_inbox Supabase.
 *
 * Batas tanggung jawab: modul ini hanya MENCATAT keadaan inbox.
 * Pengiriman balasan/moderasi nyata ke platform adalah urusan modul
 * publish/social (social-sync); reply_inbox/inbox_save_reply di sini
 * tidak mengarang sukses platform — mereka menyimpan reply_text,
 * status Replied, replied_at, dan platform_reply_id bila pemanggil
 * (yang sudah mengirim ke platform) memberikannya.
 *
 * is_read boolean terpisah dari status Unreplied/Replied (perbaikan
 * bug lama markInboxItemRead yang menulis status 'Read').
 */
import { fail, pick } from "../lib/util.js";
import { eq } from "../lib/supabase.js";
import { toBool } from "./data.js";

function boolOr(value, fallback = false) {
  const b = toBool(value);
  return b === null ? fallback : b;
}

function intOr(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** Baris unified_inbox -> bentuk yang dibaca frontend (inboxNormalizeRow_). */
function normalizeRow(m) {
  const r = m || {};
  let isRead;
  if (r.is_read === undefined || r.is_read === null || r.is_read === "") {
    isRead = String(r.status || "") === "Replied"; /* data lama */
  } else {
    isRead = boolOr(r.is_read, false);
  }
  return {
    msg_id: String(r.msg_id || ""),
    brand_name: String(r.brand_name || ""),
    platform: String(r.platform || ""),
    post_id: String(r.post_id || ""),
    post_title: String(r.post_title || ""),
    sender_username: String(r.sender_username || ""),
    comment_text: String(r.comment_text || ""),
    received_at: r.received_at || "",
    status: String(r.status || "Unreplied"),
    reply_text: String(r.reply_text || ""),
    replied_at: r.replied_at || null,
    msg_type: String(r.msg_type || "comment"),
    parent_id: String(r.parent_id || ""),
    is_read: isRead,
    like_count: intOr(r.like_count, 0),
    reply_count: intOr(r.reply_count, 0),
    is_hidden: boolOr(r.is_hidden, false),
    is_deleted: boolOr(r.is_deleted, false),
    reported: boolOr(r.reported, false),
    platform_reply_id: String(r.platform_reply_id || ""),
    created_at: r.created_at || null,
    updated_at: r.updated_at || null,
  };
}

async function readAll(ctx, brand = "") {
  const qs =
    (brand && brand !== "ALL" ? `brand_name=${eq(brand)}&` : "") +
    "order=received_at.desc.nullslast,created_at.desc";
  const rows = await ctx.db.select("unified_inbox", qs);
  return (Array.isArray(rows) ? rows : []).map(normalizeRow);
}

function brandOf(body) {
  const b = pick(body, "brand", "brand_name", "brandName");
  return b === undefined ? "" : String(b).trim();
}

function msgIdOf(body) {
  const id = pick(body, "msgId", "msg_id", "id");
  return id === undefined ? "" : String(id);
}

function commentsOf(body) {
  if (Array.isArray(body.comments)) return body.comments;
  if (body.payload && Array.isArray(body.payload.comments)) {
    return body.payload.comments;
  }
  if (Array.isArray(body.items)) return body.items;
  return [];
}

function tsOrNull(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/* ------------------------------ baca ------------------------------ */

async function getUnifiedInbox(ctx, body) {
  return { success: true, data: await readAll(ctx, brandOf(body)) };
}

async function inboxList(ctx, body) {
  return {
    success: true,
    items: await readAll(ctx, brandOf(body)),
    backendReady: true,
  };
}

async function inboxThread(ctx, body) {
  const msgId = msgIdOf(body);
  if (!msgId) return fail("msgId wajib diisi.");
  const all = await readAll(ctx);
  const byId = new Map(all.map((m) => [String(m.msg_id), m]));
  const item = byId.get(String(msgId));
  if (!item) return fail("Pesan tidak ditemukan.");
  const ancestors = [];
  let cur = item;
  let guard = 0;
  while (cur.parent_id && guard < 10) {
    const parent = byId.get(String(cur.parent_id));
    if (!parent) break;
    ancestors.unshift(parent);
    cur = parent;
    guard++;
  }
  const rootId = ancestors.length > 0 ? ancestors[0].msg_id : item.msg_id;
  const seen = new Set();
  const children = all
    .filter(
      (m) =>
        String(m.parent_id) === String(rootId) ||
        String(m.parent_id) === String(item.msg_id)
    )
    .filter((m) => {
      if (seen.has(m.msg_id) || String(m.msg_id) === String(item.msg_id)) {
        return false;
      }
      seen.add(m.msg_id);
      return true;
    })
    .sort((a, b) =>
      String(a.received_at || "").localeCompare(String(b.received_at || ""))
    );
  return { success: true, item, ancestors, children, rootId };
}

/* ------------------------ baca / belum dibaca ------------------------ */

async function markReadState(ctx, body, isRead) {
  const msgId = msgIdOf(body);
  if (!msgId) return fail("msgId wajib diisi.");
  try {
    const updated = await ctx.db.update(
      "unified_inbox",
      `msg_id=${eq(msgId)}`,
      { is_read: isRead, updated_at: new Date().toISOString() }
    );
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Pesan tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function inboxMarkAllRead(ctx, body) {
  const brand = brandOf(body);
  const filter =
    "is_read=eq.false" +
    (brand && brand !== "ALL" ? `&brand_name=${eq(brand)}` : "");
  try {
    const updated = await ctx.db.update("unified_inbox", filter, {
      is_read: true,
      updated_at: new Date().toISOString(),
    });
    return {
      success: true,
      marked: Array.isArray(updated) ? updated.length : 0,
    };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* --------------------------- sinkronisasi --------------------------- */

/**
 * Sisipkan komentar baru (dedupe per msg_id). Baris yang sudah ada
 * tidak disentuh sama sekali (semantik syncInboxBatchFromApi lama).
 * parent_id hanya diisi bila induknya sudah ada (FK self-reference);
 * induk yang datang dalam batch yang sama ditautkan pada pass kedua.
 */
async function insertNewComments(ctx, comments, { rich }) {
  const existingRows = await ctx.db.select(
    "unified_inbox", "select=msg_id");
  const existing = new Set(
    (Array.isArray(existingRows) ? existingRows : []).map((r) =>
      String(r.msg_id)
    )
  );
  let added = 0;
  const pendingParents = [];
  for (const c of comments || []) {
    if (!c || !c.msg_id || existing.has(String(c.msg_id))) continue;
    const parentId = c.parent_id ? String(c.parent_id) : null;
    const row = {
      msg_id: String(c.msg_id),
      brand_name: c.brand_name || null,
      platform: c.platform || null,
      post_id: c.post_id ? String(c.post_id) : null,
      post_title: c.post_title || null,
      sender_username: c.sender_username || null,
      comment_text: c.comment_text || null,
      received_at: tsOrNull(c.received_at),
      status: "Unreplied",
      reply_text: null,
      msg_type: rich ? String(c.msg_type || "comment") : "comment",
      parent_id: parentId && existing.has(parentId) ? parentId : null,
      is_read: false,
      like_count: rich ? intOr(c.like_count, 0) : 0,
      reply_count: rich ? intOr(c.reply_count, 0) : 0,
      is_hidden: false,
      is_deleted: false,
      reported: false,
      platform_reply_id: null,
    };
    try {
      await ctx.db.insert("unified_inbox", [row]);
      added++;
      existing.add(String(c.msg_id));
      if (parentId && !row.parent_id) {
        pendingParents.push({ msg_id: row.msg_id, parent_id: parentId });
      }
    } catch {
      /* Satu baris gagal (mis. balapan dedupe) tidak menggagalkan batch,
         sama seperti GAS yang melewati insert gagal. */
    }
  }
  for (const p of pendingParents) {
    if (!existing.has(p.parent_id)) continue;
    try {
      await ctx.db.update(
        "unified_inbox",
        `msg_id=${eq(p.msg_id)}`,
        { parent_id: p.parent_id, updated_at: new Date().toISOString() }
      );
    } catch {
      /* tautan induk gagal: baris tetap ada sebagai top-level */
    }
  }
  return { added, existing };
}

async function syncInboxBatch(ctx, body) {
  const { added } = await insertNewComments(ctx, commentsOf(body), {
    rich: false,
  });
  return { success: true, added };
}

/**
 * Versi baru (inboxSyncBatch_): sisipkan yang baru; untuk yang sudah
 * ada perbarui hitungan + parent/type yang diberikan — TANPA pernah
 * menimpa status, reply_text, atau is_read.
 */
async function inboxSyncBatch(ctx, body) {
  const comments = commentsOf(body);
  const beforeRows = await ctx.db.select("unified_inbox", "select=msg_id");
  const before = new Set(
    (Array.isArray(beforeRows) ? beforeRows : []).map((r) =>
      String(r.msg_id)
    )
  );
  const { added, existing } = await insertNewComments(ctx, comments, {
    rich: true,
  });
  let updated = 0;
  for (const c of comments) {
    if (!c || !c.msg_id || !before.has(String(c.msg_id))) continue;
    const updates = {};
    if (c.like_count !== undefined && c.like_count !== null) {
      updates.like_count = intOr(c.like_count, 0);
    }
    if (c.reply_count !== undefined && c.reply_count !== null) {
      updates.reply_count = intOr(c.reply_count, 0);
    }
    if (c.parent_id && existing.has(String(c.parent_id))) {
      updates.parent_id = String(c.parent_id);
    }
    if (c.msg_type) updates.msg_type = String(c.msg_type);
    if (Object.keys(updates).length === 0) continue;
    updates.updated_at = new Date().toISOString();
    try {
      const res = await ctx.db.update(
        "unified_inbox", `msg_id=${eq(c.msg_id)}`, updates);
      if (Array.isArray(res) && res.length > 0) updated++;
    } catch {
      /* lewati baris yang gagal, lanjut batch */
    }
  }
  return { success: true, added, updated };
}

/* ------------------------------ balasan ------------------------------ */

async function saveReply(ctx, body) {
  const msgId = msgIdOf(body);
  if (!msgId) return fail("msgId wajib diisi.");
  const replyText = pick(body, "replyText", "reply_text") || "";
  const platformReplyId = pick(body, "platformReplyId", "platform_reply_id");
  const updates = {
    status: "Replied",
    reply_text: String(replyText),
    replied_at: new Date().toISOString(),
    is_read: true,
    updated_at: new Date().toISOString(),
  };
  if (platformReplyId) updates.platform_reply_id = String(platformReplyId);
  try {
    const updated = await ctx.db.update(
      "unified_inbox", `msg_id=${eq(msgId)}`, updates);
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Pesan tidak ditemukan.");
    }
    return { success: true, msg_id: msgId };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------ moderasi ------------------------------ */

/**
 * Catat hasil moderasi (inboxModerate GAS). Aksi ke platform dilakukan
 * pemanggil (modul social); di sini hanya flag lokal yang disimpan.
 * 'liked' sengaja tidak disimpan: like_count dari API sumber kebenaran.
 */
async function inboxModerate(ctx, body) {
  const msgId = msgIdOf(body);
  if (!msgId) return fail("msgId wajib diisi.");
  const updates = {};
  const flag = (bodyKey, column) => {
    if (body[bodyKey] !== undefined) {
      const b = toBool(body[bodyKey]);
      if (b !== null) updates[column] = b;
    }
  };
  flag("hidden", "is_hidden");
  flag("is_hidden", "is_hidden");
  flag("deleted", "is_deleted");
  flag("is_deleted", "is_deleted");
  flag("reported", "reported");
  if (body.like_count !== undefined) updates.like_count = intOr(body.like_count, 0);
  if (body.reply_count !== undefined) updates.reply_count = intOr(body.reply_count, 0);
  if (Object.keys(updates).length === 0) {
    return fail("Tidak ada perubahan moderasi yang diberikan.");
  }
  updates.updated_at = new Date().toISOString();
  try {
    const updated = await ctx.db.update(
      "unified_inbox", `msg_id=${eq(msgId)}`, updates);
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Pesan tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

export const actions = {
  get_unified_inbox: getUnifiedInbox,
  sync_inbox_batch: syncInboxBatch,
  reply_inbox: saveReply,
  inbox_list: inboxList,
  inbox_thread: inboxThread,
  inbox_mark_read: (ctx, body) => markReadState(ctx, body, true),
  inbox_mark_unread: (ctx, body) => markReadState(ctx, body, false),
  inbox_mark_all_read: inboxMarkAllRead,
  inbox_moderate: inboxModerate,
  inbox_sync_batch: inboxSyncBatch,
  inbox_save_reply: saveReply,
  /* Alias lama diarahkan ke semantik is_read yang benar (bukan bug
     status='Read' di draft lama). */
  mark_inbox_item_read: (ctx, body) => markReadState(ctx, body, true),
};
