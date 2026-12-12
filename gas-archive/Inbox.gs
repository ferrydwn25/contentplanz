/**
 * ============================================================================
 * Inbox.gs — Unified Social Inbox (komentar + DM semua platform)
 * ContentPlan Enterprise v3.5 — DRAFT repo (bukan kode live).
 * Dibuat 4 Des 2026 (subagent Inbox). Ikuti skill gas_live_deploy_verification:
 * baca live dulu, JANGAN PERNAH deploy file gas/ repo apa adanya.
 *
 * DESAIN
 * - Mengembangkan tab UNIFIED_INBOX yang SUDAH ADA (bukan tab baru):
 *   kolom lama dipertahankan apa adanya; kolom baru DITAMBAHKAN di akhir
 *   header oleh setupInboxTabs() — tidak menimpa data, tidak mengubah
 *   urutan kolom lama. Baris lama yang belum punya kolom baru dibaca
 *   dengan nilai default (lihat inboxNormalizeRow_()).
 * - Baca/belum dibaca memakai kolom is_read ('1'/'0'), TERPISAH dari
 *   kolom status ('Unreplied'/'Replied'). Ini memperbaiki bug lama:
 *   BleamFeatures.markInboxItemRead() di repo menulis status 'Read',
 *   sehingga item hilang dari KEDUA filter lama (bukan Unreplied, bukan
 *   Replied). Lihat DEPLOY-NOTES.md — case 'mark_inbox_item_read' di
 *   Code.gs live WAJIB diarahkan ulang ke inboxMarkRead() di file ini.
 * - DM (msg_type='dm') belum ada sumbernya: tidak satu pun platform yang
 *   terhubung saat ini bisa dibaca DM-nya lewat API resmi (lihat
 *   INTEGRATION-SPEC.md bagian "Matriks kemampuan per platform"). Kolom
 *   msg_type disiapkan sekarang supaya DM bisa masuk tanpa migrasi
 *   saat Instagram Messaging API tersambung nanti.
 * - Aksi tulis ke platform TIDAK dilakukan dari file ini. Frontend
 *   memanggil /api/social-sync (server-ke-server, pakai token dari
 *   Script Properties); social-sync yang memanggil platform API lalu
 *   memanggil action server-side di bawah ini (inbox_save_reply,
 *   inbox_moderate) dengan secret. Hanya action frontend yang masuk
 *   allowlist gas-proxy (lihat INTEGRATION-SPEC.md bagian 3).
 * - Draf balasan AI (inbox_ai_draft) memakai ulang helper AiAgent.gs
 *   (ai_usernameFromBody, ai_checkAndConsumeQuota_, ai_callGemini_,
 *   ai_buildContext_) TANPA mengubah file itu; semua dipanggil dengan
 *   guard typeof dan gagal tertutup (fail closed) bila AiAgent.gs belum
 *   ter-deploy. Kuota 60 request / 24 jam dipakai BERSAMA Planz AI.
 * - TIDAK ADA token/secret/password di file ini.
 *
 * ROUTE CASES — tambahkan ke routePostAction_() di Code.gs LIVE
 * (salinan persis; letakkan berdekatan dengan case 'sync_inbox_batch' /
 * 'reply_inbox' yang sudah ada):
 *   case 'inbox_list': return inboxList(body);
 *   case 'inbox_thread': return inboxGetThread(body.msgId || body.msg_id || '');
 *   case 'inbox_mark_read': return inboxMarkRead(body.msgId || body.msg_id || '');
 *   case 'inbox_mark_unread': return inboxMarkUnread(body.msgId || body.msg_id || '');
 *   case 'inbox_all_read': return inboxMarkAllRead(body.brand || body.brand_name || '');
 *   case 'inbox_moderate': return inboxModerate(body.msgId || body.msg_id || '', body);
 *   case 'inbox_sync_batch': return inboxSyncBatch_(body.comments || []);
 *   case 'inbox_save_reply': return inboxSaveReply(body.msgId || body.msg_id || '', body.replyText || body.reply_text || '', body.platformReplyId || body.platform_reply_id || '');
 *   case 'inbox_ai_draft': return inboxAiDraft(body);
 *   // PERBAIKAN bug status (lihat atas): arahkan ulang case lama ini:
 *   case 'mark_inbox_item_read': return inboxMarkRead(body.msgId || body.msg_id || '');
 *   // Case lama 'reply_inbox' dan 'sync_inbox_batch' BOLEH tetap hidup
 *   // sebagai fallback; social-sync baru memanggil 'inbox_save_reply'.
 *
 * SETUP — jalankan SEKALI di editor setelah deploy:
 *   setupInboxTabs()
 * ============================================================================
 */

/* Header lengkap tab UNIFIED_INBOX: 10 kolom lama (urutan dipertahankan)
 * + 9 kolom baru di akhir. JANGAN ubah urutan 10 kolom pertama. */
var INBOX_HEADERS = [
  'msg_id', 'brand_name', 'platform', 'post_id', 'post_title',
  'sender_username', 'comment_text', 'received_at', 'status', 'reply_text',
  /* Kolom baru (4 Des 2026, Unified Inbox): */
  'msg_type',      // 'comment' | 'dm' — DM belum ada sumbernya (lihat atas)
  'parent_id',     // msg_id komentar induk; '' bila komentar top-level
  'is_read',       // '1' dibaca, '0' belum dibaca
  'like_count',    // jumlah suka di platform (angka, dari API)
  'reply_count',   // jumlah balasan di platform (angka, dari API)
  'is_hidden',     // '1' bila disembunyikan lewat API
  'is_deleted',    // '1' bila dihapus lewat API
  'reported',     // '1' bila dilaporkan Ferry (tanda lokal + sembunyikan bila didukung)
  'platform_reply_id' // id balasan kita di platform (bila API mengembalikannya)
];

var INBOX_SHEET = 'UNIFIED_INBOX';

/* ------------------------------ setup ------------------------------ */

/* Buat tab bila belum ada; bila sudah ada, tambahkan kolom baru yang belum
 * ada di akhir header. Idempotent, tidak menimpa data. Jalankan sekali. */
function setupInboxTabs() {
  var name = INBOX_SHEET;
  if (typeof ensureSheetExists === 'function') {
    ensureSheetExists(name, INBOX_HEADERS);
  } else if (typeof getSheet === 'function') {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.getRange(1, 1, 1, INBOX_HEADERS.length).setValues([INBOX_HEADERS]);
      return { success: true, created: true };
    }
  } else {
    return { success: false, error: 'Helper ensureSheetExists/getSheet tidak ditemukan di proyek live.' };
  }
  /* Tambahkan kolom yang hilang (append-only). */
  try {
    var sh2 = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
    if (!sh2) return { success: false, error: 'Tab ' + name + ' tidak ditemukan.' };
    var lastCol = sh2.getLastColumn();
    var existing = lastCol > 0
      ? sh2.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); })
      : [];
    var added = [];
    INBOX_HEADERS.forEach(function (h) {
      if (existing.indexOf(h) === -1) {
        existing.push(h);
        added.push(h);
      }
    });
    if (added.length > 0) {
      sh2.getRange(1, 1, 1, existing.length).setValues([existing]);
    }
    return { success: true, addedColumns: added };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/* ------------------------------ normalisasi ------------------------------ */

/* Satu baris Sheet -> objek inbox yang dibaca frontend. Baris lama (sebelum
 * kolom baru ada) mendapat default yang aman; is_read kosong diturunkan
 * dari status supaya badge "belum dibaca" tetap benar untuk data lama. */
function inboxNormalizeRow_(m) {
  var r = m || {};
  var isReadRaw = (r.is_read === undefined || r.is_read === null || r.is_read === '')
    ? '' : String(r.is_read);
  var isRead;
  if (isReadRaw === '1' || isReadRaw === 'true' || isReadRaw === true) isRead = true;
  else if (isReadRaw === '0' || isReadRaw === 'false' || isReadRaw === false) isRead = false;
  else isRead = (String(r.status || '') === 'Replied'); /* data lama */
  return {
    msg_id: String(r.msg_id || ''),
    brand_name: String(r.brand_name || ''),
    platform: String(r.platform || ''),
    post_id: String(r.post_id || ''),
    post_title: String(r.post_title || ''),
    sender_username: String(r.sender_username || ''),
    comment_text: String(r.comment_text || ''),
    received_at: String(r.received_at || ''),
    status: String(r.status || 'Unreplied'),
    reply_text: String(r.reply_text || ''),
    msg_type: String(r.msg_type || 'comment'),
    parent_id: String(r.parent_id || ''),
    is_read: isRead,
    like_count: Number(r.like_count || 0) || 0,
    reply_count: Number(r.reply_count || 0) || 0,
    is_hidden: String(r.is_hidden || '') === '1',
    is_deleted: String(r.is_deleted || '') === '1',
    reported: String(r.reported || '') === '1',
    platform_reply_id: String(r.platform_reply_id || '')
  };
}

function inboxReadAll_() {
  var all = [];
  try { all = DB_getAll(INBOX_SHEET); } catch (e) { all = []; }
  return all.map(inboxNormalizeRow_);
}

/* ------------------------------ aksi baca ------------------------------ */

/* POST action 'inbox_list'. Body: { session_token, brand? }.
 * Dipakai frontend sebagai probe kesiapan backend + fallback data bila
 * bootstrap belum membawa baris inbox (kunci ganda live). */
function inboxList(body) {
  var brand = String((body && (body.brand || body.brand_name)) || '').trim();
  var all = inboxReadAll_();
  var items = brand && brand !== 'ALL'
    ? all.filter(function (m) { return String(m.brand_name) === brand; })
    : all;
  return { success: true, items: items, backendReady: true };
}

/* POST action 'inbox_thread'. Body: { session_token, msgId }.
 * Mengembalikan item + rantai induk + balasan (children) + balasan kita. */
function inboxGetThread(msgId) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var all = inboxReadAll_();
  var item = null;
  var i;
  for (i = 0; i < all.length; i++) {
    if (String(all[i].msg_id) === String(msgId)) { item = all[i]; break; }
  }
  if (!item) return { success: false, error: 'Pesan tidak ditemukan.' };
  /* Rantai induk (untuk balasan yang dibuka langsung). */
  var ancestors = [];
  var cur = item;
  var guard = 0;
  while (cur.parent_id && guard < 10) {
    var parent = null;
    for (i = 0; i < all.length; i++) {
      if (String(all[i].msg_id) === String(cur.parent_id)) { parent = all[i]; break; }
    }
    if (!parent) break;
    ancestors.unshift(parent);
    cur = parent;
    guard++;
  }
  var rootId = ancestors.length > 0 ? ancestors[0].msg_id : item.msg_id;
  var children = all.filter(function (m) {
    return String(m.parent_id) === String(rootId) || String(m.parent_id) === String(item.msg_id);
  });
  /* Hilangkan duplikat (bila item sendiri ikut terpilih) + urutkan lama ke baru. */
  var seen = {};
  children = children.filter(function (m) {
    if (seen[m.msg_id] || String(m.msg_id) === String(item.msg_id)) return false;
    seen[m.msg_id] = true;
    return true;
  });
  children.sort(function (a, b) {
    return String(a.received_at || '').localeCompare(String(b.received_at || ''));
  });
  return { success: true, item: item, ancestors: ancestors, children: children, rootId: rootId };
}

/* ------------------------------ baca / belum dibaca ------------------------------ */

/* POST action 'inbox_mark_read' / 'inbox_mark_unread'.
 * Hanya mengubah is_read — status Unreplied/Replied TIDAK disentuh
 * (perbaikan bug draft lama, lihat kepala file). */
function inboxMarkRead(msgId) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var res = DB_update(INBOX_SHEET, msgId, 'msg_id', { is_read: '1' });
  return res.success ? { success: true } : { success: false, error: 'Pesan tidak ditemukan.' };
}

function inboxMarkUnread(msgId) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var res = DB_update(INBOX_SHEET, msgId, 'msg_id', { is_read: '0' });
  return res.success ? { success: true } : { success: false, error: 'Pesan tidak ditemukan.' };
}

/* POST action 'inbox_mark_all_read'. Body: { session_token, brand? }. */
function inboxMarkAllRead(brand) {
  var all = inboxReadAll_();
  var count = 0;
  all.forEach(function (m) {
    if (brand && brand !== 'ALL' && String(m.brand_name) !== String(brand)) return;
    if (m.is_read) return;
    var res = DB_update(INBOX_SHEET, m.msg_id, 'msg_id', { is_read: '1' });
    if (res.success) count++;
  });
  return { success: true, marked: count };
}

/* ------------------------------ tulis (server-side) ------------------------------ */

/* Dipanggil social-sync (sync_inbox / fetch_thread) dengan secret.
 * Menggantikan syncInboxBatch_ lama untuk baris inbox: menyimpan kolom baru
 * (msg_type, parent_id, is_read, like_count, reply_count) dan, untuk baris
 * yang SUDAH ada, memperbarui hitungan dan mengisi parent/type yang kosong —
 * TANPA pernah menimpa status, reply_text, atau is_read. Server-side saja:
 * JANGAN masukkan ke allowlist gas-proxy. Bila GAS belum di-deploy,
 * social-sync jatuh kembali ke action lama 'sync_inbox_batch'. */
function inboxSyncBatch_(comments) {
var existing = {};
try {
  DB_getAll(INBOX_SHEET).forEach(function (m) { existing[String(m.msg_id)] = true; });
} catch (e) { existing = {}; }
var added = 0;
var updated = 0;
(comments || []).forEach(function (c) {
  if (!c.msg_id) return;
  if (!existing[String(c.msg_id)]) {
    var res = DB_insert(INBOX_SHEET, {
      msg_id: c.msg_id, brand_name: c.brand_name || '', platform: c.platform || '',
      post_id: c.post_id || '', post_title: c.post_title || '',
      sender_username: c.sender_username || '', comment_text: c.comment_text || '',
      received_at: c.received_at || '', status: 'Unreplied', reply_text: '',
      msg_type: c.msg_type || 'comment', parent_id: c.parent_id || '',
      is_read: '0', like_count: c.like_count || 0, reply_count: c.reply_count || 0,
      is_hidden: '0', is_deleted: '0', reported: '0', platform_reply_id: ''
    });
    if (res.success) { added++; existing[String(c.msg_id)] = true; }
    return;
  }
  var updates = {};
  if (c.like_count !== undefined && c.like_count !== null) updates.like_count = c.like_count;
  if (c.reply_count !== undefined && c.reply_count !== null) updates.reply_count = c.reply_count;
  if (c.parent_id) updates.parent_id = c.parent_id;
  if (c.msg_type) updates.msg_type = c.msg_type;
  if (Object.keys(updates).length === 0) return;
  var res2 = DB_update(INBOX_SHEET, c.msg_id, 'msg_id', updates);
  if (res2.success) updated++;
});
return { success: true, added: added, updated: updated };
}

/* Dipanggil social-sync SETELAH balasan terkirim ke platform (atau setelah
 * dicoba — lihat social-sync send_reply). Menyimpan balasan + menandai
 * dibaca. Server-side saja: JANGAN masukkan ke allowlist gas-proxy. */
function inboxSaveReply(msgId, replyText, platformReplyId) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var updates = { status: 'Replied', reply_text: replyText || '', is_read: '1' };
  if (platformReplyId) updates.platform_reply_id = platformReplyId;
  var res = DB_update(INBOX_SHEET, msgId, 'msg_id', updates);
  return res.success ? { success: true } : { success: false, error: 'Pesan tidak ditemukan.' };
}

/* Dipanggil social-sync SETELAH aksi moderasi ke platform (atau untuk
 * tanda lokal 'reported'). Body boleh berisi: liked, hidden, deleted,
 * reported (boolean/string). Hanya boleh yang diberikan yang diubah.
 * Server-side saja: JANGAN masukkan ke allowlist gas-proxy. */
function inboxModerate(msgId, body) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var b = body || {};
  var updates = {};
  /* 'liked' SENGAJA tidak disimpan sebagai kolom: like_count dari API yang
   * menjadi sumber kebenaran (lihat komentar di bawah). */
  if (b.hidden !== undefined) updates.is_hidden = b.hidden ? '1' : '0';
  if (b.deleted !== undefined) updates.is_deleted = b.deleted ? '1' : '0';
  if (b.reported !== undefined) updates.reported = b.reported ? '1' : '0';
  if (b.like_count !== undefined) updates.like_count = b.like_count;
  if (b.reply_count !== undefined) updates.reply_count = b.reply_count;
  if (Object.keys(updates).length === 0) {
    return { success: false, error: 'Tidak ada perubahan moderasi yang diberikan.' };
  }
  /* 'Suka' tidak disimpan sebagai kolom sendiri: like_count dari API yang
   * menjadi sumber kebenaran; social-sync mengirim like_count baru bila
   * API mengembalikannya (YouTube tidak mengembalikan hitungan baru —
   * frontend menaikkan hitungan lokal saja, lihat inbox.js). */
  var res = DB_update(INBOX_SHEET, msgId, 'msg_id', updates);
  return res.success ? { success: true } : { success: false, error: 'Pesan tidak ditemukan.' };
}

/* --------------------------- draf balasan AI ------------------------------ */

/* POST action 'inbox_ai_draft'. Body: { session_token, msgId, brand?,
 * tone?: 'ramah'|'profesional'|'santai' }.
 * Memakai ulang jalur Gemini + kuota Planz AI (AiAgent.gs) tanpa mengubah
 * file itu dan tanpa membuat percakapan AI_CONVERSATIONS. Satu draf =
 * 1 request kuota (sama seperti satu pesan Planz AI).
 * Kembalikan { success, draft, quota } atau { success:false, error }. */
function inboxAiDraft(body) {
  var b = body || {};
  if (typeof ai_usernameFromBody_ !== 'function' || typeof ai_checkAndConsumeQuota_ !== 'function'
    || typeof ai_callGemini_ !== 'function') {
    return { success: false, error: 'Planz AI belum aktif di server (AiAgent.gs belum ter-deploy).' };
  }
  var username = ai_usernameFromBody_(b);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  var msgId = String(b.msgId || b.msg_id || '').trim();
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var all = inboxReadAll_();
  var item = null;
  for (var i = 0; i < all.length; i++) {
    if (String(all[i].msg_id) === String(msgId)) { item = all[i]; break; }
  }
  if (!item) return { success: false, error: 'Pesan tidak ditemukan.' };
  /* Konteks percakapan: induk + balasan yang sudah ada + balasan kita. */
  var threadLines = [];
  if (item.parent_id) {
    for (var j = 0; j < all.length; j++) {
      if (String(all[j].msg_id) === String(item.parent_id)) {
        threadLines.push('Komentar induk oleh ' + all[j].sender_username + ': "' + all[j].comment_text + '"');
        break;
      }
    }
  }
  threadLines.push('Komentar oleh ' + item.sender_username + ' di ' + item.platform
    + ' (postingan: ' + (item.post_title || item.post_id || '-') + '): "' + item.comment_text + '"');
  if (item.reply_text) threadLines.push('Balasan kita sebelumnya: "' + item.reply_text + '"');
  var brand = String(b.brand || b.brand_name || item.brand_name || '').trim();
  var tone = String(b.tone || 'ramah').trim();
  var context = '';
  try {
    if (typeof ai_buildContext_ === 'function') context = ai_buildContext_(brand) || '';
  } catch (e) { context = ''; }
  var prompt = 'Kamu adalah social media specialist brand "' + (brand || 'ContentPlan')
    + '" yang membalas komentar audiens dengan nada ' + tone
    + ' dan tetap sopan. Buatkan SATU draf balasan singkat (maksimal 2 kalimat, '
    + ' maksimal 280 karakter) untuk percakapan berikut. Jangan sertakan penjelasan, '
    + ' jangan sertakan tanda kutip pembuka, jangan menawarkan hal di luar konteks.\n\n'
    + (context ? 'KONTEKS BRAND:\n' + context + '\n\n' : '')
    + 'PERCAKAPAN:\n' + threadLines.join('\n');
  var quota = ai_checkAndConsumeQuota_(username);
  if (!quota.allowed) {
    return { success: false, error: 'Kuota Planz AI habis (60 request per 24 jam). Coba lagi besok.', quota: quota };
  }
  var draft = null;
  try { draft = ai_callGemini_(prompt); } catch (e) { draft = null; }
  if (!draft) {
    return { success: false, error: 'Gagal membuat draf balasan (Gemini tidak menjawab). Kuota tetap terpakai 1 request.', quota: quota };
  }
  draft = String(draft).trim().replace(/^["']|["']$/g, '').trim();
  return { success: true, draft: draft, quota: quota };
}

