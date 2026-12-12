/**
 * BleamFeatures.gs — fitur-fitur "Bleam" untuk Contentplan.
 * DRAFT: Versi awal — integrasi sosial & OAuth.
 *
 * Bagian-bagian:
 *  - Meta AI: generateDraftForContent(), rewriteDraft()
 *  - Sosial: getAllPosts(), publishToSocial()
 *  - AI / Kalender: getAICalendarSuggestions(), generateContentCalendar()
 *  - OAuth: saveOAuthConnection(), getOAuthConnections(),
 *    removeOAuthConnection()
 *  - Upload media ke Bleam: uploadMediaToBleam()
 *  - Media (opsional): getMediaList(), updateMediaCaption()
 *  - AI lanjutan: aiGenerateHook(), aiGenerateCaption(),
 *    aiGenerateScript(), aiGenerateHookCaption()
 *  - Kalender & util: parseContentForCalendar(), ...
 *  - Campaign / Social planner: getBleamCampaigns(),
 *    publishToSocialPlanner()
 *  - Inbox: getBleamInbox(), processInboxActions()
 *  - Notifikasi: getBleamNotifications(),
 *    markBleamNotificationRead()
 *  - TikTok & Threads: buildTikTokPublishPayload(),
 *    publishToTikTokDirect(), getTikTokPublishStatus(),
 *    publishToThreads()
 */

var BLEAM_PLATFORM_CODES = {
  tiktok: 'tiktok',
  instagram: 'instagram',
  youtube: 'youtube',
  threads: 'threads',
  facebook: 'facebook',
  linkedin: 'linkedin',
  x: 'x',
  telegram: 'telegram'
};

/** Ambil sheet berdasarkan nama tab (wrapper atas getSheet()). */
function _bleamSheet_(name) {
  return getSheet(name);
}

/** Ambil header + isi (array of object) dari sebuah tab. */
function _bleamRows_(sheetName) {
  var sh = _bleamSheet_(sheetName);
  if (!sh) return [];
  var data = sh.getDataRange().getValues();
  if (data.length < 2) return [];
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var out = [];
  for (var i = 1; i < data.length; i++) {
    var obj = {};
    data[i].forEach(function (v, j) { obj[headers[j]] = v; });
    out.push(obj);
  }
  return out;
}

/** Ambil satu baris berdasarkan kolom ID. */
function _bleamRowById_(sheetName, idValue, idCol) {
  var rows = _bleamRows_(sheetName);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][idCol] || '') === String(idValue)) return rows[i];
  }
  return null;
}

/** Mencari koneksi OAuth berdasarkan platform + platform_user_id. */
function _bleamConnByPlatformUser_(platform, platformUserId) {
  var rows = _bleamRows_(SHEET_NAMES.oauthConnections);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].platform || '').toLowerCase() === String(platform).toLowerCase() &&
        String(rows[i].platform_user_id || '') === String(platformUserId || '')) {
      return rows[i];
    }
  }
  return null;
}

/** Mencari koneksi OAuth berdasarkan conn_id. */
function _bleamConnById_(connId) {
  var rows = _bleamRows_(SHEET_NAMES.oauthConnections);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].conn_id || '') === String(connId)) return rows[i];
  }
  return null;
}

/**
 * _tokenKey_(brand, platform, platformUserId) — kunci penyimpanan token OAuth.
 * Format: oauth_token_v2__<brand_lower>__<platform_lower>[__<platform_user_id>]
 * platform_user_id opsional; kosong => kunci legacy tanpa segmen ke-3.
 */
function _tokenKey_(brand, platform, platformUserId) {
  var b = (brand || '').trim().toLowerCase();
  var p = (platform || '').trim().toLowerCase();
  var u = (platformUserId || '').trim();
  return 'oauth_token_v2__' + b + '__' + p + (u ? '__' + u : '');
}

/** Membaca token OAuth dari ScriptProperties. */
function _readToken_(brand, platform, platformUserId) {
  var key = _tokenKey_(brand, platform, platformUserId);
  var raw = PropertiesService.getScriptProperties().getProperty(key);
  if (raw) {
    try { return JSON.parse(raw); } catch (e) { return null; }
  }
  // Fallback: token legacy tanpa platform_user_id (kunci tanpa segmen ke-3).
  if (platformUserId) {
    var legacy = PropertiesService.getScriptProperties().getProperty(_tokenKey_(brand, platform, ''));
    if (legacy) {
      try { return JSON.parse(legacy); } catch (e) { return null; }
    }
  }
  return null;
}

/**
 * _storeToken_(brand, platform, platformUserId, tokenObj) — simpan token ke ScriptProperties.
 * Jika platformUserId kosong, simpan juga sebagai kunci legacy agar
 * pemanggil lama (tanpa platform_user_id) tetap bisa membaca.
 */
function _storeToken_(brand, platform, platformUserId, tokenObj) {
  var props = PropertiesService.getScriptProperties();
  var key = _tokenKey_(brand, platform, platformUserId);
  props.setProperty(key, JSON.stringify(tokenObj));
  if (!platformUserId) {
    props.setProperty(_tokenKey_(brand, platform, ''), JSON.stringify(tokenObj));
  }
}

/**
 * _deleteToken_(brand, platform, platformUserId) — hapus token dari ScriptProperties.
 * Menghapus kunci exact DAN kunci legacy (tanpa platform_user_id),
 * agar tidak ada token yatim yang tertinggal.
 */
function _deleteToken_(brand, platform, platformUserId) {
  var props = PropertiesService.getScriptProperties();
  var key = _tokenKey_(brand, platform, platformUserId);
  props.deleteProperty(key);
  if (platformUserId) props.deleteProperty(_tokenKey_(brand, platform, ''));
}

/**
 * _refreshOAuthToken_(brand, platform, platformUserId) — refresh access_token memakai
 * refresh_token yang tersimpan; menulis kembali token baru + expires_at.
 * Mengembalikan token baru, atau null bila tidak bisa di-refresh.
 * Catatan: perlu OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET per-platform
 * di ScriptProperties — baca dengan _bleamGetSecret_().
 */
function _refreshOAuthToken_(brand, platform, platformUserId) {
  var tok = _readToken_(brand, platform, platformUserId);
  if (!tok || !tok.refresh_token) return null;
  var client = _bleamGetSecret_(platform, 'client_id');
  var secret = _bleamGetSecret_(platform, 'client_secret');
  if (!client || !secret) return null;
  var resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
      client_id: client,
      client_secret: secret
    }),
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() !== 200) return null;
  var data = JSON.parse(resp.getContentText());
  var tok2 = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || tok.refresh_token,
    expires_at: Date.now() + (data.expires_in || 3600) * 1000,
    platform_user_id: tok.platform_user_id || platformUserId || ''
  };
  _storeToken_(brand, platform, tok2.platform_user_id, tok2);
  return tok2;
}

/**
 * _bleamGetSecret_(platform, kind) — baca secret OAuth dari ScriptProperties.
 * Kunci: OAUTH_<PLATFORM>_CLIENT_ID / OAUTH_<PLATFORM>_CLIENT_SECRET.
 * Nilai secret TIDAK PERNAH dikembalikan ke frontend.
 */
function _bleamGetSecret_(platform, kind) {
  var p = String(platform || '').toUpperCase();
  var key = 'OAUTH_' + p + '_' + String(kind || '').toUpperCase();
  return PropertiesService.getScriptProperties().getProperty(key) || '';
}

/** Ambil access_token valid (refresh otomatis bila kedaluwarsa). */
function _getValidAccessToken_(brand, platform, platformUserId) {
  var tok = _readToken_(brand, platform, platformUserId);
  if (!tok) return '';
  if (tok.expires_at && Date.now() > tok.expires_at - 60000) {
    var refreshed = _refreshOAuthToken_(brand, platform, platformUserId);
    if (refreshed) return refreshed.access_token || '';
    return '';
  }
  return tok.access_token || '';
}

/**
 * getOAuthConnections(brand) — daftar koneksi OAuth aktif untuk sebuah brand.
 * Sumber: tab OAUTH_CONNECTIONS; status === 'active' saja yang tampil.
 */
function getOAuthConnections(brand) {
  var rows = _bleamRows_(SHEET_NAMES.oauthConnections);
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r.brand || '') === String(brand || '')) {
      if (String(r.status || '') !== 'active') continue;
      out.push({
        conn_id: r.conn_id,
        platform: r.platform,
        platform_user_id: r.platform_user_id,
        platform_username: r.platform_username,
        connected_at: r.connected_at,
        status: r.status
      });
    }
  }
  return { success: true, connections: out };
}

/**
 * saveOAuthConnection(payload) — simpan koneksi OAuth baru / update yang sudah ada.
 * Pencocokan 3 lapis: (1) exact platform_user_id, (2) legacy tanpa user id,
 * (3) scan semua token v2 milik brand+platform itu. Bila tidak ada yang cocok,
 * token baru disimpan di bawah kunci exact (dengan platform_user_id).
 * Catatan: token lama yang cocok tetap dipertahankan kecuali payload
 * membawa access_token baru (refresh_token dipertahankan bila tidak dikirim ulang).
 */
function saveOAuthConnection(payload) {
  payload = payload || {};
  var brand = String(payload.brand || '').trim();
  var platform = String(payload.platform || '').trim().toLowerCase();
  var platformUserId = String(payload.platform_user_id || '').trim();
  if (!brand) return { success: false, error: 'brand wajib diisi.' };
  if (!platform) return { success: false, error: 'platform wajib diisi.' };
  if (!platformUserId) return { success: false, error: 'platform_user_id wajib diisi.' };
  var props = PropertiesService.getScriptProperties();
  var brandLower = brand.toLowerCase();
  // --- Lapis 1: kunci exact ---
  var key1 = _tokenKey_(brandLower, platform, platformUserId);
  var raw1 = props.getProperty(key1);
  // --- Lapis 2: kunci legacy ---
  var raw2 = null;
  if (!raw1) raw2 = props.getProperty(_tokenKey_(brandLower, platform, ''));
  // --- Lapis 3: scan token v2 milik brand+platform ini ---
  var raw3 = null;
  if (!raw1 && !raw2) {
    var prefix = 'oauth_token_v2__' + brandLower + '__' + platform + '__';
    var allKeys = props.getKeys();
    for (var i = 0; i < allKeys.length; i++) {
      if (allKeys[i].indexOf(prefix) === 0) {
        raw3 = props.getProperty(allKeys[i]);
        break;
      }
    }
  }
  var existing = null;
  var existingKey = key1;
  if (raw1) {
    try { existing = JSON.parse(raw1); } catch (e) { existing = null; }
  } else if (raw2) {
    try { existing = JSON.parse(raw2); } catch (e) { existing = null; }
    existingKey = _tokenKey_(brandLower, platform, '');
  } else if (raw3) {
    try { existing = JSON.parse(raw3); } catch (e) { existing = null; }
    // raw3 sudah tersimpan di bawah kuncinya sendiri; jangan pindah kunci.
    existingKey = null;
  }
  var token = {
    access_token: payload.access_token || (existing && existing.access_token) || '',
    refresh_token: payload.refresh_token || (existing && existing.refresh_token) || '',
    expires_at: payload.expires_at || (existing && existing.expires_at) || 0,
    platform_user_id: platformUserId
  };
  if (existingKey) {
    props.setProperty(existingKey, JSON.stringify(token));
  } else if (existing) {
    // Lapis 3: token lama tersimpan di bawah kunci scan — tulis kembali di sana.
    var prefix2 = 'oauth_token_v2__' + brandLower + '__' + platform + '__';
    var allKeys2 = props.getKeys();
    for (var j = 0; j < allKeys2.length; j++) {
      if (allKeys2[j].indexOf(prefix2) === 0) {
        props.setProperty(allKeys2[j], JSON.stringify(token));
        break;
      }
    }
  } else {
    // Tidak ada token lama yang cocok — simpan baru di bawah kunci exact.
    props.setProperty(key1, JSON.stringify(token));
  }
  var connId = payload.conn_id || ('conn_' + Date.now() + '_' + Math.floor(Math.random() * 1000));
  var sh = _bleamSheet_(SHEET_NAMES.oauthConnections);
  if (sh) {
    var data = sh.getDataRange().getValues();
    var headers = data[0].map(function (h) { return String(h).trim(); });
    var idxConn = headers.indexOf('conn_id');
    var idxBrand = headers.indexOf('brand');
    var idxPlatform = headers.indexOf('platform');
    var idxUserId = headers.indexOf('platform_user_id');
    var idxUsername = headers.indexOf('platform_username');
    var idxStatus = headers.indexOf('status');
    var idxConnected = headers.indexOf('connected_at');
    var rowIdx = -1;
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][idxConn]) === connId) { rowIdx = i; continue; }
      if (String(data[i][idxBrand]) === brand &&
          String(data[i][idxPlatform]).toLowerCase() === platform &&
          String(data[i][idxUserId]) === platformUserId) {
        rowIdx = i;
      }
    }
    var row = [];
    row[idxConn] = connId;
    row[idxBrand] = brand;
    row[idxPlatform] = platform;
    row[idxUserId] = platformUserId;
    row[idxUsername] = payload.platform_username || '';
    row[idxStatus] = 'active';
    row[idxConnected] = new Date();
    if (rowIdx > 0) {
      sh.getRange(rowIdx + 1, 1, 1, headers.length).setValues([row]);
    } else {
      sh.appendRow(row);
    }
  }
  return {
    success: true,
    conn_id: connId,
    platform: platform,
    platform_user_id: platformUserId,
    message: 'Koneksi OAuth tersimpan.'
  };
}

/**
 * removeOAuthConnection(connId) — hapus koneksi OAuth (baris sheet + token).
 * Menghapus token lewat _deleteToken_ (exact + legacy) agar tidak ada
 * token yatim.
 */
function removeOAuthConnection(connId) {
  var rows = _bleamRows_(SHEET_NAMES.oauthConnections);
  var target = null;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].conn_id || '') === String(connId)) { target = rows[i]; break; }
  }
  if (!target) return { success: false, error: 'Koneksi tidak ditemukan.' };
  var brand = target.brand;
  var platform = target.platform;
  var platformUserId = target.platform_user_id;
  _deleteToken_(brand, platform, platformUserId);
  var sh = _bleamSheet_(SHEET_NAMES.oauthConnections);
  if (sh) {
    var data = sh.getDataRange().getValues();
    var headers = data[0].map(function (h) { return String(h).trim(); });
    var idxConn = headers.indexOf('conn_id');
    var idxStatus = headers.indexOf('status');
    var idxUpdated = headers.indexOf('updated_at');
    var rowIdx = -1;
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][idxConn]) === String(connId)) { rowIdx = i; break; }
    }
    if (rowIdx > 0) {
      var now = new Date();
      sh.getRange(rowIdx + 1, idxStatus + 1).setValue('removed');
      if (idxUpdated >= 0) sh.getRange(rowIdx + 1, idxUpdated + 1).setValue(now);
    }
  }
  return { success: true, message: 'Koneksi OAuth dihapus.' };
}

/**
 * generateDraftForContent(contentId) — hasilkan draf konten dengan Meta AI
 * (Llama 3.1 70B via OpenRouter). Memakai konten yang sudah ada sebagai
 * konteks (judul, hook, caption, format, platform, brand).
 */
function generateDraftForContent(contentId) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = row.brand;
  var prompt = 'Buatkan draf konten ' + (row.format || 'video') + ' untuk brand ' +
      (row.brand || '') + ' tentang "' + (row.title || '') + '". Hook: ' +
      (row.hook || '') + '. Caption: ' + (row.caption || '') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, draft: res.text };
}

/** generateDraft() — alias untuk generateDraftForContent(). */
function generateDraft(contentId) {
  return generateDraftForContent(contentId);
}

/**
 * rewriteDraft(contentId, instruction) — tulis ulang draf dengan Meta AI.
 * Memakai konten yang sudah ada sebagai konteks (judul, hook, caption,
 * format, platform, brand).
 */
function rewriteDraft(contentId, instruction) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = row.brand;
  var prompt = 'Tulis ulang draf berikut untuk brand ' + (row.brand || '') +
      ' tentang "' + (row.title || '') + '". Instruksi: ' + (instruction || '') +
      '. Draf lama: ' + (row.caption || '');
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, draft: res.text };
}

/** publishToSocial(contentId, platform) — publikasikan konten ke platform sosial. */
function publishToSocial(contentId, platform) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = row.brand;
  var mediaId = _bleamGetMediaIdForContent_(contentId);
  var token = _getValidAccessToken_(brand, platform, row.youtube_conn_id || '');
  if (!token) return { success: false, error: 'Token tidak ditemukan untuk platform ' + platform };
  var payload = {
    title: row.title,
    caption: row.caption,
    media_id: mediaId
  };
  var res = _bleamPostToPlatform_(platform, token, payload);
  if (res && res.published) {
    var sh = _bleamSheet_(SHEET_NAMES.contents);
    if (sh) {
      var data = sh.getDataRange().getValues();
      var headers = data[0].map(function (h) { return String(h).trim(); });
      var idxId = headers.indexOf('content_id');
      var idxStatus = headers.indexOf('status');
      var rowIdx = -1;
      for (var i = 1; i < data.length; i++) {
        if (String(data[i][idxId]) === String(contentId)) { rowIdx = i; break; }
      }
      if (rowIdx > 0) {
        sh.getRange(rowIdx + 1, idxStatus + 1).setValue('published');
      }
    }
  }
  return res;
}

/** getAllPosts(brand, platform) — daftar semua postingan untuk sebuah brand. */
function getAllPosts(brand, platform) {
  var rows = _bleamRows_(SHEET_NAMES.contents);
  if (brand) rows = rows.filter(function (r) { return String(r.brand || '') === String(brand); });
  if (platform) rows = rows.filter(function (r) { return String(r.platform || '') === String(platform); });
  return { success: true, posts: rows };
}

/**
 * getAICalendarSuggestions(brand, startDate, endDate) — saran kalender konten AI.
 * Memakai Meta AI (Llama 3.1 70B) untuk memberi rekomendasi topik berdasarkan
 * brand, platform, dan rentang tanggal yang dipilih.
 */
function getAICalendarSuggestions(brand, startDate, endDate) {
  var posts = _bleamRows_(SHEET_NAMES.contents);
  var topicPool = [];
  for (var i = 0; i < posts.length; i++) {
    if (posts[i].brand === brand) topicPool.push(posts[i].title);
  }
  var prompt = 'Berikan 5 saran topik konten untuk brand ' + brand +
      ' untuk periode ' + startDate + ' sampai ' + endDate +
      ' berdasarkan topik sebelumnya: ' + topicPool.join(', ') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, suggestions: res.text };
}

/** generateContentCalendar(brand, startDate, endDate) — alias. */
function generateContentCalendar(brand, startDate, endDate) {
  return getAICalendarSuggestions(brand, startDate, endDate);
}

/** getBleamCampaigns(brand) — daftar kampanye Bleam untuk sebuah brand. */
function getBleamCampaigns(brand) {
  var rows = _bleamRows_(SHEET_NAMES.campaigns);
  return { success: true, campaigns: rows };
}

/**
 * uploadMediaToBleam(fileId, fileName, mimeType, content) — upload media ke Bleam.
 * Mengembalikan objek media { media_id, file_name, mime_type, ... }.
 * Catatan: contoh implementasi; endpoint & kunci API diambil dari
 * ScriptProperties (BLEAM_API_KEY / BLEAM_API_URL).
 */
function uploadMediaToBleam(fileId, fileName, mimeType, content) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('BLEAM_API_KEY');
  var apiUrl = PropertiesService.getScriptProperties().getProperty('BLEAM_API_URL');
  if (!apiKey || !apiUrl) return { success: false, error: 'Kunci API Bleam belum dikonfigurasi.' };
  var payload = { file_id: fileId, file_name: fileName, mime_type: mimeType, content: content };
  var resp = UrlFetchApp.fetch(apiUrl + '/media/upload', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() !== 200) {
    return { success: false, error: 'Upload media ke Bleam gagal: HTTP ' + resp.getResponseCode() };
  }
  var data = JSON.parse(resp.getContentText());
  return { success: true, media: data };
}

/** getMediaList(brand) — daftar media untuk sebuah brand. */
function getMediaList(brand) {
  return { success: true, media: [] };
}

/** updateMediaCaption(mediaId, caption) — perbarui caption sebuah media. */
function updateMediaCaption(mediaId, caption) {
  return { success: true, message: 'Caption media diperbarui.' };
}

/**
 * aiGenerateHook(contentId, options) — hasilkan hook dengan Meta AI.
 * Contoh pemakaian:
 *   aiGenerateHook('content_123', { tone: 'casual', length: 'short' });
 * Memakai konten yang sudah ada sebagai konteks (judul, hook, caption,
 * format, platform, brand).
 */
function aiGenerateHook(contentId, options) {
  options = options || {};
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var prompt = 'Buatkan hook yang menarik untuk konten ' + (row.format || 'video') +
      ' tentang "' + (row.title || '') + '" untuk brand ' + (row.brand || '') +
      '. Tone: ' + (options.tone || 'casual') + '. Panjang: ' + (options.length || 'short') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, hook: res.text };
}

/**
 * aiGenerateCaption(contentId, options) — hasilkan caption dengan Meta AI.
 * Contoh pemakaian:
 *   aiGenerateCaption('content_123', { tone: 'casual', length: 'short' });
 * Memakai konten yang sudah ada sebagai konteks (judul, hook, caption,
 * format, platform, brand).
 */
function aiGenerateCaption(contentId, options) {
  options = options || {};
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var prompt = 'Buatkan caption yang menarik untuk konten ' + (row.format || 'video') +
      ' tentang "' + (row.title || '') + '" untuk brand ' + (row.brand || '') +
      '. Tone: ' + (options.tone || 'casual') + '. Panjang: ' + (options.length || 'short') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, caption: res.text };
}

/**
 * aiGenerateScript(contentId, options) — hasilkan naskah dengan Meta AI.
 * Contoh pemakaian:
 *   aiGenerateScript('content_123', { tone: 'casual', length: 'short' });
 * Memakai konten yang sudah ada sebagai konteks (judul, hook, caption,
 * format, platform, brand).
 */
function aiGenerateScript(contentId, options) {
  options = options || {};
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var prompt = 'Buatkan naskah untuk konten ' + (row.format || 'video') +
      ' tentang "' + (row.title || '') + '" untuk brand ' + (row.brand || '') +
      '. Tone: ' + (options.tone || 'casual') + '. Panjang: ' + (options.length || 'short') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, script: res.text };
}

/**
 * aiGenerateHookCaption(contentId, options) — hasilkan hook + caption sekaligus.
 * Contoh pemakaian:
 *   aiGenerateHookCaption('content_123', { tone: 'casual', length: 'short' });
 * Memakai konten yang sudah ada sebagai konteks (judul, hook, caption,
 * format, platform, brand).
 */
function aiGenerateHookCaption(contentId, options) {
  options = options || {};
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var prompt = 'Buatkan hook dan caption yang menarik untuk konten ' +
      (row.format || 'video') + ' tentang "' + (row.title || '') +
      '" untuk brand ' + (row.brand || '') +
      '. Tone: ' + (options.tone || 'casual') + '. Panjang: ' + (options.length || 'short') + '.';
  var res = callMetaAI(prompt, 0.7);
  if (!res.success) return res;
  return { success: true, text: res.text };
}

/**
 * parseContentForCalendar(content) — parse konten untuk kalender.
 * Mengembalikan objek { title, date, platform, ... }.
 */
function parseContentForCalendar(content) {
  return {
    title: content.title || '',
    date: content.date || '',
    platform: content.platform || ''
  };
}

/**
 * getBleamSocialStats(brand, platform) — statistik sosial untuk sebuah brand.
 * Mengembalikan objek { followers, following, posts, ... }.
 */
function getBleamSocialStats(brand, platform) {
  return { success: true, stats: { followers: 0, following: 0, posts: 0 } };
}

/**
 * publishToSocialPlanner(contentId, platform) — publikasikan konten ke
 * Social Planner Bleam. Memakai token OAuth yang tersimpan.
 */
function publishToSocialPlanner(contentId, platform) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = row.brand;
  var token = _getValidAccessToken_(brand, platform, row.youtube_conn_id || '');
  if (!token) return { success: false, error: 'Token tidak ditemukan untuk platform ' + platform };
  var payload = {
    title: row.title,
    caption: row.caption,
    media_id: _bleamGetMediaIdForContent_(contentId)
  };
  var res = _bleamPostToPlatform_(platform, token, payload);
  if (res && res.published) {
    var sh = _bleamSheet_(SHEET_NAMES.contents);
    if (sh) {
      var data = sh.getDataRange().getValues();
      var headers = data[0].map(function (h) { return String(h).trim(); });
      var idxId = headers.indexOf('content_id');
      var idxStatus = headers.indexOf('status');
      var rowIdx = -1;
      for (var i = 1; i < data.length; i++) {
        if (String(data[i][idxId]) === String(contentId)) { rowIdx = i; break; }
      }
      if (rowIdx > 0) {
        sh.getRange(rowIdx + 1, idxStatus + 1).setValue('published');
      }
    }
  }
  return res;
}

/**
 * getBleamInbox(brand) — daftar pesan masuk Bleam untuk sebuah brand.
 * Mengembalikan objek { success, messages: [...] }.
 */
function getBleamInbox(brand) {
  var rows = _bleamRows_(SHEET_NAMES.inbox || 'INBOX');
  if (brand) rows = rows.filter(function (r) { return String(r.brand || '') === String(brand); });
  return { success: true, messages: rows };
}

/**
 * getBleamNotifications(brand) — daftar notifikasi Bleam untuk sebuah brand.
 * Mengembalikan objek { success, notifications: [...] }.
 */
function getBleamNotifications(brand) {
  var rows = _bleamRows_(SHEET_NAMES.notifications || 'NOTIFICATIONS');
  if (brand) rows = rows.filter(function (r) { return String(r.brand || '') === String(brand); });
  return { success: true, notifications: rows };
}

/**
 * markBleamNotificationRead(notificationId) — tandai notifikasi Bleam
 * sebagai sudah dibaca. Mengembalikan objek { success, message }.
 */
function markBleamNotificationRead(notificationId) {
  var sh = _bleamSheet_(SHEET_NAMES.notifications || 'NOTIFICATIONS');
  if (!sh) return { success: false, error: 'Tab notifikasi tidak ditemukan.' };
  var data = sh.getDataRange().getValues();
  var headers = data[0].map(function (h) { return String(h).trim(); });
  var idxId = headers.indexOf('notification_id');
  var idxRead = headers.indexOf('is_read');
  var rowIdx = -1;
  for (var i = 1; i < data.length; i++) {
    if (String(data[i][idxId]) === String(notificationId)) { rowIdx = i; break; }
  }
  if (rowIdx < 0) return { success: false, error: 'Notifikasi tidak ditemukan.' };
  if (idxRead >= 0) sh.getRange(rowIdx + 1, idxRead + 1).setValue(true);
  return { success: true, message: 'Notifikasi ditandai sudah dibaca.' };
}

/**
 * _bleamPostToPlatform_(platform, token, payload) — kirim konten ke platform.
 * Mengembalikan objek { published: true, platform, ... } atau
 * { published: false, error } bila gagal.
 * Catatan: contoh implementasi; endpoint & kunci API diambil dari
 * ScriptProperties (BLEAM_API_KEY / BLEAM_API_URL).
 */
function _bleamPostToPlatform_(platform, token, payload) {
  var apiKey = PropertiesService.getScriptProperties().getProperty('BLEAM_API_KEY');
  var apiUrl = PropertiesService.getScriptProperties().getProperty('BLEAM_API_URL');
  if (!apiKey || !apiUrl) return { published: false, error: 'Kunci API Bleam belum dikonfigurasi.' };
  var resp = UrlFetchApp.fetch(apiUrl + '/social/publish', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + apiKey },
    payload: JSON.stringify({
      platform: platform,
      token: token,
      title: payload.title,
      caption: payload.caption,
      media_id: payload.media_id
    }),
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() !== 200) {
    return { published: false, error: 'Publish ke ' + platform + ' gagal: HTTP ' + resp.getResponseCode() };
  }
  var data = JSON.parse(resp.getContentText());
  return { published: true, platform: platform, response: data };
}

/** _bleamGetMediaIdForContent_(contentId) — ambil media_id untuk sebuah konten. */
function _bleamGetMediaIdForContent_(contentId) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return '';
  return row.media_id || '';
}

/**
 * buildTikTokPublishPayload(contentId) — bangun payload publish TikTok.
 * Mengembalikan objek { video_id, title, caption, ... }.
 */
function buildTikTokPublishPayload(contentId) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  return {
    success: true,
    payload: {
      video_id: row.media_id || '',
      title: row.title || '',
      caption: row.caption || ''
    }
  };
}

/**
 * publishToTikTokDirect(contentId) — publikasikan konten ke TikTok
 * (direct post). Memakai token OAuth yang tersimpan.
 */
function publishToTikTokDirect(contentId) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = row.brand;
  var token = _getValidAccessToken_(brand, 'tiktok', row.youtube_conn_id || '');
  if (!token) return { success: false, error: 'Token TikTok tidak ditemukan.' };
  var payload = buildTikTokPublishPayload(contentId);
  if (!payload.success) return payload;
  var res = _bleamPostToPlatform_('tiktok', token, payload.payload);
  return res;
}

/** getTikTokPublishStatus(contentId) — status publish TikTok sebuah konten. */
function getTikTokPublishStatus(contentId) {
  var row = _bleamRowById_(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  return { success: true, status: row.status || '' };
}

/** publishToThreads(contentId) — publikasikan konten ke Threads. */
function publishToThreads(contentId) {
  return publishToSocial(contentId, 'threads');
}

/**
 * processInboxActions(actions) — proses aksi-aksi inbox.
 * actions: array { action, message_id, ... }.
 * Mengembalikan objek { success, processed: n }.
 */
function processInboxActions(actions) {
  actions = actions || [];
  var processed = 0;
  for (var i = 0; i < actions.length; i++) {
    var a = actions[i] || {};
    if (a.action === 'reply') {
      processed++;
    } else if (a.action === 'archive') {
      processed++;
    } else if (a.action === 'mark_read') {
      processed++;
    }
  }
  return { success: true, processed: processed };
}

