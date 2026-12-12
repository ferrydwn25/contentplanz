/**
 * Config.gs — konfigurasi global Contentplan GAS backend.
 *
 * DRAFT — BELUM DI-DEPLOY. File ini salinan kerja lokal untuk ditinjau
 * sebelum ditempel ke project Apps Script yang sebenarnya.
 *
 * Semua nilai rahasia (secret API, token OAuth) HANYA dibaca dari
 * Script Properties. JANGAN pernah menuliskan nilai rahasia di file ini.
 *
 * Script Properties yang dipakai:
 *   GAS_API_SECRET        secret bersama Vercel <-> GAS
 *   SPREADSHEET_ID        id spreadsheet database (opsional; bila kosong
 *                         memakai spreadsheet aktif/terikat)
 *   OAUTH_<brand>_<platform>_<platform_user_id>
 *                         token OAuth per-koneksi (JSON), ditulis oleh
 *                         saveOAuthConnection di VercelBridge.gs
 *   GEMINI_API_KEY        kunci API Gemini untuk fitur AI (opsional)
 */

var APP_NAME = 'Contentplan';
var APP_VERSION = '0.1.0-draft';
var TIMEZONE = 'Asia/Jakarta';

/* Batas ukuran media yang boleh diproses GAS (base64 lewat JSON).
   5 GB: video 1-5 GB boleh masuk Perpustakaan Aset; upload-nya sendiri
   lewat resumable session langsung ke Drive (Media.gs), bukan lewat GAS. */
var MAX_MEDIA_BYTES = 5 * 1024 * 1024 * 1024;

/* Ekstensi/mime yang diterima untuk unggahan media. */
var ALLOWED_MEDIA_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/quicktime',
  'video/webm'
];

/* Nama-nama sheet di spreadsheet database. */
var SHEET_NAMES = {
  /* 16 — sesuai daftar sheet database Contentplan */
  settings: 'SETTINGS',
  accounts: 'ACCOUNTS',
  contents: 'CONTENTS',
  contentMetrics: 'CONTENT_METRICS',
  accountMetrics: 'ACCOUNT_METRICS',
  campaigns: 'CAMPAIGNS',
  mediaLibrary: 'MEDIA_LIBRARY',
  importLog: 'IMPORT_LOG',
  activityLog: 'ACTIVITY_LOG',
  notifications: 'NOTIFICATIONS',
  scheduleSlots: 'SCHEDULE_SLOTS',
  brandContext: 'BRAND_CONTEXT',
  oauthConnections: 'OAUTH_CONNECTIONS',
  inbox: 'UNIFIED_INBOX',
  users: 'USERS',
  sessions: 'SESSIONS',
  feedLayout: 'FEED_LAYOUT'
};

/* Header kolom tiap sheet (baris pertama). Dipakai Setup.gs untuk
   membuat sheet yang belum ada dan Database.gs untuk memetakan baris. */
var SHEET_HEADERS = {
  SETTINGS: ['key', 'value', 'description', 'updated_at'],
  ACCOUNTS: ['account_id', 'brand', 'platform', 'username', 'display_name', 'profile_url', 'avatar_url', 'followers', 'following', 'posts_count', 'status', 'notes', 'created_at', 'updated_at'],
  CONTENTS: ['content_id', 'account_id', 'brand', 'platform', 'type', 'title', 'caption', 'hashtags', 'media_url', 'thumbnail_url', 'scheduled_date', 'scheduled_time', 'timezone', 'status', 'content_status', 'approval_status', 'published_at', 'published_url', 'external_post_id', 'error_message', 'retry_count', 'notes', 'created_by', 'created_at', 'updated_at', 'youtube_conn_id', 'large_upload', 'worker_run_id', 'worker_claimed_at', 'worker_last_seen', 'worker_progress', 'worker_error', 'publish_attempts', 'last_attempt_at', 'next_attempt_at'],
  CONTENT_METRICS: ['metric_id', 'content_id', 'brand', 'platform', 'posted_hour', 'posted_day', 'views', 'likes', 'comments', 'shares', 'saves', 'impressions', 'engagement_rate', 'source', 'recorded_at', 'created_at', 'updated_at'],
  ACCOUNT_METRICS: ['metric_id', 'account_id', 'brand', 'platform', 'date', 'followers', 'following', 'posts', 'engagement_rate', 'reach', 'impressions', 'source', 'created_at', 'updated_at'],
  CAMPAIGNS: ['campaign_id', 'brand', 'name', 'description', 'objective', 'start_date', 'end_date', 'status', 'budget', 'created_by', 'created_at', 'updated_at'],
  MEDIA_LIBRARY: ['media_id', 'brand', 'file_name', 'file_url', 'drive_file_id', 'mime_type', 'size_bytes', 'width', 'height', 'duration_seconds', 'type', 'tags', 'uploaded_by', 'created_at', 'updated_at'],
  IMPORT_LOG: ['import_id', 'brand', 'source', 'file_name', 'total_rows', 'success_rows', 'failed_rows', 'status', 'error_message', 'imported_by', 'created_at'],
  ACTIVITY_LOG: ['log_id', 'actor_email', 'action', 'entity_type', 'entity_id', 'details', 'created_at'],
  NOTIFICATIONS: ['notification_id', 'brand', 'user_email', 'title', 'message', 'type', 'is_read', 'link', 'created_at', 'read_at'],
  SCHEDULE_SLOTS: ['slot_id', 'brand', 'platform', 'day_of_week', 'time', 'timezone', 'is_active', 'created_at', 'updated_at'],
  BRAND_CONTEXT: ['brand', 'context', 'updated_by', 'updated_at'],
  OAUTH_CONNECTIONS: ['connection_id', 'brand', 'platform', 'platform_user_id', 'platform_username', 'scopes', 'status', 'connected_at', 'expires_at', 'last_refresh_at', 'created_at', 'updated_at'],
  UNIFIED_INBOX: ['message_id', 'brand', 'platform', 'account_id', 'thread_id', 'sender_name', 'sender_username', 'sender_avatar', 'message', 'received_at', 'is_read', 'reply_status', 'reply_text', 'replied_at', 'external_message_id', 'external_thread_id', 'created_at', 'updated_at'],
  USERS: ['user_id', 'email', 'name', 'role', 'brand_access', 'status', 'last_login_at', 'created_at', 'updated_at'],
  SESSIONS: ['session_id', 'user_id', 'email', 'token_hash', 'expires_at', 'created_at', 'last_seen_at'],
  FEED_LAYOUT: ['layout_id', 'brand', 'platform', 'content_ids', 'updated_by', 'updated_at']
};

/* --- akses Script Properties --- */

function getProp_(key) {
  return PropertiesService.getScriptProperties().getProperty(key);
}

function setProp_(key, value) {
  PropertiesService.getScriptProperties().setProperty(key, value);
}

function deleteProp_(key) {
  PropertiesService.getScriptProperties().deleteProperty(key);
}

/* --- secret API --- */

function getSecret_() {
  return getProp_('GAS_API_SECRET') || '';
}

function getGeminiApiKey_() {
  return getProp_('GEMINI_API_KEY') || '';
}

/* Perbandingan secret waktu-konstan (hindari timing attack sederhana). */
function secretsEqual_(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function validateSecret(secret) {
  return secretsEqual_(String(secret || ''), getSecret_());
}

/* --- akses spreadsheet --- */

function getSpreadsheet_() {
  var id = getProp_('SPREADSHEET_ID');
  if (id) return SpreadsheetApp.openById(id);
  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (!active) throw new Error('SPREADSHEET_ID belum diatur di Script Properties dan tidak ada spreadsheet aktif.');
  return active;
}

function getSheet_(name) {
  var sheet = getSpreadsheet_().getSheetByName(name);
  if (!sheet) throw new Error('Sheet tidak ditemukan: ' + name);
  return sheet;
}

function getSheetOrCreate_(name, headers) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    if (headers && headers.length) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
    }
  }
  return sheet;
}
