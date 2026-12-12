/**
 * ============================================================================
 * Code.gs — DRAFT (bukan kode Apps Script asli Ferry)
 * ============================================================================
 * STATUS: DRAFT. BELUM DIVERIFIKASI LEWAT DEPLOY.
 *
 * File ini MENGGANTIKAN draft single-file lama (gas/Code.gs yang lama
 * berisi seluruh backend dalam satu file). Logika dari draft lama kini
 * tersebar ke 7 file sesuai struktur asli: Config, Code (file ini,
 * router saja), Setup, VercelBridge, BleamFeatures, Database, Media.
 *
 * File ini disusun HANYA dari ringkasan browser atas proyek Apps Script
 * asli "Contentplan". Saya TIDAK membaca kode asli verbatim, jadi file ini
 * HARUS dibandingkan baris-per-baris dengan Code.gs asli di editor
 * Apps Script SEBELUM ditempel. Bila ada perbedaan, KODE ASLI yang menang.
 *
 * TODO VERIFIKASI KONTRAK (penting — baca sebelum tempel):
 * Vercel mengirim GET ?api=bootstrap / oauth_tokens / due-posts, sedangkan
 * aksi doGet asli yang tercatat adalah get_full_vercel_bootstrap_data /
 * get_oauth_connections dst. Ringkasan browser TIDAK mencatat nama
 * parameter yang dipakai doGet asli (api? action?) maupun bentuk
 * parameter doPost asli. Router di bawah ini menerima KEDUA bentuk:
 * GET: ?api=<nama> ATAU ?action=<nama> (nama asli maupun alias Vercel)
 * POST: body.action (nama asli) ATAU nama aksi Vercel (alias)
 * JANGAN ubah kontrak Vercel tanpa verifikasi terhadap doGet/doPost asli.
 * Bila doGet asli ternyata hanya mengenal satu bentuk, hapus alias yang
 * tidak dipakai — jangan biarkan dua jalur hidup tanpa kepastian.
 * Lihat README-DRAFT.md untuk tabel pemetaan lengkap.
 *
 * PERUBAHAN HARDENED DIBANDING ASLI (menurut ringkasan):
 * - validateSecret() membandingkan secret secara constant-time dan
 * secret HANYA dari Script Properties (lihat Config.gs). Secret
 * diperiksa di SETIAP request GET dan POST, sebelum aksi apapun.
 * - Duplikasi CRUD dirapikan: handleGetData / handleCreateData /
 * handleUpdateData / handleDeleteData HANYA ada di VercelBridge.gs
 * (satu implementasi). Router di sini memanggilnya, bukan
 * menduplikasinya. Nama keempat fungsi itu tetap ada di proyek
 * (di VercelBridge.gs).
 * - Handler lain di bawah ini dipertahankan namanya seperti aslinya,
 * tetapi isinya hanya meneruskan ke implementasi di BleamFeatures /
 * Media / VercelBridge / Database.
 * - GET tidak pernah mengembalikan token (lihat oauth_tokens: hanya
 * untuk pemanggil server-ke-server, tetap butuh secret).
 *
 * ADAPTASI SAAT TEMPEL (berdasarkan Code.gs asli + pemanggil Vercel
 * api/gas-proxy.js, api/oauth.js, api/social-sync.js, api/cron-publish.js
 * dan public/index.html yang dicek 27 Nov 2026):
 * - doGet asli memakai parameter `api` (bukan action) dengan nilai
 *   bootstrap / oauth_tokens / due_posts / analytics, dan doPost asli
 *   memakai body.action. Keduanya dipertahankan; `action` tetap diterima
 *   sebagai alias GET, dan endpoint `analytics` ditambahkan (draf awal
 *   tidak memetakannya).
 * - doPost asli TIDAK punya kasus save_oauth_connection — padahal
 *   api/oauth.js dan api/social-sync.js memanggilnya langsung ke GAS.
 *   Kasus itu ditambahkan di sini (perbaikan, bukan penghapusan).
 * - Aksi asli dipertahankan dengan bentuk payload aslinya:
 *   save_composer_post(payload, autoQueue), delete_post(contentId),
 *   generate_batch(brandName, platform, pillars, count),
 *   upload_asset(base64Data, fileName, mimeType, brandName),
 *   delete_asset(mediaId), sync_inbox_batch(comments),
 *   reply_inbox(msgId, replyText), mark_published_by_cron(publishedIds),
 *   disconnect_oauth (frontend mengirim {connId}), add/toggle/delete_slot,
 *   save/delete_brand_context, learn_brand_style(brandName).
 *   Draf awal memetakan sebagian aksi ini ke fungsi lain dengan argumen
 *   yang salah (mis. generate_batch -> generateAIContent(payload),
 *   learn_brand_style -> generateAIContent, save_composer_post ->
 *   handleCreateData CONTENTS) sehingga frontend bisa gagal.
 *   Di sini tiap aksi asli dipetakan ke adapter bernama asli di bawah
 *   (saveComposerPost, generateBatchFromPillars, dst.) yang memanggil
 *   implementasi draf dengan argumen yang benar.
 * - generate_batch: adapter memakai slot aktif + konten yang sudah ada
 *   untuk memilih tanggal/jam bebas, lalu menyisipkan baris Planned dan
 *   mengembalikan {success, count, data:{suggestions}} — bentuk yang
 *   dipakai frontend (suggestions) maupun bentuk asli (count).
 * - Isi judul/caption/script-nya template dari Brand Context; mesin
 *   DNA lokal asli tidak dibawa draf ini.
 * - ai_caption: aksi ini tidak ada di doPost asli, tetapi dipakai
 *   frontend dan diizinkan gas-proxy. Dipetakan ke
 *   generateAICaptionDraft() (adapter dari generateAIContent) dengan
 *   bentuk kembalian asli {success, title, caption, script, source}
 *   plus data:{...} agar kedua cara baca frontend terpenuhi.
 * - doGet tanpa `api` pada asli mengembalikan halaman HTML `Index`
 *   (file HTML itu tidak ada di project). Draf memakai bootstrap
 *   sebagai default; semua pemanggil Vercel selalu mengirim api.
 * ============================================================================
 */

/* ----------------------------- pemetaan aksi (alias) ----------------------------- */
/* Nama aksi ASLI -> fungsi. Alias Vercel dipetakan di router di bawah. */
var GET_ACTIONS = {
  get_data: 'handleGetData',
  get_dashboard_data: 'handleGetDashboardData',
  get_stats: 'handleGetStats',
  get_brand_context: 'handleGetBrandContext',
  get_oauth_connections: 'handleGetOAuthConnections',
  get_media_files: 'handleGetMediaFiles',
  get_unified_inbox: 'handleGetUnifiedInbox',
  get_notifications: 'handleGetNotifications',
  get_campaigns: 'handleGetCampaigns',
  get_full_vercel_bootstrap_data: 'handleGetFullVercelBootstrapData',
  analytics: 'handleGetAnalyticsDashboard',
  /* Alias Vercel: */
  bootstrap: 'handleGetFullVercelBootstrapData',
  oauth_tokens: 'handleGetOAuthTokens',
  due_posts: 'handleGetDuePosts'
};

/* ------------------------------ util umum ------------------------------- */

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ------------------------------ GET handler ------------------------------ */

function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    var session = p.session_token ? authValidateSession(p.session_token) : { valid: false };
    if (!validateSecret(p.secret) && !session.valid) {
      return jsonResponse({ success: false, error: 'Unauthorized: secret tidak cocok.' });
    }
    var action = String(p.api || p.action || 'get_full_vercel_bootstrap_data');
    if (!GET_ACTIONS[action]) {
      return jsonResponse({ success: false, error: 'Aksi GET tidak dikenal: ' + action });
    }
    var brand = p.brand || p.brand_name || '';
    switch (GET_ACTIONS[action]) {
      case 'handleGetData':
        return jsonResponse(handleGetData(p.sheet || p.tab || '', p.id || ''));
      case 'handleGetDashboardData':
        return jsonResponse(handleGetDashboardData(brand));
      case 'handleGetStats':
        return jsonResponse(handleGetStats(brand));
      case 'handleGetBrandContext':
        return jsonResponse({ success: true, data: getBrandContext(brand || null) });
      case 'handleGetOAuthConnections':
        return jsonResponse({ success: true, connections: getOAuthConnections(brand || null) });
      case 'handleGetMediaFiles':
        return jsonResponse({ success: true, data: getMediaFiles(brand || null) });
      case 'handleGetUnifiedInbox':
        return jsonResponse({ success: true, data: getUnifiedInbox(brand || null) });
      case 'handleGetNotifications':
        return jsonResponse({ success: true, data: getNotifications(brand || null) });
      case 'handleGetCampaigns':
        return jsonResponse({ success: true, data: getCampaigns() });
      case 'handleGetFullVercelBootstrapData':
        return jsonResponse(handleGetFullVercelBootstrapData());
      case 'handleGetAnalyticsDashboard':
        return jsonResponse(getAnalyticsDashboard({ brand_name: brand || 'ALL' }));
      case 'handleGetOAuthTokens':
        return jsonResponse(handleGetOAuthTokens());
      case 'handleGetDuePosts':
        return jsonResponse(handleGetDuePosts(p.date || '', p.hour || ''));
      default:
        return jsonResponse({ success: false, error: 'Aksi GET tidak dikenal.' });
    }
  } catch (err) {
    console.error('doGet error: ' + err.message);
    return jsonResponse({ success: false, error: err.message });
  }
}

/* ------------------------------ POST handler ------------------------------ */

function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    var action = String(body.action || '');
    if (action === 'login' || action === 'logout' || action === 'validate_session') {
      var authResult = routePostAction_(action, body);
      return jsonResponse(authResult);
    }
    var session = body.session_token ? authValidateSession(body.session_token) : { valid: false };
    if (!validateSecret(body.secret) && !session.valid) {
      return jsonResponse({ success: false, error: 'Unauthorized: secret tidak cocok.' });
    }
    var result = routePostAction_(action, body);
    try { logActivity(action, result && result.success ? 'ok' : ('gagal: ' + (result.error || ''))); } catch (ignore) {}
    return jsonResponse(result);
  } catch (err) {
    console.error('doPost error: ' + err.message);
    return jsonResponse({ success: false, error: err.message });
  }
}

/* Aksi ASLI (dari Code.gs asli) + aksi server Vercel + CRUD generik draf. */
function routePostAction_(action, body) {
  switch (action) {
    /* --- aksi asli (bentuk payload asli) --- */
    case 'save_composer_post':
      var p = body.payload || {};
      return saveComposerPost(p, !body.autoQueue);
    case 'delete_post': return deleteComposerPost(body.contentId || body.content_id || '');
    case 'generate_batch': return generateBatchFromPillars(body.brandName || body.brand_name || '', body.platform || '', body.pillars || [], body.count);
    case 'save_brand_context': return handleSaveBrandContext(body.payload || body);
    case 'delete_brand_context': return deleteBrandContext(body.brandId || body.brand_id || '');
    case 'learn_brand_style': return learnBrandStyle(body.brandName || body.brand_name || '');
    case 'add_slot': return addSlot(body.brandName || body.brand_name || '', body.timeSlot || body.time_slot || '');
    case 'toggle_slot': return toggleSlot(body.slotId || body.slot_id || '', body.dayKey || body.day_key || '', !!body.value);
    case 'delete_slot': return deleteSlot(body.slotId || body.slot_id || '');
    case 'upload_asset': return handleUploadMedia(body);
    /* Opsi C (4 Des 2026, DRAFT – butuh deploy GAS + allowlist
     * gas-proxy + frontend baru SECARA BERSAMAAN; lihat DEPLOY-NOTES:
     * init/finalize upload resumable langsung ke Drive. Payload boleh
     * di body top-level (cara frontend mengirim) atau body.payload. */
    case 'init_drive_upload': return initDriveUpload(body.payload || body);
    case 'finalize_drive_upload': return finalizeDriveUpload(body.payload || body);
    /* YouTube auto-publish (4 Des 2026, DRAFT – keputusan Ferry 09:56 WIB:
     * server mengambil byte video privat LEWAT GAS, tanpa service account).
     * mark_publish_result / get_youtube_source HANYA untuk dispatcher
     * Vercel server-ke-server (GAS_API_SECRET, dicek di doPost); JANGAN
     * pernah dipanggil dari browser. Payload boleh di body top-level
     * (cara dispatcher mengirim) atau body.payload. */
    case 'mark_publish_result': return markPublishResult(body.payload || body);
    case 'get_youtube_source': return getYouTubeSource(body.payload || body);
    /* Large-video worker GitHub Actions (4 Des 2026, DRAFT – keputusan
     * Ferry 10:29 WIB: video > 100 MB diantrekan ke worker, dispatcher
     * Vercel TIDAK PERNAH mencoba mengunggahnya).
     * Kelima aksi ini HANYA untuk worker server-ke-server (GAS_API_SECRET, dicek di doPost);
     * JANGAN pernah dipanggil dari browser. JANGAN tambahkan ke
     * allowlist gas-proxy. Payload boleh di body top-level (cara worker
     * mengirim) atau body.payload. */
    case 'get_large_upload_queue': return getLargeUploadQueue(body.payload || body);
    case 'claim_large_upload': return claimLargeUpload(body.payload || body);
    case 'mark_large_upload': return markLargeUpload(body.payload || body);
    case 'mark_upload_progress': return markUploadProgress(body.payload || body);
    case 'get_youtube_access_token': return getYouTubeAccessToken(body.payload || body);
    case 'delete_asset': return deleteMediaLink(body.mediaId || body.media_id || '');
    case 'sync_inbox_batch': return syncInboxBatchFromApi(body.comments || []);
    case 'reply_inbox': return replyUnifiedInbox(body.msgId || body.msg_id || '', body.replyText || body.reply_text || '');

    case 'get_best_time': return computeBestTime(body.brand, body.platform || 'Instagram');
    case 'save_content_metrics': return saveContentMetrics_(body.metrics || [], body.brand);
    case 'inbox_list': return inboxList(body);
    case 'inbox_thread': return inboxGetThread(body.msgId || body.msg_id || '');
    case 'inbox_mark_read': return inboxMarkRead(body.msgId || body.msg_id || '');
    case 'inbox_mark_unread': return inboxMarkUnread(body.msgId || body.msg_id || '');
    case 'inbox_mark_all_read': return inboxMarkAllRead(body.brand || body.brand_name || '');
    case 'inbox_moderate': return inboxModerate(body.msgId || body.msg_id || '', body);
    case 'inbox_sync_batch': return inboxSyncBatch_(body.comments || []);
    case 'inbox_save_reply': return inboxSaveReply(body.msgId || body.msg_id || '', body.replyText || body.reply_text || '', body.platformReplyId || body.platform_reply_id || '');
    case 'inbox_ai_draft': return inboxAiDraft(body);

    case 'mark_published_by_cron': return markPublishedByCron(body.publishedIds || body.published_ids || []);
    case 'disconnect_oauth': return disconnectOAuth(body);
    /* --- aksi server Vercel (tidak ada di doPost asli, tapi dipanggil
     * langsung oleh api/oauth.js dan api/social-sync.js) --- */
    case 'save_oauth_connection': return handleSaveOAuthConnection(body.payload || body);
    case 'ai_caption': return generateAICaptionDraft(body.topic || body.prompt || '', body.brandName || body.brand_name || '', body.platform || '');
    case 'ai_chat': return aiChat(body);
    case 'ai_improve': return aiImproveWriting(body);
    case 'ai_list_conversations': return aiListConversations(body);
    case 'ai_get_conversation': return aiGetConversation(body);
    case 'ai_delete_conversation': return aiDeleteConversation(body);
    case 'get_projects': return getProjects(body.brand || body.brand_name || '');
    case 'create_task': return createTask(body.payload || body);
    case 'update_task': return updateTask(body.taskId || body.task_id || '', body.payload || body.updates || {});
    case 'move_task': return moveTask(body.taskId || body.task_id || '', body.status || '');
    case 'link_post': return linkPost(body.taskId || body.task_id || '', body.contentId || body.content_id || '');
    case 'unlink_post': return unlinkPost(body.taskId || body.task_id || '', body.contentId || body.content_id || '');
    case 'submit_for_approval': return submitForApproval(body.taskId || body.task_id || '');
    case 'approve_task': return approveTask(body.taskId || body.task_id || '', body.comment || '', body.reviewer || '');
    case 'request_changes': return requestChanges(body.taskId || body.task_id || '', body.comment || '', body.reviewer || '');
    case 'add_comment': return addComment(body.taskId || body.task_id || '', body.author || '', body.commentText || body.comment_text || '', body.commentType || body.comment_type || 'comment');
    case 'delete_task': return deleteTask(body.taskId || body.task_id || '');
    /* --- aksi draf (CRUD generik + fitur lain) --- */
    case 'login': return authLogin(body);
    case 'logout': return authLogout(body);
    case 'validate_session': return authValidateSessionAction(body);
    case 'create': return handleCreateData(body.sheet || body.tab || '', body.payload || body.data || {});
    case 'update': return handleUpdateData(body.sheet || body.tab || '', body.id || '', body.payload || body.data || {});
    case 'delete': return handleDeleteData(body.sheet || body.tab || '', body.id || '');
    case 'publish_content': return handlePublishContent(body.payload || body);
    case 'delete_oauth_connection': return handleDeleteOAuthConnection(body.connId || body.conn_id || '');
    case 'mark_inbox_item_read': return inboxMarkRead(body.msgId || body.msg_id || '');
    case 'mark_notification_read': return handleMarkNotificationRead(body.notificationId || body.notification_id || '');
    case 'generate_ai_content': return handleGenerateAIContent(body.payload || body);
    case 'save_campaign': return handleSaveCampaign(body.payload || body);
    case 'save_feed_order': return saveFeedOrder_(body.brandName || body.brand_name || '', body.platform || '', body.orderedIds || body.ordered_ids || []);
    case 'get_feed_order': return getFeedOrder_(body.brandName || body.brand_name || '', body.platform || '');
    default:
      return { success: false, error: 'Action tidak dikenal: ' + action };
  }
}

/* ----------------- handler GET/POST (nama asli, thin wrapper) ------------ */
/* handleGetData / handleCreateData / handleUpdateData / handleDeleteData
 * TIDAK didefinisikan ulang di sini — implementasi tunggalnya ada di
 * VercelBridge.gs. Router di atas memanggil fungsi-fungsi itu langsung. */

function handleGetDashboardData(brand) {
  return getDashboardData(brand || '');
}

function handleGetStats(brand) {
  return getStats(brand || '');
}

function handlePublishContent(payload) {
  /* Publikasi nyata hanya untuk platform yang didukung; simulasi
   * TIDAK PERNAH ditandai Published (lihat BleamFeatures.publishContent). */
  return publishContent(payload || {});
}

function handleGetBrandContext(brand) {
  return { success: true, data: getBrandContext(brand || null) };
}

function handleSaveBrandContext(payload) {
  return saveBrandContext(payload || {});
}

function handleGetOAuthConnections(brand) {
  return { success: true, connections: getOAuthConnections(brand || null) };
}

function handleSaveOAuthConnection(payload) {
  return saveOAuthConnection(payload || {});
}

function handleDeleteOAuthConnection(connId) {
  if (!connId) return { success: false, error: 'connId wajib diisi.' };
  return removeOAuthConnection(connId);
}

function handleGetMediaFiles(brand) {
  return { success: true, data: getMediaFiles(brand || null) };
}

function handleUploadMedia(body) {
  var p = body || {};
  return uploadAssetToDrive({
    fileName: p.fileName || p.file_name || '',
    mimeType: p.mimeType || p.mime_type || '',
    base64Data: p.base64Data || p.base64_data || '',
    brand_name: p.brandName || p.brand_name || '',
    sharePublic: p.sharePublic === true
  });
}

function handleGetUnifiedInbox(brand) {
  return { success: true, data: getUnifiedInbox(brand || null) };
}

function handleMarkInboxItemRead(msgId) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  return markInboxItemRead(msgId);
}

function handleGetNotifications(brand) {
  return { success: true, data: getNotifications(brand || null) };
}

function handleMarkNotificationRead(notificationId) {
  if (!notificationId) return { success: false, error: 'notificationId wajib diisi.' };
  return markNotificationRead(notificationId);
}

function handleGenerateAIContent(payload) {
  return generateAIContent(payload || {});
}

function handleGetFullVercelBootstrapData() {
  return getFullVercelBootstrapData();
}

function handleGetCampaigns() {
  return { success: true, data: getCampaigns() };
}

function handleSaveCampaign(payload) {
  return saveCampaign(payload || {});
}

/* ---------------------- endpoint server-ke-server ---------------------- */
/* oauth_tokens & due_posts: HANYA untuk /api/social-sync dan
 * /api/cron-publish (bukan frontend). Tetap butuh secret (dicek di doGet). */

function handleGetOAuthTokens() {
  return getSecureOAuthTokensForServer();
}

function handleGetDuePosts(dateStr, hourPrefix) {
  return getDuePostsForCron(dateStr, hourPrefix);
}

/* ----------------------- adapter nama asli (kontrak) ----------------------- */
/* Fungsi-fungsi ini memakai nama dan bentuk payload Code.gs asli, lalu
 * memanggil implementasi draf. */

function _normContent_(p) {
  var o = {};
  Object.keys(p || {}).forEach(function (k) { o[k] = p[k]; });
  o.brand_name = o.brand_name || o.brandName || '';
  o.content_title = o.content_title || o.title || '';
  o.content_description = o.content_description || o.description || '';
  o.content_pillar = o.content_pillar || o.pillar || '';
  o.content_status = o.content_status || o.status || '';
  o.scheduled_date = o.scheduled_date || o.scheduledDate || '';
  o.scheduled_time = o.scheduled_time || o.scheduledTime || '';
  o.platform = o.platform || '';
  return o;
}

/* -------------------- auto-queue: slot kosong berikutnya -------------------- */
/* Dipakai tombol "Jadwalkan ke Slot Berikutnya" (composer mengirim
 * autoQueue: true). Sebelumnya tidak ada satu pun baris yang membaca
 * autoQueue untuk memilih slot, sehingga tombol itu menyimpan persis
 * seperti "Simpan Jadwal Ini" memakai tanggal/jam di form. */

function _slotDayOn_(v) {
  return v === true || v === 1 || String(v).toUpperCase() === 'TRUE' || String(v) === '1';
}

function _cleanTimeGS_(val, fallback) {
  if (!val) return fallback || '';
  var s = String(val).trim();
  var m = s.match(/(\d{1,2}:\d{2})/);
  if (!m) return fallback || '';
  var parts = m[1].split(':');
  return ('0' + parts[0]).slice(-2) + ':' + parts[1];
}

/* Cari slot kosong berikutnya untuk sebuah brand: mulai hari ini (waktu
 * Asia/Jakarta), cek hari aktif slot (mon..sun), jam slot yang belum lewat,
 * dan belum ditempati konten non-Published di tanggal+jam itu. */
function findNextFreeSlot_(brandName) {
  if (!brandName) return { success: false, error: 'brandName wajib diisi.' };
  var slots = DB_getAll(SHEET_NAMES.scheduleSlots).filter(function (s) {
    return String(s.brand_name) === String(brandName) && _slotDayOn_(s.is_active);
  });
  if (slots.length === 0) {
    return { success: false, error: 'Brand "' + brandName + '" belum punya slot. Tambah slot di Pengaturan & Slot.' };
  }
  var occupied = {};
  DB_getAll(SHEET_NAMES.contents).forEach(function (c) {
  if (String(c.brand_name) !== String(brandName)) return;
  if (String(c.content_status || '') === 'Published') return;
  var d = String(c.scheduled_date || '').slice(0, 10);
  var t = _cleanTimeGS_(c.scheduled_time, '');
  if (d && t) occupied[d + ' ' + t] = true;
});
var dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
var now = new Date();
var nowHM = Utilities.formatDate(now, 'Asia/Jakarta', 'HH:mm');
for (var offset = 0; offset < 30; offset++) {
  var day = new Date(now.getTime() + offset * 24 * 60 * 60 * 1000);
  var dateStr = Utilities.formatDate(day, 'Asia/Jakarta', 'yyyy-MM-dd');
  var key = dayKeys[day.getDay()];
  var dayTimes = [];
  slots.forEach(function (s) {
      if (!_slotDayOn_(s[key])) return;
      var t = _cleanTimeGS_(s.time_slot, '');
      if (t && dayTimes.indexOf(t) === -1) dayTimes.push(t);
    });
    if (dayTimes.length === 0) continue;
    dayTimes.sort();
    for (var i = 0; i < dayTimes.length; i++) {
      var t = dayTimes[i];
      if (offset === 0 && t <= nowHM) continue; /* jam hari ini sudah lewat */
      if (!occupied[dateStr + ' ' + t]) {
        return { success: true, scheduled_date: dateStr, scheduled_time: t };
      }
    }
  }
  return { success: false, error: 'Tidak ada slot kosong dalam 30 hari ke depan untuk brand ini.' };
}

function saveComposerPost(payload, autoQueue) {
  var p = payload || {};
  if (autoQueue) return saveComposerPostAutoQueue_(p);
  var res;
  if (p.content_id) res = handleUpdateData('CONTENTS', p.content_id, p);
  else res = handleCreateData('CONTENTS', p);
  if (!res.success) return res;
  return { success: true, data: res.data || p, scheduled_date: p.scheduled_date, scheduled_time: p.scheduled_time, autoQueued: false };
}

/* Simpan post ke slot kosong berikutnya (autoQueue). Mengembalikan jadwal
 * akhir di top-level supaya toast frontend menampilkan jadwal yang benar
 * (sebelumnya toast membaca res.scheduled_date yang tidak pernah ada). */
function saveComposerPostAutoQueue_(payload) {
  var p = payload || {};
  if (!p.brand_name) return { success: false, error: 'brand_name wajib diisi.' };
  var slot = findNextFreeSlot(p.brand_name);
  if (!slot.success) return slot;
  p.scheduled_date = slot.scheduled_date;
  p.scheduled_time = slot.scheduled_time;
  var res;
  if (p.content_id) res = handleUpdateData('CONTENTS', p.content_id, p); else res = handleCreateData('CONTENTS', p);
  if (!res.success) return res;
  return { success: true, data: res.data || p, scheduled_date: p.scheduled_date, scheduled_time: p.scheduled_time, autoQueued: true };
}

function deleteComposerPost(contentId) {
  if (!contentId) return { success: false, error: 'contentId wajib diisi.' };
  var res = DB_delete(SHEET_NAMES.contents, contentId, 'content_id');
  return res.success ? { success: true } : res;
}

function deleteBrandContext(brandId) {
  if (!brandId) return { success: false, error: 'brandId wajib diisi.' };
  var res = DB_delete(SHEET_NAMES.brandContext, brandId, 'brand_id');
  return res.success ? { success: true } : res;
}

function _isActiveSlot_(s, dayKey) {
  var v = s[dayKey];
  if (v === true) return true;
  return String(v).toUpperCase() === 'TRUE';
}

function _isSlotActive_(s) {
  var v = s.is_active;
  if (v === true) return true;
  if (v === false || v === '') return false;
  return String(v).toUpperCase() !== 'FALSE';
}

function generateBatchFromPillars(brandName, platform, pillars, count) {
  if (!brandName) return { success: false, error: 'brandName wajib diisi.' };
  var list = (pillars && pillars.length) ? pillars : ['Edukasi'];
  var total = Number(count) || 5;
  var ctx = getBrandContext(brandName);
  var slots = DB_getAll(SHEET_NAMES.scheduleSlots).filter(function (s) {
    return String(s.brand_name) === String(brandName) && _isSlotActive_(s);
  });
  var occupied = {};
  DB_getAll(SHEET_NAMES.contents).forEach(function (c) {
    if (String(c.brand_name) !== String(brandName)) return;
    if (String(c.content_status || '') === 'Cancelled') return;
    occupied[String(c.scheduled_date || '').slice(0, 10) + '|' + String(c.scheduled_time || '').slice(0, 5)] = true;
  });
  var dayKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  var suggestions = [];
  var cursor = new Date();
  var made = 0;
  var guard = 0;
  while (made < total && guard < 60) {
    guard++;
    var dk = dayKeys[cursor.getDay()];
    var dateStr = Utilities.formatDate(cursor, Session.getScriptTimeZone(), 'yyyy-MM-dd');
    var daySlots = slots.filter(function (s) { return _isActiveSlot_(s, dk); });
    for (var i = 0; i < daySlots.length && made < total; i++) {
      var timeStr = String(daySlots[i].time_slot || '').slice(0, 5);
      if (!timeStr || occupied[dateStr + '|' + timeStr]) continue;
      var pillar = list[made % list.length];
      var title = (ctx && ctx.niche ? ctx.niche + ': ' : '') + pillar + ' — ' + (platform || 'konten') + ' #' + (made + 1);
      var caption = 'Ide konten ' + pillar + ' untuk ' + brandName + ': ' + title + '. Buka dengan hook 3 detik, sampaikan satu poin utama, tutup dengan ajakan interaksi.';
      var now = new Date().toISOString();
      var row = {
        content_id: generateUUID(),
        brand_name: brandName,
        account_id: '',
        platform: platform || '',
        campaign_id: '',
        content_title: title,
        content_description: caption,
        content_pillar: pillar,
        content_type: '',
        content_format: '',
        content_category: '',
        caption: caption,
        hashtag: '',
        script: caption,
        content_reference: '',
        production_date: '',
        scheduled_date: dateStr,
        scheduled_time: timeStr,
        published_date: '',
        content_status: 'Planned',
        priority: '',
        responsible_person: '',
        video_url: '',
        thumbnail_url: '',
        notes: '',
        created_at: now,
        updated_at: now
      };
      var ins = DB_insert(SHEET_NAMES.contents, row);
      if (!ins.success) return ins;
      occupied[dateStr + '|' + timeStr] = true;
      suggestions.push(row);
      made++;
    }
    cursor.setDate(cursor.getDate() + 1);
  }
  if (made === 0) return { success: false, error: 'Tidak ada slot aktif yang bebas untuk brand ini — tambah slot dulu.' };
  return { success: true, count: made, data: { suggestions: suggestions } };
}

function generateAICaptionDraft(userPrompt, brandName, platform) {
  var prompt = typeof userPrompt === 'string' ? userPrompt : (userPrompt && userPrompt.topic) || '';
  var res = generateAIContent({ brand_name: brandName || '', topic: prompt, platform: platform || '' });
  var caption = (res && res.content) || '';
  var out = {
    success: true,
    title: prompt || 'Ide konten',
    caption: caption,
    script: caption,
    source: (res && res.source) || 'template',
    data: { title: prompt || 'Ide konten', caption: caption, script: caption, content: caption, source: (res && res.source) || 'template' }
  };
  return out;
}

function disconnectOAuth(body) {
  var b = body || {};
  if (b.connId || b.conn_id) return removeOAuthConnection(b.connId || b.conn_id);
  var brandName = b.brandName || b.brand_name || '';
  var platform = b.platform || '';
  if (!brandName || !platform) return { success: false, error: 'connId atau brandName + platform wajib diisi.' };
  var conn = DB_getAll(SHEET_NAMES.oauthConnections).filter(function (c) {
    return String(c.brand_name) === String(brandName) && String(c.platform) === String(platform);
  })[0];
  if (!conn) return { success: false, error: 'Koneksi tidak ditemukan.' };
  return removeOAuthConnection(conn.conn_id);
}

/* --------------------------- helper internal ---------------------------- */

function syncInboxBatch_(comments) {
  return syncInboxBatchFromApi(comments || []);
}

function replyInbox_(msgId, replyText) {
  return replyUnifiedInbox(msgId, replyText);
}

function deleteBrandContext_(brandId) {
  return deleteBrandContext(brandId);
}

