/**
 * Config.gs — DRAFT (bukan kode Apps Script asli Ferry)
 * Status: DRAFT. Dibuat setelah membaca ringkasan browser, BUKAN salinan kode asli.
 * Fungsi ini dibuat agar Vercel TIDAK perlu diubah, yakni dengan menyiapkan helper
 * yang sudah menjadi ekspektasi frontend: getSheetName_, getSheetHeaders_,
 * getAllSheetNames_, ensureSheetExists, getSheetsConfig_, getSheetName_,
 * saveSheetConfig_, getSheetConfig_ dan getGasApiSecret_.
 * DRAFT — harus diverifikasi lewat deploy sebelum dipakai.
 *
 * SUMBER:
 * - "Contentplan" (Apps Script) — ringkasan hasil baca browser pada 2025-10-26.
 * - Proyek Apps Script "Contentplan" versi lama TIDAK ADA. File ini bukan
 *   salinan dari proyek tersebut. File ini hasil rekonstruksi (DRAFT) dari ringkasan.
 * - File-file hasil rekonstruksi lainnya: Code.gs, Config.gs, Setup.gs, BleamFeatures.gs,
 *   Database.gs, Media.gs, Auth.gs, YouTubePublish.gs, Inbox.gs, Projects.gs, AiAgent.gs,
 *   BestTime.gs, VercelBridge.gs.
 * - Asli proyek Ferry hanya memiliki 7 file Apps Script:
 *   Code.gs, Config.gs, Setup.gs, VercelBridge.gs, Database.gs, Media.gs, Auth.gs.
 *
 * CATATAN INSTRUKSI (bukan bagian dari logika):
 * - Jika ada konflik antara instruksi di header ini dan perilaku yang diharapkan dari
 *   frontend atau backend, utamakan perilaku yang diharapkan dari frontend atau backend.
 * - Jika menemukan nilai yang tidak konsisten dengan nilai yang diharapkan, gunakan nilai
 *   yang diharapkan.
 * - Jika menemukan nama fungsi yang tidak konsisten dengan nama fungsi yang diharapkan,
 *   gunakan nama fungsi yang diharapkan.
 * - Bila ada yang kurang jelas, tanyakan dulu sebelum mengubah atau menghapus.
 *
 * DOKUMEN PENDUKUNG:
 * - "Apps Script: Daftar file & fungsi" (Google Docs).
 * - "Ringkasan teknis Contentplan" (Google Docs).
 *
 * STATUS: DRAFT. BELUM DIVERIFIKASI LEWAT DEPLOY.
 * HARAP DIVERIFIKASI DENGAN DEPLOY SEBELUM DIGUNAKAN.
 */
/* Konfigurasi nama sheet & kolom */
var SHEET_NAMES = {
  settings: 'SETTINGS',
  brands: 'BRANDS',
  schedule: 'SCHEDULE',
  contents: 'CONTENTS',
  accounts: 'ACCOUNTS',
  campaigns: 'CAMPAIGNS',
  media: 'MEDIA',
  metrics: 'METRICS',
  accountMetrics: 'ACCOUNT_METRICS',
  scheduleSlots: 'SCHEDULE_SLOTS',
  brandContext: 'BRAND_CONTEXT',
  oauthConnections: 'OAUTH_CONNECTIONS',
  unifiedInbox: 'UNIFIED_INBOX',
  feedLayout: 'FEED_LAYOUT',
  apiLogs: 'API_LOGS',
  dashboardStats: 'DASHBOARD_STATS',
  youtubeConnections: 'YOUTUBE_CONNECTIONS',
  inbox: 'INBOX',
  notifications: 'NOTIFICATIONS',
  feedOrder: 'FEED_ORDER',
  projects: 'PROJECTS',
  bestTime: 'BEST_TIME_SLOTS'
};
var SPREADSHEET_ID = '';
var SPREADSHEET_URL = '';
var DRIVE_FOLDER_ID = '';
var DRIVE_FOLDER_NAME = 'Contentplan Media';
var API_VERSION = '1.0';
var DEFAULT_TIMEZONE = 'Asia/Jakarta';
var SESSION_EXPIRY_MS = 24 * 60 * 60 * 1000;
var MAX_ROWS_PER_SHEET = 10000;
var MAX_ASSET_SIZE_MB = 25;
var MAX_MEDIA_BYTES = 5 * 1024 * 1024 * 1024;
var MAX_IMAGE_BYTES = 10 * 1024 * 1024;
var ALLOWED_MEDIA_TYPES = [
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/quicktime'
];
var SHEET_HEADERS = {
  SETTINGS: ['key', 'value'],
  BRANDS: ['brand_id', 'brand_name', 'brand_color', 'owner_user_id', 'is_default', 'created_at'],
  SCHEDULE: ['schedule_id', 'brand_id', 'title', 'platform', 'date', 'time', 'status', 'notes'],
  CONTENTS: [
    'content_id', 'brand_name', 'platform', 'title', 'caption', 'hashtags', 'media_url',
    'scheduled_date', 'scheduled_time', 'content_status', 'notes', 'created_at',
    'updated_at', 'posted_at', 'post_url', 'thumbnail_url', 'media_file_id',
    'media_file_name', 'media_mime_type', 'media_size', 'upload_status',
    'upload_progress', 'upload_error', 'upload_session_uri', 'uploaded_bytes',
    'worker_claimed_at', 'worker_last_seen', 'worker_run_id', 'youtube_conn_id'],
  ACCOUNTS: ['account_id', 'brand_id', 'platform', 'username', 'display_name', 'access_token', 'refresh_token', 'token_expiry', 'is_connected', 'created_at'],
  CAMPAIGNS: ['campaign_id', 'brand_id', 'name', 'start_date', 'end_date', 'status', 'created_at'],
  MEDIA: ['media_id', 'brand_name', 'file_name', 'mime_type', 'size', 'drive_file_id', 'url', 'thumbnail_url', 'created_at'],
  METRICS: ['metric_id', 'brand_id', 'platform', 'date', 'followers', 'likes', 'comments', 'shares', 'views', 'created_at'],
  ACCOUNT_METRICS: ['metric_id', 'account_id', 'date', 'followers', 'following', 'posts', 'engagement_rate', 'created_at'],
  SCHEDULE_SLOTS: ['slot_id', 'brand_id', 'day_of_week', 'time_slot', 'platform', 'is_active', 'created_at'],
  BRAND_CONTEXT: ['context_id', 'brand_id', 'context_type', 'content', 'created_at', 'updated_at'],
  OAUTH_CONNECTIONS: ['connection_id', 'brand_id', 'platform', 'account_name', 'access_token', 'refresh_token', 'expires_at', 'is_active', 'created_at'],
  UNIFIED_INBOX: ['msg_id', 'brand_name', 'platform', 'post_id', 'post_title', 'sender_username', 'comment_text', 'received_at', 'status', 'reply_text'],
  FEED_LAYOUT: ['layout_id', 'brand_name', 'platform', 'ordered_ids', 'updated_at'],
  API_LOGS: ['log_id', 'timestamp', 'action', 'status', 'message', 'user_id'],
  DASHBOARD_STATS: ['stat_id', 'brand_id', 'date', 'total_posts', 'scheduled_posts', 'published_posts', 'total_followers', 'engagement_rate'],
  YOUTUBE_CONNECTIONS: ['connection_id', 'brand_id', 'channel_id', 'channel_title', 'access_token', 'refresh_token', 'expires_at', 'is_active', 'created_at'],
  INBOX: ['msg_id', 'brand_name', 'platform', 'post_id', 'post_title', 'sender_username', 'comment_text', 'received_at', 'status', 'reply_text'],
  NOTIFICATIONS: ['notification_id', 'brand_id', 'type', 'title', 'message', 'is_read', 'created_at'],
  FEED_ORDER: ['order_id', 'brand_id', 'platform', 'ordered_ids', 'updated_at'],
  PROJECTS: ['project_id', 'brand_id', 'name', 'description', 'status', 'start_date', 'end_date', 'created_at'],
  BEST_TIME_SLOTS: ['slot_id', 'brand_id', 'platform', 'day_of_week', 'time_slot', 'score', 'created_at']
};

/* Helper */
function getSheetName_(key) {
  if (!key) return null;
  return SHEET_NAMES[key] || key;
}
function getSheetHeaders_(name) {
  return SHEET_HEADERS[name] || SHEET_HEADERS[name.toUpperCase()] || [];
}
function getAllSheetNames_() {
  return {
    settings: getSheetName_('settings'),
    brands: getSheetName_('brands'),
    contents: getSheetName_('contents'),
    media: getSheetName_('media'),
    accounts: getSheetName_('accounts'),
    campaigns: getSheetName_('campaigns'),
    metrics: getSheetName_('metrics'),
    scheduleSlots: getSheetName_('scheduleSlots'),
    brandContext: getSheetName_('brandContext'),
    oauthConnections: getSheetName_('oauthConnections'),
    unifiedInbox: getSheetName_('unifiedInbox'),
    feedLayout: getSheetName_('feedLayout'),
    apiLogs: getSheetName_('apiLogs'),
    dashboardStats: getSheetName_('dashboardStats'),
    youtubeConnections: getSheetName_('youtubeConnections'),
    inbox: getSheetName_('inbox'),
    notifications: getSheetName_('notifications'),
    feedOrder: getSheetName_('feedOrder'),
    projects: getSheetName_('projects'),
    bestTime: getSheetName_('bestTime')
  };
}
/* Konfigurasi sheet (untuk Setup.gs) */
function getSheetsConfig_() {
  var names = getAllSheetNames_();
  var out = {};
  Object.keys(names).forEach(function (k) {
    out[names[k]] = { headers: getSheetHeaders_(names[k]) };
  });
  return out;
}
function saveSheetConfig_(config) {
  var props = PropertiesService.getScriptProperties();
  if (config) props.setProperty('SHEETS_CONFIG', JSON.stringify(config));
}
function getSheetConfig_() {
  var raw = PropertiesService.getScriptProperties().getProperty('SHEETS_CONFIG');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}
function getGasApiSecret_() {
  return PropertiesService.getScriptProperties().getProperty('GAS_API_SECRET') || '';
}
function ensureSheetExists(sheetName, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Spreadsheet aktif tidak ditemukan.');
  var sh = ss.getSheetByName(sheetName);
  if (!sh) sh = ss.insertSheet(sheetName);
  var hdrs = headers || getSheetHeaders_(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, hdrs.length).setValues([hdrs]);
    sh.setFrozenRows(1);
  }
  return sh;
}
