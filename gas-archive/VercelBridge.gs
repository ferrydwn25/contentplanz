/**
 * ==========================================================================
 * VercelBridge.gs — DRAFT (bukan kode Apps Script asli Ferry)
 * ==========================================================================
 * STATUS: DRAFT. BELUM DIVERIFIKASI LEWAT DEPLOY.
 *
 * File ini disusun HANYA dari ringkasan browser atas proyek Apps Script
 * asli "Contentplan". Saya TIDAK membaca kode asli verbatim, jadi file ini
 * HARUS dibandingkan baris-per-baris dengan VercelBridge.gs asli di
 * editor Apps Script SEBELUM ditempel. Bila ada perbedaan, KODE ASLI
 * yang menang.
 *
 * TODO VERIFIKASI KONTRAK (penting):
 * - Vercel mengirim GET ?api=bootstrap / oauth_tokens / due_posts, sedangkan
 *   aksi doGet asli yang tercatat adalah get_full_vercel_bootstrap_data /
 *   get_oauth_connections dst. Ringkasan browser TIDAK mencatat nama
 *   parameter yang dipakai doGet asli (api? action?). Code.gs di draf ini
 *   menerima KEDUA bentuk sebagai alias. JANGAN ubah kontrak Vercel tanpa
 *   verifikasi terhadap doGet asli. Lihat README-DRAFT.md.
 *
 * PERUBAHAN HARDENED DIBANDING ASLI (menurut ringkasan):
 * - CRUD (handleGetData / handleCreateData / handleUpdateData /
 *   handleDeleteData) HANYA ADA DI SINI — satu implementasi. Di kode
 *   asli logika yang sama juga ada di Code.gs (duplikasi); Code.gs di
 *   draf ini memanggil fungsi di file ini, bukan menduplikasinya.
 * - getFullVercelBootstrapData() TIDAK mengembalikan token: koneksi
 *   OAuth hanya metadata. Token hanya lewat endpoint server-ke-server
 *   oauth_tokens (lihat Code.gs) dan tetap butuh secret yang valid.
 * - getStats() hanya memakai angka nyata dari tab metrik. Tidak ada
 *   skor retensi buatan.
 *
 * ADAPTASI SAAT TEMPEL (berdasarkan VercelBridge.gs asli + header live
 * Sheets yang dicek 27 Nov 2026):
 * - getFullVercelBootstrapData() KEMBALI mengembalikan kunci asli yang
 *   dipakai frontend (public/index.html): brands, slots, contents,
 *   assets, connections, inbox, notifications — dengan bentuk asli
 *   (assets/inbox/notifications di-reverse, connections hanya metadata).
 *   Kunci draf (settings, accounts, dst.) tetap dipertahankan sebagai
 *   tambahan. Draf awal hanya memakai kunci baru sehingga frontend
 *   tidak menemukan data.
 * - getStats() / getAnalyticsDashboard() menggabungkan metrik lewat
 *   CONTENTS / ACCOUNTS, karena CONTENT_METRICS live hanya punya
 *   content_id (tanpa brand_name) dan ACCOUNT_METRICS live hanya punya
 *   account_id, date, followers, total_views.
 * - _idFieldFor_ disesuaikan: MEDIA_LIBRARY memakai media_id dan
 *   NOTIFICATIONS memakai notif_id (kolom live).
 * - Nama asli getSecureOAuthTokensForServer(), getDuePostsForCron(),
 *   getAnalyticsDashboard(), disconnectOAuthConnection(),
 *   replyUnifiedInbox() dan syncInboxBatchFromApi() dipertahankan sebagai
 *   alias agar pemanggil lama tetap jalan; token kini dibaca dari
 *   Script Properties (bukan dari kolom token di Sheets).
 * - Helper trigger cron asli (installHourlyVercelTrigger /
 *   triggerVercelCronHourly) tidak ada di draf dan tidak dipakai Vercel
 *   (cron eksternal dipakai sesuai README); tidak dibuat ulang.
 * ==========================================================================
 */

/* Tab yang boleh dibaca/ditulis lewat CRUD generik. */
var CRUD_SHEETS = [
  'SETTINGS', 'ACCOUNTS', 'CONTENTS', 'CONTENT_METRICS',
  'ACCOUNT_METRICS', 'CAMPAIGNS', 'MEDIA_LIBRARY', 'IMPORT_LOG',
  'ACTIVITY_LOG', 'NOTIFICATIONS', 'SCHEDULE_SLOTS', 'BRAND_CONTEXT',
  'OAUTH_CONNECTIONS', 'UNIFIED_INBOX'
];

function _idFieldFor_(sheetName) {
  var map = {
    CONTENTS: 'content_id',
    ACCOUNTS: 'account_id',
    CAMPAIGNS: 'campaign_id',
    BRAND_CONTEXT: 'brand_id',
    OAUTH_CONNECTIONS: 'conn_id',
    SCHEDULE_SLOTS: 'slot_id',
    MEDIA_LIBRARY: 'media_id',
    NOTIFICATIONS: 'notif_id',
    UNIFIED_INBOX: 'msg_id'
  };
  return map[sheetName] || 'content_id';
}

function getFullVercelBootstrapData() {
  var brandContext = DB_getAll(SHEET_NAMES.brandContext);
  var slots = DB_getAll(SHEET_NAMES.scheduleSlots);
  var contents = DB_getAll(SHEET_NAMES.contents);
  var media = DB_getAll(SHEET_NAMES.mediaLibrary);
  var inbox = DB_getAll(SHEET_NAMES.inbox);
  var notifications = DB_getAll(SHEET_NAMES.notifications);
  return {
    success: true,
    /* Kunci ASLI yang dipakai frontend: */
    brands: brandContext,
    slots: slots,
    contents: contents,
    assets: media.slice().reverse(),
    connections: getOAuthConnections(),
    inbox: inbox.slice().reverse(),
    notifications: notifications.slice().reverse(),
    /* Kunci draf (tambahan): */
    settings: DB_getAll(SHEET_NAMES.settings),
    accounts: DB_getAll(SHEET_NAMES.accounts),
    campaigns: DB_getAll(SHEET_NAMES.campaigns),
    media: media,
    metrics: DB_getAll(SHEET_NAMES.contentMetrics),
    accountMetrics: DB_getAll(SHEET_NAMES.accountMetrics),
    scheduleSlots: slots,
    brandContext: brandContext,
    oauthConnections: getOAuthConnections(),
    unifiedInbox: inbox,
    feedOrders: DB_getAll(SHEET_NAMES.feedLayout || 'FEED_LAYOUT')
    /* SENGAJA tanpa token. Frontend tidak butuh token. */
  };
}

function getDashboardData(brandName) {
  var contents = DB_getAll(SHEET_NAMES.contents);
  var rows = brandName
    ? contents.filter(function (c) { return String(c.brand_name) === String(brandName); })
    : contents;
  var byStatus = {};
  rows.forEach(function (c) {
    var s = String(c.content_status || 'Draft');
    byStatus[s] = (byStatus[s] || 0) + 1;
  });
  return {
    success: true,
    brand_name: brandName || 'ALL',
    totalContents: rows.length,
    byStatus: byStatus,
    upcoming: rows.filter(function (c) { return String(c.content_status) === 'Ready'; }).slice(0, 10)
  };
}

function _brandContentIds_(brandName) {
  var ids = {};
  DB_getAll(SHEET_NAMES.contents).forEach(function (c) {
    if (!brandName || String(c.brand_name) === String(brandName)) ids[String(c.content_id)] = true;
  });
  return ids;
}

function _brandAccountIds_(brandName) {
  var ids = {};
  DB_getAll(SHEET_NAMES.accounts).forEach(function (a) {
    if (!brandName || String(a.brand_name) === String(brandName)) ids[String(a.account_id)] = true;
  });
  return ids;
}

function getStats(brandName) {
  /* Angka nyata saja — dari tab metrik. Tanpa retensi buatan.
   * Kolom live: ACCOUNT_METRICS = metric_id, account_id, date,
   * followers, total_views; CONTENT_METRICS = metric_id, content_id,
   * views, likes, comments, shares, saves, updated_at. */
  var accountMetrics = DB_getAll(SHEET_NAMES.accountMetrics);
  var contentMetrics = DB_getAll(SHEET_NAMES.contentMetrics);
  var accIds = _brandAccountIds_(brandName);
  var conIds = _brandContentIds_(brandName);
  var followers = 0, views = 0;
  accountMetrics.forEach(function (m) {
    if (!accIds[String(m.account_id)]) return;
    followers += Number(m.followers || 0);
    views += Number(m.total_views || 0);
  });
  var contentViews = 0, likes = 0, comments = 0, shares = 0;
  contentMetrics.forEach(function (m) {
    if (!conIds[String(m.content_id)]) return;
    contentViews += Number(m.views || 0);
    likes += Number(m.likes || 0);
    comments += Number(m.comments || 0);
    shares += Number(m.shares || 0);
  });
  var engagement = likes + comments + shares;
  return {
    success: true,
    brand_name: brandName || 'ALL',
    totalFollowers: followers,
    totalViews: contentViews || views,
    totalLikes: likes,
    totalComments: comments,
    totalShares: shares,
    engagementRate: contentViews > 0 ? ((engagement / contentViews) * 100).toFixed(2) : '0.00'
  };
}

/* Nama asli: analitik dashboard (dipakai GET api=analytics). */
function getAnalyticsDashboard(params) {
  var brandName = (params && (params.brand_name || params.brandName)) || 'ALL';
  var contents = DB_getAll(SHEET_NAMES.contents);
  var rows = brandName === 'ALL'
    ? contents
    : contents.filter(function (c) { return String(c.brand_name) === String(brandName); });
  var totalPublished = 0, totalDraft = 0, totalPlanned = 0;
  var platformBreakdown = {};
  rows.forEach(function (c) {
    var s = String(c.content_status || '');
    if (s === 'Published') totalPublished++;
    else if (s === 'Draft') totalDraft++;
    else if (s === 'Planned') totalPlanned++;
    var p = String(c.platform || 'Unknown');
    platformBreakdown[p] = (platformBreakdown[p] || 0) + 1;
  });
  var stats = getStats(brandName === 'ALL' ? '' : brandName);
  var topContents = rows.slice(0, 10).map(function (c) {
    return { content_id: c.content_id, content_title: c.content_title, platform: c.platform, content_status: c.content_status };
  });
  return {
    success: true,
    brand_name: brandName,
    totalContents: rows.length,
    totalPublished: totalPublished,
    totalDraft: totalDraft,
    totalPlanned: totalPlanned,
    totalViews: stats.totalViews,
    totalLikes: stats.totalLikes,
    totalComments: stats.totalComments,
    totalShares: stats.totalShares,
    engagementRate: stats.engagementRate,
    totalFollowers: stats.totalFollowers,
    avgViewsPerContent: rows.length > 0 ? Math.round(Number(stats.totalViews) / rows.length) : 0,
    topContents: topContents,
    platformBreakdown: platformBreakdown
  };
}

/* --------------------- CRUD generik (satu implementasi) ------------------ */

function handleGetData(sheetName, idValue) {
  if (CRUD_SHEETS.indexOf(sheetName) === -1) {
    return { success: false, error: 'Tab tidak diizinkan: ' + sheetName + '.' };
  }
  if (sheetName === 'OAUTH_CONNECTIONS') {
    /* Jangan pernah kembalikan token lewat jalur baca generik. */
    return { success: true, data: getOAuthConnections() };
  }
  if (idValue) {
    var one = DB_getById(sheetName, idValue, _idFieldFor_(sheetName));
    if (!one) return { success: false, error: 'Baris tidak ditemukan.' };
    return { success: true, data: one };
  }
  return { success: true, data: DB_getAll(sheetName) };
}

function handleCreateData(sheetName, payload) {
  if (CRUD_SHEETS.indexOf(sheetName) === -1) {
    return { success: false, error: 'Tab tidak diizinkan: ' + sheetName + '.' };
  }
  if (sheetName === 'OAUTH_CONNECTIONS') {
    return { success: false, error: 'Koneksi OAuth hanya lewat save_oauth_connection.' };
  }
  var record = payload || {};
  var idField = _idFieldFor_(sheetName);
  if (!record[idField]) record[idField] = generateUUID();
  if (getSheetHeaders_(sheetName).indexOf('created_at') !== -1) record.created_at = new Date().toISOString();
  record.updated_at = new Date().toISOString();
  var res = DB_insert(sheetName, record);
  if (!res.success) return res;
  logActivity('create:' + sheetName, String(record[idField]));
  return { success: true, data: record };
}

function handleUpdateData(sheetName, idValue, payload) {
  if (CRUD_SHEETS.indexOf(sheetName) === -1) {
    return { success: false, error: 'Tab tidak diizinkan: ' + sheetName + '.' };
  }
  if (sheetName === 'OAUTH_CONNECTIONS') {
    return { success: false, error: 'Koneksi OAuth hanya lewat save_oauth_connection.' };
  }
  var updates = payload || {};
  updates.updated_at = new Date().toISOString();
  var res = DB_update(sheetName, idValue, _idFieldFor_(sheetName), updates);
  if (!res.success) return res;
  logActivity('update:' + sheetName, String(idValue));
  return { success: true };
}

function handleDeleteData(sheetName, idValue) {
  if (CRUD_SHEETS.indexOf(sheetName) === -1) {
    return { success: false, error: 'Tab tidak diizinkan: ' + sheetName + '.' };
  }
  if (sheetName === 'OAUTH_CONNECTIONS') {
    return { success: false, error: 'Koneksi OAuth hanya lewat delete_oauth_connection.' };
  }
  var res = DB_delete(sheetName, idValue, _idFieldFor_(sheetName));
  if (!res.success) return res;
  logActivity('delete:' + sheetName, String(idValue));
  return { success: true };
}

/* -------------------- cron: konten jatuh tempo -------------------- */

function duePosts_(dateStr, hourPrefix) {
  var now = new Date();
  var due = DB_getAll(SHEET_NAMES.contents).filter(function (c) {
    var status = String(c.content_status || '');
    var d = String(c.scheduled_date || '').slice(0, 10);
    var h = String(c.scheduled_time || '').slice(0, 2);
    if (d === dateStr && h === String(hourPrefix).padStart(2, '0') && status === 'Ready') return true;
    if (status === 'Retry' && Number(c.publish_attempts || 0) < 2 && c.next_retry_at) {
      return new Date(c.next_retry_at) <= now;
    }
    return false;
  });
  return { success: true, duePosts: due };
}

/* Nama asli: due posts untuk cron, diperkaya token dari Script Properties. */
function getDuePostsForCron(dateStr, hourPrefix) {
  var res = duePosts_(dateStr, hourPrefix);
  var enriched = res.duePosts.map(function (c) {
    var connId = String(c.youtube_conn_id || '');
  var uid = '';
  if (connId) {
    var cc = DB_getById(SHEET_NAMES.oauthConnections, connId, 'conn_id');
    if (cc) uid = cc.platform_user_id || '';
  }
  var tok = _readToken_(c.brand_name, c.platform, uid) || {};
  var out = {};
  Object.keys(c).forEach(function (k) { out[k] = c[k]; });
  out.oauth_token = tok.access_token || '';
  out.platform_user_id = tok.platform_user_id || '';
  return out;
  });
  return { success: true, duePosts: enriched };
  }

/* Nama asli: token lengkap untuk server Vercel (social-sync). */
function getSecureOAuthTokensForServer() {
  var connections = DB_getAll(SHEET_NAMES.oauthConnections).filter(function (c) {
    return String(c.status) === 'Connected';
  }).map(function (c) {
    var tok = _readToken_(c.brand_name, c.platform, c.platform_user_id) || {};
    return {
      conn_id: c.conn_id,
      brand_name: c.brand_name,
      platform: c.platform,
      platform_user_id: c.platform_user_id || tok.platform_user_id || '',
      username: c.username,
      access_token: tok.access_token || '',
      refresh_token: tok.refresh_token || '',
      expires_at: c.expires_at || tok.expires_at || '',
      status: c.status
    };
  });
  return { success: true, connections: connections };
}

/* Tandai Published HANYA setelah publikasi nyata berhasil (dipanggil cron).
 * Baris yang statusnya bukan 'Ready' tidak diubah. */
function markPublishedByCron(publishedIds) {
  if (!Array.isArray(publishedIds) || publishedIds.length === 0) {
    return { success: true, updated: 0 };
  }
  var updated = 0;
  publishedIds.forEach(function (id) {
    var c = DB_getById(SHEET_NAMES.contents, id, 'content_id');
    if (c && String(c.content_status) === 'Ready') {
      var res = DB_update(SHEET_NAMES.contents, id, 'content_id', {
        content_status: 'Published',
        published_date: new Date().toISOString()
      });
      if (res.success) updated++;
    }
  });
  logActivity('mark_published_by_cron', 'updated=' + updated);
  return { success: true, updated: updated };
}

/* Alias nama asli (tunggal). */
function markContentsPublishedByCron(publishedIds) {
  return markPublishedByCron(publishedIds);
}

function markContentAsPublished(publishedIds) {
  return markPublishedByCron(publishedIds);
}

/* -------------------- slot posting -------------------- */

function addSlot(brandName, timeSlot) {
  if (!brandName || !timeSlot) return { success: false, error: 'brandName dan timeSlot wajib diisi.' };
  var res = DB_insert(SHEET_NAMES.scheduleSlots, {
    slot_id: generateUUID(), brand_name: brandName, time_slot: timeSlot,
    mon: true, tue: true, wed: true, thu: true, fri: true, sat: true, sun: true,
    is_active: true
  });
  return res.success ? { success: true } : res;
}

function toggleSlot(slotId, dayKey, value) {
  if (['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].indexOf(dayKey) === -1) {
    return { success: false, error: 'dayKey tidak valid.' };
  }
  var updates = {};
  updates[dayKey] = !!value;
  var res = DB_update(SHEET_NAMES.scheduleSlots, slotId, 'slot_id', updates);
  return res.success ? { success: true } : res;
}

function deleteSlot(slotId) {
  var res = DB_delete(SHEET_NAMES.scheduleSlots, slotId, 'slot_id');
  return res.success ? { success: true } : res;
}

/* Alias nama asli (slot). */
function addScheduleSlot(brandName, timeSlot) {
  return addSlot(brandName, timeSlot);
}

function toggleSlotDay(slotId, dayKey, value) {
  return toggleSlot(slotId, dayKey, value);
}

function deleteScheduleSlot(slotId) {
  return deleteSlot(slotId);
}

/* -------------------- inbox & OAuth (alias) -------------------- */

function disconnectOAuthConnection(connId) {
  return removeOAuthConnection(connId);
}

function replyUnifiedInbox(msgId, replyText) {
  if (!msgId) return { success: false, error: 'msgId wajib diisi.' };
  var res = DB_update(SHEET_NAMES.inbox, msgId, 'msg_id', { status: 'Replied', reply_text: replyText || '' });
  return res.success ? { success: true } : { success: false, error: 'Pesan tidak ditemukan.' };
}

function syncInboxBatchFromApi(commentsList) {
  var added = 0;
  var existing = {};
  DB_getAll(SHEET_NAMES.inbox).forEach(function (m) { existing[String(m.msg_id)] = true; });
  (commentsList || []).forEach(function (c) {
    if (!c.msg_id || existing[String(c.msg_id)]) return;
    var res = DB_insert(SHEET_NAMES.inbox, {
      msg_id: c.msg_id, brand_name: c.brand_name || '', platform: c.platform || '',
      post_id: c.post_id || '', post_title: c.post_title || '',
      sender_username: c.sender_username || '', comment_text: c.comment_text || '',
      received_at: c.received_at || '', status: 'Unreplied', reply_text: ''
    });
    if (res.success) added++;
  });
  return { success: true, added: added };
}

/* -------------------- P2: urutan feed tersimpan -------------------- */
/* Tab FEED_LAYOUT: satu baris per brand+platform, ordered_ids = JSON array
 * content_id terjadwal. Hanya id yang masih ada dan belum Published yang
 * disimpan — urutan adalah data presentasi, bukan data konten (skema
 * CONTENTS tidak diubah). */

function saveFeedOrder_(brandName, platform, orderedIds) {
  if (!brandName || !platform) return { success: false, error: 'brandName dan platform wajib diisi.' };
  if (!Array.isArray(orderedIds)) return { success: false, error: 'orderedIds harus array content_id.' };
  var valid = DB_getAll(SHEET_NAMES.contents).filter(function (c) {
    return String(c.brand_name) === String(brandName)
      && String(c.platform) === String(platform)
      && String(c.content_status || '') !== 'Published';
  }).map(function (c) { return String(c.content_id); });
  var clean = orderedIds.map(String).filter(function (id, i, arr) {
    return valid.indexOf(id) !== -1 && arr.indexOf(id) === i;
  });
  ensureSheetExists(SHEET_NAMES.feedLayout, SHEET_HEADERS.FEED_LAYOUT);
  var existing = DB_getAll(SHEET_NAMES.feedLayout).filter(function (r) {
    return String(r.brand_name) === String(brandName) && String(r.platform) === String(platform);
  })[0];
  var record = {
    layout_id: existing ? existing.layout_id : generateUUID(),
    brand_name: brandName,
    platform: platform,
    ordered_ids: JSON.stringify(clean),
    updated_at: new Date().toISOString()
  };
  var res;
  if (existing) res = DB_update(SHEET_NAMES.feedLayout, existing.layout_id, 'layout_id', record);
  else res = DB_insert(SHEET_NAMES.feedLayout, record);
  if (!res.success) return res;
  logActivity('save_feed_order', brandName + ' / ' + platform + ' (' + clean.length + ' item)');
  return { success: true, ordered_ids: clean };
}

function getFeedOrder_(brandName, platform) {
  if (!brandName || !platform) return { success: false, error: 'brandName dan platform wajib diisi.' };
  var row = DB_getAll(SHEET_NAMES.feedLayout).filter(function (r) {
    return String(r.brand_name) === String(brandName) && String(r.platform) === String(platform);
  })[0];
  if (!row) return { success: true, ordered_ids: [] };
  var ids = [];
  try { ids = JSON.parse(row.ordered_ids || '[]'); } catch (e) { ids = []; }
  if (!Array.isArray(ids)) ids = [];
  return { success: true, ordered_ids: ids };
}

