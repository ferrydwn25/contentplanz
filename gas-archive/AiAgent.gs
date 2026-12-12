/**
 * ============================================================================
 * AiAgent.gs — Planz AI (asisten chat AI ala Kala) — DRAFT REPO, BUKAN LIVE
 * ============================================================================
 * STATUS: DRAFT. Belum di-deploy ke Apps Script live "Contentplan".
 * JANGAN deploy file gas/ repo apa adanya tanpa membaca live dulu — ikuti
 * skill gas_live_deploy_verification: baca Code.gs / Config.gs / Database.gs
 * / BleamFeatures.gs / Auth.gs LIVE
 *
 * JALUR GEMINI (sama persis dengan caption AI yang sudah jalan):
 * - Kunci HANYA dari Script Properties GEMINI_API_KEY via getGeminiApiKey_()
 *   (Config.gs). Jangan tulis key di file ini, di Sheets, atau di repo.
 * - Model memakai variabel GEMINI_MODEL live apa adanya (repo: gemini-2.0-
 *   flash; live Monacruz dilaporkan memakai gemini-3.5-flash — NILAI LIVE
 *   yang menang; jangan hardcode model di sini).
 * - Endpoint: generativelanguage.googleapis.com/v1beta/models/<model>
 *   :generateContent — pola yang sama dengan generateAIContent() di
 *   BleamFeatures.gs. Bila key tidak ada / Gemini gagal, kembalikan error
 *   yang jujur — TIDAK ADA fallback template yang berpura-pura hasil AI.
 *
 * PENDEKATAN AGENT (dipilih karena paling kokoh dengan infra yang ada):
 * - BUKAN function-calling Gemini multi-putaran. SATU panggilan Gemini per
 *   pesan dengan prompt yang sudah berisi konteks data (Brand DNA,
 *   rencana terjadwal, ringkasan analitik, riwayat percakapan). Gemini
 *   menjawab JSON terstruktur {reply, tool, draft, ideas, query, plan}.
 * - Tool yang butuh data Sheets (analitik, planning, Brand DNA) dihitung
 *   DI GAS sebelum prompt dibuat — tidak butuh endpoint Vercel baru.
 * - Tool "find_reference" (Apify) TIDAK bisa jalan dari GAS (token Apify
 *   hanya ada di env Vercel). Gemini mengembalikan query, FRONTEND yang
 *   menjalankan pencarian lewat wiring Ideas & Trends yang sudah ada
 *   (public/js/ideas.js: isi #ideas-query lalu searchIdeas()).
 * - Tool "draft_post": draf dikembalikan sebagai data terstruktur; frontend
 *   menawarkan "Simpan sebagai draf" (apiPost save_composer_post yang sudah
 *   ada) atau "Buka di Buat Post" (isi field composer).
 *
 * ROUTE CASES — tempel ke routePostAction_() di Code.gs LIVE (lihat
 * DEPLOY-NOTES.md; JANGAN edit Code.gs repo — repo Code.gs berstatus DRAFT
 * vs live dan live tidak mengembalikan dual bootstrap keys yang sama):
 *   case 'ai_chat': return aiChat(body);
 *   case 'ai_improve': return aiImproveWriting(body);
 *   case 'ai_list_conversations': return aiListConversations(body);
 *   case 'ai_get_conversation': return aiGetConversation(body);
 *   case 'ai_delete_conversation': return aiDeleteConversation(body);
 *
 * TAB SHEETS BARU (tidak bentrok dengan 18 tab live per 3 Des 2026:
 * Sheet1 + SETTINGS, ACCOUNTS, CONTENTS, CONTENT_METRICS, ACCOUNT_METRICS,
 * CAMPAIGNS, MEDIA_LIBRARY, IMPORT_LOG, ACTIVITY_LOG, NOTIFICATIONS,
 * SCHEDULE_SLOTS, BRAND_CONTEXT, OAUTH_CONNECTIONS, UNIFIED_INBOX, USERS,
 * SESSIONS, FEED_LAYOUT — dan PROJECT_TASKS/PROJECT_COMMENTS milik Kanban
 * yang tertunda):
 *   AI_CONVERSATIONS, AI_MESSAGES, AI_QUOTA
 * Dibuat sekali via setupAiTabs() (idempotent). aiChat juga memastikan
 * tab ada sebelum menulis, jadi chat tetap jalan walau setup belum jalan.
 *
 * KUOTA (ala Kala: 60 request / 24 jam): dihitung per username (diambil
 * server-side dari session_token via authValidateSession — frontend TIDAK
 * mengirim username). ai_chat dan ai_improve sama-sama memakai kuota.
 * Jendela rolling 24 jam per baris AI_QUOTA (window_start + count).
 * ============================================================================
 */

var AI_QUOTA_LIMIT = 60;
var AI_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

var AI_SHEETS = {
  conversations: 'AI_CONVERSATIONS',
  messages: 'AI_MESSAGES',
  quota: 'AI_QUOTA'
};

var AI_SHEET_HEADERS = {
  AI_CONVERSATIONS: ['conversation_id', 'username', 'brand_name', 'title', 'created_at', 'updated_at'],
  AI_MESSAGES: ['message_id', 'conversation_id', 'role', 'content', 'tool', 'tool_data', 'created_at'],
  AI_QUOTA: ['username', 'window_start', 'request_count', 'updated_at']
};

/* --------------------------- setup (jalankan sekali) --------------------------- */

/* Buat 3 tab AI bila belum ada; tidak menimpa data. Idempotent. */
function setupAiTabs() {
  var created = [];
  Object.keys(AI_SHEETS).forEach(function (key) {
    var name = AI_SHEETS[key];
    if (typeof ensureSheetExists === 'function') {
      ensureSheetExists(name, AI_SHEET_HEADERS[name]);
    } else {
      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var sh = ss.getSheetByName(name);
      if (!sh) {
        sh = ss.insertSheet(name);
        sh.getRange(1, 1, 1, AI_SHEET_HEADERS[name].length).setValues([AI_SHEET_HEADERS[name]]);
        sh.setFrozenRows(1);
      }
    }
    created.push(name);
  });
  return { success: true, message: 'Tab AI siap: ' + created.join(', ') };
}

/* --------------------------- helper internal ------------------------------ */

/* Username pemilik session_token — server-side, jangan percaya body. */
function ai_usernameFromBody_(body) {
  try {
    if (typeof authValidateSession === 'function') {
      var v = authValidateSession((body && body.session_token) || '');
      if (v && v.valid && v.username) return String(v.username);
    }
  } catch (e) { /* jatuh ke bawah */ }
  return '';
}

function ai_nowIso_() { return new Date().toISOString(); }

/* Pastikan tab AI ada (dipanggil tiap aiChat/aiImprove — murah, idempotent). */
function ai_ensureTabs_() {
  try {
    Object.keys(AI_SHEETS).forEach(function (key) {
      var name = AI_SHEETS[key];
      if (typeof ensureSheetExists === 'function') ensureSheetExists(name, AI_SHEET_HEADERS[name]);
    });
  } catch (e) { /* setupAiTabs() manual tetap jadi jalan keluar */ }
}

function ai_uuid_() {
  try { return generateUUID(); } catch (e) { return 'ai-' + new Date().getTime() + '-' + Math.floor(Math.random() * 1e9); }
}

/* ------------------------------ kuota ------------------------------ */

/* Cek + catat 1 pemakaian. Kembalikan { allowed, used, remaining, limit }.
 * Jendela rolling: bila window_start sudah > 24 jam lalu, reset. */
function ai_checkAndConsumeQuota_(username) {
  ai_ensureTabs_();
  var rows = [];
  try { rows = DB_getAll(AI_SHEETS.quota); } catch (e) { rows = []; }
  var now = new Date().getTime();
  var row = null;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].username) === String(username)) { row = rows[i]; break; }
  }
  if (!row) {
    try { DB_insert(AI_SHEETS.quota, { username: username, window_start: ai_nowIso_(), request_count: 1, updated_at: ai_nowIso_() }); } catch (e) {}
    return { allowed: true, used: 1, remaining: AI_QUOTA_LIMIT - 1, limit: AI_QUOTA_LIMIT };
  }
  var start = new Date(row.window_start).getTime();
  if (isNaN(start) || (now - start) >= AI_QUOTA_WINDOW_MS) {
    try { DB_update(AI_SHEETS.quota, username, 'username', { window_start: ai_nowIso_(), request_count: 1, updated_at: ai_nowIso_() }); } catch (e) {}
    return { allowed: true, used: 1, remaining: AI_QUOTA_LIMIT - 1, limit: AI_QUOTA_LIMIT };
  }
  var used = Number(row.request_count || 0);
  if (used >= AI_QUOTA_LIMIT) {
    return { allowed: false, used: used, remaining: 0, limit: AI_QUOTA_LIMIT };
  }
  try { DB_update(AI_SHEETS.quota, username, 'username', { request_count: used + 1, updated_at: ai_nowIso_() }); } catch (e) {}
  return { allowed: true, used: used + 1, remaining: AI_QUOTA_LIMIT - (used + 1), limit: AI_QUOTA_LIMIT };
}

/* Sisa kuota tanpa memakan jatah (untuk header chat). */
function ai_quotaStatus_(username) {
  var rows = [];
  try { rows = DB_getAll(AI_SHEETS.quota); } catch (e) { rows = []; }
  var now = new Date().getTime();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].username) === String(username)) {
      var start = new Date(rows[i].window_start).getTime();
      if (isNaN(start) || (now - start) >= AI_QUOTA_WINDOW_MS) {
        return { used: 0, remaining: AI_QUOTA_LIMIT, limit: AI_QUOTA_LIMIT };
      }
      var used = Number(rows[i].request_count || 0);
      return { used: used, remaining: Math.max(0, AI_QUOTA_LIMIT - used), limit: AI_QUOTA_LIMIT };
    }
  }
  return { used: 0, remaining: AI_QUOTA_LIMIT, limit: AI_QUOTA_LIMIT };
}

/* --------------------------- panggilan Gemini --------------------------- */

/* Satu-satunya jalur Gemini di file ini — pola generateAIContent().
 * Kembalikan teks jawaban, atau null bila key kosong / panggilan gagal. */
function ai_callGemini_(prompt) {
  var apiKey = '';
  try { apiKey = getGeminiApiKey_(); } catch (e) { apiKey = ''; }
  if (!apiKey) return null;
  var model = 'gemini-2.0-flash';
  try { if (typeof GEMINI_MODEL === 'string' && GEMINI_MODEL) model = GEMINI_MODEL; } catch (e) {}
  try {
    var resp = UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + apiKey,
      {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7 }
        }),
        muteHttpExceptions: true
      });
    var data = JSON.parse(resp.getContentText());
    var text = data && data.candidates && data.candidates[0]
      && data.candidates[0].content && data.candidates[0].content.parts
      && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
    return text || null;
  } catch (e) {
    console.error('ai_callGemini_ gagal: ' + e.message);
    return null;
  }
}

/* Ambil objek JSON pertama dari jawaban Gemini (toleran terhadap teks
 * pembuka/penutup di luar JSON). Kembalikan null bila tidak ada JSON. */
function ai_parseJsonReply_(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { /* lanjut cari substring */ }
  var start = text.indexOf('{');
  var end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.substring(start, end + 1)); } catch (e2) { return null; }
}

/* --------------------------- konteks data (server) --------------------------- */

/* Ringkasan Brand DNA + rencana terjadwal + analitik untuk disuntik ke
 * prompt. Semua best-effort: kegagalan satu sumber tidak menggagalkan chat. */
function ai_buildContext_(brand) {
  var parts = [];
  /* Brand DNA (BRAND_CONTEXT). */
  try {
    if (typeof getBrandContext === 'function') {
      var ctx = brand ? getBrandContext(brand) : null;
      if (ctx) {
        parts.push('BRAND DNA — brand: ' + (ctx.brand_name || brand)
          + '; niche: ' + (ctx.niche || '-') + '; audiens: ' + (ctx.target_audience || '-')
          + '; tone: ' + (ctx.tone_of_voice || '-') + '; hook/produk: ' + (ctx.product_or_core_hook || '-')
          + '; guidelines: ' + (ctx.guidelines || '-') + '; gaya narasi: ' + (ctx.narrative_style || '-')
          + '; rumus hook: ' + (ctx.hook_formulas || '-') + '; pola yang dipelajari: ' + (ctx.learned_patterns || '-'));
      } else {
        parts.push('BRAND DNA — belum ada data Brand DNA untuk brand "' + (brand || 'ALL') + '".');
      }
    }
  } catch (e) {}
  /* Rencana terjadwal 14 hari ke depan (CONTENTS + SCHEDULE_SLOTS). */
  try {
    var contents = DB_getAll((typeof SHEET_NAMES !== 'undefined' && SHEET_NAMES.contents) ? SHEET_NAMES.contents : 'CONTENTS');
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var upcoming = [];
    contents.forEach(function (c) {
      if (brand && String(c.brand_name) !== String(brand)) return;
      if (!c.scheduled_date) return;
      var d = new Date(c.scheduled_date);
      if (isNaN(d.getTime())) return;
      var diffDays = Math.round((d.getTime() - today.getTime()) / 86400000);
      if (diffDays < 0 || diffDays > 14) return;
      upcoming.push((c.scheduled_date || '') + ' ' + (c.scheduled_time || '') + ' [' + (c.platform || '') + '] '
        + (c.content_title || '(tanpa judul)') + ' — ' + (c.content_status || ''));
    });
    upcoming.sort();
    parts.push('RENCANA 14 HARI KE DEPAN (' + upcoming.length + ' post):\n' + (upcoming.slice(0, 15).join('\n') || '(belum ada post terjadwal)'));
  } catch (e) {}
  /* Analitik (CONTENT_METRICS via analyzeContentPerformance bila ada). */
  try {
    if (typeof analyzeContentPerformance === 'function') {
      var a = analyzeContentPerformance(brand || '');
      if (a && a.success) {
        parts.push('ANALITIK — total views: ' + a.totalViews + '; likes: ' + a.totalLikes
          + '; komentar: ' + a.totalComments + '; shares: ' + a.totalShares
          + '; engagement rate: ' + a.engagementRate + '%.');
      }
    }
  } catch (e) {}
  return parts.join('\n\n');
}

/* ------------------------------ ai_chat ------------------------------ */

/* POST action 'ai_chat'. Body: { session_token, conversationId?,
 * message, brand? }. Mengembalikan balasan + tool terstruktur + kuota. */
function aiChat(body) {
  var username = ai_usernameFromBody_(body);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  var message = String((body && body.message) || '').trim();
  if (!message) return { success: false, error: 'Pesan tidak boleh kosong.' };
  if (message.length > 4000) return { success: false, error: 'Pesan terlalu panjang (maks. 4000 karakter).' };
  var brand = String((body && (body.brand || body.brand_name)) || '').trim();
  var conversationId = String((body && (body.conversationId || body.conversation_id)) || '').trim() || ai_uuid_();

var quota = ai_checkAndConsumeQuota_(username);
if (!quota.allowed) {
  return { success: false, error: 'Kuota Planz AI habis (60 request per 24 jam). Coba lagi besok.', quota: quota };
}

ai_ensureTabs_();
/* Percakapan: buat bila baru. */
var conv = null;
try { conv = DB_getById(AI_SHEETS.conversations, conversationId, 'conversation_id'); } catch (e) {}
if (!conv) {
  var title = message.length > 60 ? message.substring(0, 60) + '…' : message;
  try {
    DB_insert(AI_SHEETS.conversations, {
      conversation_id: conversationId, username: username, brand_name: brand,
      title: title, created_at: ai_nowIso_(), updated_at: ai_nowIso_()
    });
  } catch (e) {}
} else if (String(conv.username) !== String(username)) {
  return { success: false, error: 'Percakapan ini milik pengguna lain.', quota: quota };
}
/* Simpan pesan pengguna. */
try {
  DB_insert(AI_SHEETS.messages, {
    message_id: ai_uuid_(), conversation_id: conversationId, role: 'user',
    content: message, tool: '', tool_data: '', created_at: ai_nowIso_()
  });
} catch (e) {}

/* Riwayat (8 pesan terakhir untuk konteks). */
var historyLines = [];
try {
  var allMsgs = DB_getAll(AI_SHEETS.messages).filter(function (m) {
    return String(m.conversation_id) === String(conversationId);
  });
  allMsgs.slice(-8).forEach(function (m) {
    historyLines.push((m.role === 'user' ? 'Pengguna' : 'Planz AI') + ': ' + String(m.content || '').substring(0, 800));
  });
} catch (e) {}

var context = ai_buildContext_(brand);
var prompt = 'Kamu adalah Planz AI, asisten konten di dalam aplikasi ContentPlanz. '
  + 'Jawab dalam Bahasa Indonesia yang natural dan ringkas. Brand aktif: ' + (brand || 'semua brand') + '.\n\n'
  + 'KONTEKS DATA PENGGUNA (pakai angka/fakta ini bila relevan; jangan mengarang angka lain):\n' + context + '\n\n'
  + 'RIWAYAT PERCAKAPAN:\n' + (historyLines.join('\n') || '(percakapan baru)') + '\n\n'
  + 'PESAN TERBARU PENGGUNA: ' + message + '\n\n'
  + 'TUGAS: jawab pesan di atas, dan tentukan SATU tool yang paling cocok:\n'
  + '- "draft_post": pengguna minta dibuatkan draf postingan. Isi "draft": {title, caption, platform (Instagram/TikTok/YouTube/Threads/Facebook), pillar}.\n'
  + '- "content_ideas": pengguna minta ide konten. Isi "ideas": array 5-8 string judul/ide.\n'
  + '- "write_caption": pengguna minta caption. Tulis caption lengkap di "reply".\n'
  + '- "write_script": pengguna minta skrip/naskah video. Tulis skrip lengkap di "reply".\n'
  + '- "find_reference": pengguna minta referensi/tren contoh. Isi "query": kata kunci pencarian (Bahasa Indonesia/Inggris, singkat). Balasan "reply" menjelaskan apa yang akan dicari.\n'
  + '- "explain_analytics": pengguna minta penjelasan analitik. Jelaskan angka di KONTEKS DATA di "reply" dengan bahasa sederhana + 2-3 saran konkret.\n'
  + '- "content_plan": pengguna minta content plan. Isi "plan": array 7 item {day, platform, title, caption_hint}.\n'
  + '- null: obrolan biasa / pertanyaan lain. Jawab langsung di "reply".\n'
  + 'ATURAN: jawab HANYA dengan satu objek JSON valid, tanpa teks di luar JSON, dengan kunci: '
  + '{"reply": "...", "tool": null | "draft_post" | "content_ideas" | "write_caption" | "write_script" | "find_reference" | "explain_analytics" | "content_plan", '
  + '"draft": null | {...}, "ideas": null | [...], "query": null | "...", "plan": null | [...]}.'
  + 'Jangan mengarang angka performa, tanggal posting, atau akun referensi spesifik.';

var raw = ai_callGemini_(prompt);
if (!raw) {
  return { success: false, error: 'AI belum tersedia — periksa GEMINI_API_KEY di Script Properties atau coba lagi sebentar lagi.', quota: quota, conversationId: conversationId };
}
var parsed = ai_parseJsonReply_(raw);
var reply = parsed && parsed.reply ? String(parsed.reply) : raw;
var tool = parsed && parsed.tool ? String(parsed.tool) : null;
var allowedTools = ['draft_post', 'content_ideas', 'write_caption', 'write_script', 'find_reference', 'explain_analytics', 'content_plan'];
if (allowedTools.indexOf(tool) < 0) tool = null;
var toolData = {};
if (tool === 'draft_post' && parsed.draft) toolData.draft = parsed.draft;
if (tool === 'content_ideas' && parsed.ideas) toolData.ideas = parsed.ideas;
if (tool === 'find_reference' && parsed.query) toolData.query = parsed.query;
if (tool === 'content_plan' && parsed.plan) toolData.plan = parsed.plan;

/* Simpan balasan asisten + update waktu percakapan. */
try {
  DB_insert(AI_SHEETS.messages, {
    message_id: ai_uuid_(), conversation_id: conversationId, role: 'assistant',
    content: reply, tool: tool || '', tool_data: JSON.stringify(toolData), created_at: ai_nowIso_()
  });
} catch (e) {}
try { DB_update(AI_SHEETS.conversations, conversationId, 'conversation_id', { updated_at: ai_nowIso_() }); } catch (e) {}

var out = { success: true, conversationId: conversationId, reply: reply, tool: tool, quota: quota };
if (toolData.draft) out.draft = toolData.draft;
if (toolData.ideas) out.ideas = toolData.ideas;
if (toolData.query) out.query = toolData.query;
if (toolData.plan) out.plan = toolData.plan;
return out;
}

/* --------------------------- ai_improve (Compose) ------------------------- */

/* POST action 'ai_improve'. Body: { session_token, text, mode, customInstruction?, brand? }.
 * mode: shorter | longer | formal | casual | engaging | custom. */
function aiImproveWriting(body) {
  var username = ai_usernameFromBody_(body);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  var text = String((body && body.text) || '').trim();
  if (!text) return { success: false, error: 'Teks caption masih kosong.' };
  if (text.length > 4000) return { success: false, error: 'Teks terlalu panjang (maks. 4000 karakter).' };
  var mode = String((body && body.mode) || 'engaging');
  var custom = String((body && (body.customInstruction || body.custom_instruction)) || '').trim();
  var brand = String((body && (body.brand || body.brand_name)) || '').trim();

var quota = ai_checkAndConsumeQuota_(username);
if (!quota.allowed) {
  return { success: false, error: 'Kuota Planz AI habis (60 request per 24 jam). Coba lagi besok.', quota: quota };
}

var modeInstr = {
  shorter: 'Buat lebih singkat dan padat, tanpa menghilangkan pesan utama.',
  longer: 'Buat lebih panjang dan kaya detail, tetap enak dibaca.',
  formal: 'Buat lebih formal dan profesional.',
  casual: 'Buat lebih santai dan akrab, seperti ngobrol dengan teman.',
  engaging: 'Buat lebih menarik dan memancing interaksi (pertanyaan/ajakan).',
  custom: custom ? ('Ikuti instruksi ini: ' + custom) : 'Perbaiki tulisan ini agar lebih baik.'
};
var instruction = modeInstr[mode] || modeInstr.engaging;
var dnaline = '';
try {
  if (brand && typeof getBrandContext === 'function') {
    var ctx = getBrandContext(brand);
    if (ctx) dnaline = ' Tone brand: ' + (ctx.tone_of_voice || '-') + '. Audiens: ' + (ctx.target_audience || '-') + '.';
  }
} catch (e) {}
var prompt = 'Kamu membantu menulis caption media sosial dalam Bahasa Indonesia.'
  + dnaline + ' ' + instruction + '\n\nTeks asli:\n' + text
  + '\n\nJawab HANYA dengan teks hasil perbaikan, tanpa penjelasan tambahan, tanpa tanda kutip pembungkus.';

var improved = ai_callGemini_(prompt);
if (!improved) {
  return { success: false, error: 'AI belum tersedia — periksa GEMINI_API_KEY di Script Properties atau coba lagi sebentar lagi.', quota: quota };
}
return { success: true, text: improved.trim(), quota: quota };
}

/* --------------------------- riwayat percakapan --------------------------- */

/* POST action 'ai_list_conversations'. Kembalikan 30 percakapan terakhir milik user. */
function aiListConversations(body) {
  var username = ai_usernameFromBody_(body);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  ai_ensureTabs_();
  var rows = [];
  try { rows = DB_getAll(AI_SHEETS.conversations); } catch (e) { rows = []; }
  var mine = rows.filter(function (r) { return String(r.username) === String(username); });
  mine.sort(function (a, b) { return String(b.updated_at || '') < String(a.updated_at || '') ? -1 : 1; });
  return {
    success: true,
    conversations: mine.slice(0, 30).map(function (r) {
      return { conversationId: r.conversation_id, title: r.title || '(tanpa judul)', brand: r.brand_name || '', updatedAt: r.updated_at || '' };
    }),
    quota: ai_quotaStatus_(username)
  };
}

/* POST action 'ai_get_conversation'. Body: { session_token, conversationId }. */
function aiGetConversation(body) {
  var username = ai_usernameFromBody_(body);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  var conversationId = String((body && (body.conversationId || body.conversation_id)) || '').trim();
  if (!conversationId) return { success: false, error: 'conversationId wajib diisi.' };
  var conv = null;
  try { conv = DB_getById(AI_SHEETS.conversations, conversationId, 'conversation_id'); } catch (e) {}
  if (!conv) return { success: false, error: 'Percakapan tidak ditemukan.' };
  if (String(conv.username) !== String(username)) return { success: false, error: 'Percakapan ini milik pengguna lain.' };
  var msgs = [];
  try {
    msgs = DB_getAll(AI_SHEETS.messages).filter(function (m) {
      return String(m.conversation_id) === String(conversationId);
    });
  } catch (e) {}
  return {
    success: true,
    conversationId: conversationId,
    title: conv.title || '',
    messages: msgs.map(function (m) {
      var td = null;
      try { td = m.tool_data ? JSON.parse(m.tool_data) : null; } catch (e) { td = null; }
      return { role: m.role, content: m.content || '', tool: m.tool || '', toolData: td, createdAt: m.created_at || '' };
    }),
    quota: ai_quotaStatus_(username)
  };
}

/* POST action 'ai_delete_conversation'. Hapus percakapan + semua pesannya. */
function aiDeleteConversation(body) {
  var username = ai_usernameFromBody_(body);
  if (!username) return { success: false, error: 'Sesi tidak valid. Silakan login lagi.' };
  var conversationId = String((body && (body.conversationId || body.conversation_id)) || '').trim();
  if (!conversationId) return { success: false, error: 'conversationId wajib diisi.' };
  var conv = null;
  try { conv = DB_getById(AI_SHEETS.conversations, conversationId, 'conversation_id'); } catch (e) {}
  if (!conv) return { success: false, error: 'Percakapan tidak ditemukan.' };
  if (String(conv.username) !== String(username)) return { success: false, error: 'Percakapan ini milik pengguna lain.' };
  try {
    var msgs = DB_getAll(AI_SHEETS.messages).filter(function (m) {
      return String(m.conversation_id) === String(conversationId);
    });
    msgs.forEach(function (m) {
      try { DB_delete(AI_SHEETS.messages, m.message_id, 'message_id'); } catch (e) {}
    });
  } catch (e) {}
  try { DB_delete(AI_SHEETS.conversations, conversationId, 'conversation_id'); } catch (e) {}
  return { success: true, deleted: true };
}

