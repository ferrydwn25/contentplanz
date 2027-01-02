/**
 * Action data ContentPlanz (Fase 2 migrasi) — pengganti VercelBridge.gs,
 * sebagian Code.gs/Media.gs, dan fungsi baca BleamFeatures v17, di atas
 * Supabase (PostgREST lewat ctx.db). Nama action dan bentuk respons
 * {success, ...} meniru GAS supaya frontend berubah minimal.
 *
 * Catatan perilaku yang sengaja dipertahankan / diperbaiki:
 * - bootstrap dual keys persis getFullVercelBootstrapData (lama + baru),
 *   TANPA token: oauth_connections di skema baru memang hanya metadata.
 * - CRUD generik create/update/delete/get_data: allowlist tab lama GAS
 *   dipetakan ke tabel Supabase. OAUTH_CONNECTIONS hanya boleh dibaca
 *   (metadata), tidak pernah ditulis lewat CRUD generik. Tabel sensitif
 *   (oauth_tokens, profiles tulis, activity_log tulis, USERS/SESSIONS)
 *   dan tab tak dikenal ditolak dengan error jelas.
 * - save_composer_post: autoQueue=true berarti "jadwalkan ke slot kosong
 *   berikutnya" (maksud frontend: tombol btn-save-queue mengirim true,
 *   btn-save-manual mengirim false). KEPUTUSAN Fase 6 (13 Des 2026):
 *   TIDAK dibalik seperti router GAS arsip yang meneruskan
 *   !body.autoQueue. Membalik membuat tombol berlabel antre malah
 *   menyimpan manual dan sebaliknya — itu bug GAS, bukan perilaku yang
 *   dipertahankan. Dibuktikan tes unit: true menjadwalkan slot,
 *   false tidak. scheduled_time selalu dinormalisasi 'HH:MM' dua digit.
 * - upload_asset: jalur Drive lama tidak diport (Worker tidak punya
 *   kredensial Drive Ferry). Base64 kecil disimpan ke Supabase Storage
 *   HANYA bila env SUPABASE_STORAGE_BUCKET terisi; selain itu gagal jujur.
 * - init_drive_upload/finalize_drive_upload (Fase 6): proxy jembatan
 *   GAS (lib/gas-bridge.js) ke initDriveUpload/finalizeDriveUpload
 *   GAS lama, kontrak frontend sama persis (init {fileName,mimeType,
 *   fileSize} -> {uploadUrl,fileId}; browser PUT chunk 8 MB langsung
 *   ke Drive; finalize {fileId,fileName,mimeType,brandName}).
 *   Cap GAS MAX_MEDIA_BYTES = 5 GB. Finalize yang sukses di GAS juga
 *   di-upsert ke media_library Supabase supaya aset tampil di
 *   dashboard baru; kegagalan catat Supabase dilaporkan sebagai
 *   warning, tidak menyembunyikan sukses Drive. Jembatan tidak
 *   tersedia = gagal jelas.
 */
import {
  fail,
  fetchWithTimeout,
  jakartaParts,
  newId,
  normalizeTime,
  pick,
} from "../lib/util.js";
import { eq } from "../lib/supabase.js";
import { postGasAction } from "../lib/gas-bridge.js";
import {
  normalizeTikTokOptions,
  validateTikTokOptions,
} from "../publish/tiktok.js";

/* ------------------------------------------------------------------ */
/* Skema kolom per tabel (allowlist sanitasi; sumber: 0001 + 0002).    */
/* Tipe khusus: bool/int/num/date/time/json ditangani sanitizeRow.     */
/* ------------------------------------------------------------------ */

const COLUMNS = {
  settings: {
    setting_key: "text", setting_value: "text", description: "text",
    created_at: "ts", updated_at: "ts",
  },
  accounts: {
    account_id: "text", brand_name: "text", platform: "text",
    account_name: "text", username: "text", profile_url: "text",
    niche: "text", account_type: "text", target_followers: "int",
    current_followers: "int", account_status: "text", notes: "text",
    created_at: "ts", updated_at: "ts",
  },
  contents: {
    content_id: "text", brand_name: "text", account_id: "text",
    platform: "text", campaign_id: "text", content_title: "text",
    content_description: "text", content_pillar: "text",
    content_type: "text", content_format: "text",
    content_category: "text", caption: "text", hashtag: "text",
    script: "text", content_reference: "text", production_date: "date",
    scheduled_date: "date", scheduled_time: "time",
    published_date: "ts", content_status: "text", priority: "text",
    responsible_person: "text", video_url: "text", thumbnail_url: "text",
    notes: "text", created_at: "ts", updated_at: "ts",
    youtube_privacy: "text", made_for_kids: "bool",
    platform_post_id: "text", publish_error: "text",
    publish_attempts: "int", next_retry_at: "ts", large_upload: "bool",
    upload_session_uri: "text", uploaded_bytes: "int",
    worker_claimed_at: "ts", worker_last_seen: "ts",
    worker_run_id: "text", youtube_conn_id: "text",
    /* Kolom aditif 0002: */
    published_url: "text", worker_progress: "int", worker_error: "text",
    last_attempt_at: "ts",
    /* Kolom aditif 0004: pilihan panel TikTok composer (privacy
     * manual, allow comment/duet/stitch, commercial disclosure). */
    tiktok_options: "json",
  },
  content_metrics: {
    metric_id: "text", content_id: "text", views: "int", likes: "int",
    comments: "int", shares: "int", saves: "int", brand_name: "text",
    platform: "text", engagement_rate: "num", recorded_at: "ts",
    instagram_media_id: "text", published_at: "ts", created_at: "ts",
    updated_at: "ts",
  },
  account_metrics: {
    metric_id: "text", account_id: "text", date: "date",
    followers: "int", total_views: "int", created_at: "ts",
    updated_at: "ts",
  },
  campaigns: {
    campaign_id: "text", name: "text", start_date: "date",
    end_date: "date", status: "text", created_at: "ts", updated_at: "ts",
  },
  media_library: {
    media_id: "text", brand_name: "text", file_name: "text",
    file_url: "text", type: "text", uploaded_at: "ts",
    created_at: "ts", updated_at: "ts",
  },
  import_log: {
    log_id: "text", date: "ts", status: "text", rows_processed: "int",
    created_at: "ts", updated_at: "ts",
  },
  activity_log: {
    activity_id: "text", timestamp: "ts", action: "text",
    module: "text", details: "text",
  },
  notifications: {
    notif_id: "text", date: "ts", message: "text", is_read: "bool",
    created_at: "ts", updated_at: "ts",
  },
  schedule_slots: {
    slot_id: "text", brand_name: "text", time_slot: "time",
    mon: "bool", tue: "bool", wed: "bool", thu: "bool", fri: "bool",
    sat: "bool", sun: "bool", is_active: "bool", created_at: "ts",
    updated_at: "ts",
  },
  brand_context: {
    brand_id: "text", brand_name: "text", niche: "text",
    target_audience: "text", tone_of_voice: "text",
    product_or_core_hook: "text", mood: "text", guidelines: "text",
    narrative_style: "text", hook_formulas: "text",
    learned_patterns: "text", pillar_learning: "text",
    context_json: "json", created_at: "ts", updated_at: "ts",
  },
  oauth_connections: {
    conn_id: "text", brand_name: "text", platform: "text",
    platform_user_id: "text", username: "text", expires_at: "ts",
    status: "text", connected_at: "ts", created_at: "ts",
    updated_at: "ts",
  },
  unified_inbox: {
    msg_id: "text", brand_name: "text", platform: "text",
    post_id: "text", post_title: "text", sender_username: "text",
    comment_text: "text", reply_text: "text", status: "text",
    received_at: "ts", replied_at: "ts", msg_type: "text",
    parent_id: "text", is_read: "bool", like_count: "int",
    reply_count: "int", is_hidden: "bool", is_deleted: "bool",
    reported: "bool", platform_reply_id: "text", created_at: "ts",
    updated_at: "ts",
  },
  feed_layout: {
    layout_id: "text", brand_name: "text", platform: "text",
    ordered_ids: "json", created_at: "ts", updated_at: "ts",
  },
  profiles: {
    id: "text", username: "text", role: "text", is_active: "bool",
    created_at: "ts", updated_at: "ts",
  },
};

/**
 * Peta tab lama (CRUD_SHEETS GAS) -> tabel Supabase + field id.
 * write:false = hanya boleh dibaca lewat CRUD generik.
 */
const CRUD_TABS = {
  SETTINGS: { table: "settings", idField: "setting_key" },
  ACCOUNTS: { table: "accounts", idField: "account_id" },
  CONTENTS: { table: "contents", idField: "content_id" },
  CONTENT_METRICS: { table: "content_metrics", idField: "metric_id" },
  ACCOUNT_METRICS: { table: "account_metrics", idField: "metric_id" },
  CAMPAIGNS: { table: "campaigns", idField: "campaign_id" },
  MEDIA_LIBRARY: { table: "media_library", idField: "media_id" },
  IMPORT_LOG: { table: "import_log", idField: "log_id" },
  ACTIVITY_LOG: { table: "activity_log", idField: "activity_id", write: false },
  NOTIFICATIONS: { table: "notifications", idField: "notif_id" },
  SCHEDULE_SLOTS: { table: "schedule_slots", idField: "slot_id" },
  BRAND_CONTEXT: { table: "brand_context", idField: "brand_id" },
  OAUTH_CONNECTIONS: { table: "oauth_connections", idField: "conn_id", write: false },
  UNIFIED_INBOX: { table: "unified_inbox", idField: "msg_id" },
  /* Di luar allowlist GAS, tapi dibaca frontend lewat bootstrap saja;
     CRUD generik tetap menolak tulisnya kecuali feed_layout yang memang
     dikelola action save_feed_order/get_feed_order. */
  PROFILES: { table: "profiles", idField: "id", write: false },
};

/** Tab yang ditolak tegas (bukan sekadar "tidak dikenal"). */
const FORBIDDEN_TABS = {
  OAUTH_TOKENS:
    "Tabel oauth_tokens sensitif: token OAuth tidak boleh diakses lewat CRUD generik.",
  USERS:
    "Tab USERS sudah digantikan Supabase Auth + profiles; tidak bisa diakses lewat CRUD generik.",
  SESSIONS:
    "Tab SESSIONS sudah digantikan JWT Supabase Auth; tidak bisa diakses lewat CRUD generik.",
  FEED_LAYOUT:
    "FEED_LAYOUT dikelola lewat save_feed_order/get_feed_order, bukan CRUD generik.",
  PROJECT_TASKS:
    "PROJECT_TASKS dikelola lewat action projects, bukan CRUD generik.",
  PROJECT_COMMENTS:
    "PROJECT_COMMENTS dikelola lewat action projects, bukan CRUD generik.",
};

function resolveTab(rawName) {
  const name = String(rawName || "").trim().toUpperCase();
  if (!name) return { error: "Nama tab wajib diisi (sheet/tab)." };
  if (FORBIDDEN_TABS[name]) return { error: FORBIDDEN_TABS[name] };
  const tab = CRUD_TABS[name];
  if (!tab) return { error: `Tab tidak diizinkan: ${name}.` };
  return { name, ...tab };
}

export function toBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (["true", "1", "yes"].includes(s)) return true;
  if (["false", "0", "no", ""].includes(s)) return false;
  return null;
}

/**
 * Saring payload ke kolom yang dikenal tabel + koersi tipe.
 * '' menjadi null (GAS menulis '' untuk "tidak ada nilai"; Postgres
 * menolak '' untuk FK/tanggal/boolean/angka). Mengembalikan
 * {row} atau {error} untuk nilai yang jelas tidak valid.
 */
export function sanitizeRow(table, payload) {
  const cols = COLUMNS[table];
  if (!cols) return { error: `Tabel tidak dikenal: ${table}.` };
  const row = {};
  for (const [key, value] of Object.entries(payload || {})) {
    const type = cols[key];
    if (!type || value === undefined) continue;
    if (value === null || value === "") {
      row[key] = null;
      continue;
    }
    if (type === "bool") {
      const b = toBool(value);
      if (b === null) return { error: `Nilai boolean tidak valid untuk ${key}: ${value}` };
      row[key] = b;
    } else if (type === "int" || type === "num") {
      const n = Number(value);
      if (!Number.isFinite(n)) return { error: `Nilai angka tidak valid untuk ${key}: ${value}` };
      row[key] = type === "int" ? Math.trunc(n) : n;
    } else if (type === "date") {
      const d = String(value).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
        return { error: `Tanggal tidak valid untuk ${key}: ${value} (harus YYYY-MM-DD).` };
      }
      row[key] = d;
    } else if (type === "time") {
      const t = normalizeTime(value);
      if (!t) return { error: `Jam tidak valid untuk ${key}: ${value} (harus HH:MM).` };
      row[key] = t;
    } else if (type === "json") {
      if (typeof value === "string") {
        try {
          row[key] = JSON.parse(value);
        } catch {
          return { error: `JSON tidak valid untuk ${key}.` };
        }
      } else {
        row[key] = value;
      }
    } else if (type === "ts") {
      row[key] = String(value);
    } else {
      row[key] = typeof value === "string" ? value : String(value);
    }
  }
  return { row };
}

function brandOf(body) {
  const b = pick(body, "brand", "brand_name", "brandName");
  return b === undefined ? "" : String(b).trim();
}

function brandFilterQs(brand) {
  return brand && brand !== "ALL" ? `brand_name=${eq(brand)}` : "";
}

async function selectAll(ctx, table, qs = "") {
  const rows = await ctx.db.select(table, qs);
  return Array.isArray(rows) ? rows : [];
}

/* ------------------------------------------------------------------ */
/* Baca: bootstrap, dashboard, stats, analytics                        */
/* ------------------------------------------------------------------ */

const CONNECTION_COLUMNS =
  "conn_id,brand_name,platform,platform_user_id,username,expires_at,status,connected_at,created_at,updated_at";

async function bootstrap(ctx) {
  const [
    brandContext, slots, contents, media, connections, inbox,
    notifications, settings, accounts, campaigns, metrics,
    accountMetrics, feedOrders,
  ] = await Promise.all([
    selectAll(ctx, "brand_context", "order=created_at.asc"),
    selectAll(ctx, "schedule_slots", "order=created_at.asc"),
    selectAll(ctx, "contents", "order=created_at.asc"),
    selectAll(ctx, "media_library", "order=created_at.asc"),
    selectAll(ctx, "oauth_connections",
      `select=${CONNECTION_COLUMNS}&order=created_at.asc`),
    selectAll(ctx, "unified_inbox", "order=created_at.asc"),
    selectAll(ctx, "notifications", "order=created_at.asc"),
    selectAll(ctx, "settings", "order=setting_key.asc"),
    selectAll(ctx, "accounts", "order=created_at.asc"),
    selectAll(ctx, "campaigns", "order=created_at.asc"),
    selectAll(ctx, "content_metrics", "order=created_at.asc"),
    selectAll(ctx, "account_metrics", "order=created_at.asc"),
    selectAll(ctx, "feed_layout", "order=created_at.asc"),
  ]);
  /* Koneksi yang sudah diputuskan tidak ikut ke frontend: barisnya
     dipertahankan di DB (semantik GAS), tapi tidak boleh tampil
     nempel di brand. */
  /* account_metrics hanya punya account_id (tanpa brand/platform):
     tanpa join ini frontend tidak bisa memfilter snapshot per
     brand/platform dan grafik followers tercampur semua akun. */
  const accountById = new Map(accounts.map((a) => [String(a.account_id), a]));
  const enrichedAccountMetrics = accountMetrics.map((m) => {
    const a = accountById.get(String(m.account_id));
    return a ? { ...m, brand_name: a.brand_name, platform: a.platform, username: a.username } : m;
  });
  const activeConnections = connections.filter((c) => {
    const st = String(c.status || "").toLowerCase();
    return st !== "disconnected" && st !== "removed";
  });
  return {
    success: true,
    /* Kunci lama yang dipakai frontend (assets/inbox/notifications
       terbalik: terbaru dulu, seperti GAS): */
    brands: brandContext,
    slots,
    contents,
    assets: media.slice().reverse(),
    connections: activeConnections,
    inbox: inbox.slice().reverse(),
    notifications: notifications.slice().reverse(),
    /* Kunci baru (tambahan): */
    settings,
    accounts,
    campaigns,
    media,
    metrics,
    accountMetrics: enrichedAccountMetrics,
    scheduleSlots: slots,
    brandContext,
    oauthConnections: activeConnections,
    unifiedInbox: inbox,
    feedOrders,
    /* SENGAJA tanpa token. Frontend tidak butuh token. */
  };
}

async function dashboardData(ctx, body) {
  const brand = brandOf(body);
  const qs = brandFilterQs(brand);
  const rows = await selectAll(ctx, "contents",
    (qs ? qs + "&" : "") + "order=created_at.asc");
  const byStatus = {};
  for (const c of rows) {
    const s = String(c.content_status || "Draft");
    byStatus[s] = (byStatus[s] || 0) + 1;
  }
  return {
    success: true,
    brand_name: brand || "ALL",
    totalContents: rows.length,
    byStatus,
    upcoming: rows
      .filter((c) => String(c.content_status) === "Ready")
      .slice(0, 10),
  };
}

async function stats(ctx, body) {
  const brand = brandOf(body);
  const [contents, accounts, contentMetrics, accountMetrics] =
    await Promise.all([
      selectAll(ctx, "contents", "select=content_id,brand_name"),
      selectAll(ctx, "accounts", "select=account_id,brand_name"),
      selectAll(ctx, "content_metrics"),
      selectAll(ctx, "account_metrics"),
    ]);
  const all = !brand || brand === "ALL";
  const contentIds = new Set(
    contents
      .filter((c) => all || String(c.brand_name) === brand)
      .map((c) => String(c.content_id))
  );
  const accountIds = new Set(
    accounts
      .filter((a) => all || String(a.brand_name) === brand)
      .map((a) => String(a.account_id))
  );
  let followers = 0;
  let accountViews = 0;
  for (const m of accountMetrics) {
    if (!accountIds.has(String(m.account_id))) continue;
    followers += Number(m.followers || 0);
    accountViews += Number(m.total_views || 0);
  }
  let contentViews = 0, likes = 0, comments = 0, shares = 0, saves = 0;
  for (const m of contentMetrics) {
    /* GAS menggabungkan lewat CONTENTS; baris sync IG yang belum
       terhubung ke konten dikenali lewat brand_name-nya sendiri. */
    const byContent = m.content_id && contentIds.has(String(m.content_id));
    const byBrand = all || (m.brand_name && String(m.brand_name) === brand);
    if (!byContent && !byBrand) continue;
    if (!all && !byContent && m.content_id) continue;
    contentViews += Number(m.views || 0);
    likes += Number(m.likes || 0);
    comments += Number(m.comments || 0);
    shares += Number(m.shares || 0);
    saves += Number(m.saves || 0);
  }
  const engagement = likes + comments + shares;
  return {
    success: true,
    brand_name: brand || "ALL",
    totalFollowers: followers,
    totalViews: contentViews || accountViews,
    totalLikes: likes,
    totalComments: comments,
    totalShares: shares,
    totalSaves: saves,
    engagementRate:
      contentViews > 0
        ? ((engagement / contentViews) * 100).toFixed(2)
        : "0.00",
  };
}

async function analytics(ctx, body) {
  const brand = brandOf(body) || "ALL";
  const qs = brandFilterQs(brand);
  const rows = await selectAll(ctx, "contents",
    (qs ? qs + "&" : "") + "order=created_at.asc");
  let totalPublished = 0, totalDraft = 0, totalPlanned = 0;
  const platformBreakdown = {};
  for (const c of rows) {
    const s = String(c.content_status || "");
    if (s === "Published") totalPublished++;
    else if (s === "Draft") totalDraft++;
    else if (s === "Planned") totalPlanned++;
    const p = String(c.platform || "Unknown");
    platformBreakdown[p] = (platformBreakdown[p] || 0) + 1;
  }
  const s = await stats(ctx, { brand_name: brand });
  return {
    success: true,
    brand_name: brand,
    totalContents: rows.length,
    totalPublished,
    totalDraft,
    totalPlanned,
    totalViews: s.totalViews,
    totalLikes: s.totalLikes,
    totalComments: s.totalComments,
    totalShares: s.totalShares,
    totalSaves: s.totalSaves,
    engagementRate: s.engagementRate,
    totalFollowers: s.totalFollowers,
    avgViewsPerContent:
      rows.length > 0 ? Math.round(Number(s.totalViews) / rows.length) : 0,
    topContents: rows.slice(0, 10).map((c) => ({
      content_id: c.content_id,
      content_title: c.content_title,
      platform: c.platform,
      content_status: c.content_status,
    })),
    platformBreakdown,
  };
}

/* ------------------------------------------------------------------ */
/* Baca sederhana: brand context, media, notifikasi, campaign, profil  */
/* ------------------------------------------------------------------ */

async function getBrandContext(ctx, body) {
  const brand = brandOf(body);
  if (!brand || brand === "ALL") {
    const rows = await selectAll(ctx, "brand_context", "order=created_at.asc");
    return { success: true, data: rows };
  }
  const row = await ctx.db.selectOne(
    "brand_context", `brand_name=${eq(brand)}`);
  if (!row) return { success: true, data: null };
  /* v17 mengembalikan isi context_json + brand_name + updated_at.
     Kolom terstruktur (yang dibaca brand.js) ditimpa di atasnya supaya
     kedua bentuk terbaca; context_json tetap disertakan apa adanya. */
  const parsed =
    row.context_json && typeof row.context_json === "object"
      ? row.context_json
      : {};
  return { success: true, data: { ...parsed, ...row } };
}

async function getMediaFiles(ctx, body) {
  const qs = brandFilterQs(brandOf(body));
  const rows = await selectAll(ctx, "media_library",
    (qs ? qs + "&" : "") + "order=created_at.asc");
  return { success: true, data: rows };
}

async function getNotifications(ctx) {
  /* NOTIFICATIONS tidak punya brand_name (catatan v17), jadi tidak
     bisa disaring per brand. */
  const rows = await selectAll(ctx, "notifications", "order=created_at.asc");
  return { success: true, data: rows };
}

async function getCampaigns(ctx) {
  const rows = await selectAll(ctx, "campaigns", "order=created_at.asc");
  return { success: true, data: rows };
}

async function getProfile(ctx, body) {
  let row = null;
  if (ctx.authType === "server") {
    const userId = pick(body, "user_id", "userId", "id");
    const username = pick(body, "username");
    if (userId) {
      row = await ctx.db.selectOne("profiles", `id=${eq(userId)}`);
    } else if (username) {
      row = await ctx.db.selectOne("profiles", `username=${eq(username)}`);
    } else {
      return fail("user_id atau username wajib diisi untuk jalur server.");
    }
  } else if (ctx.user && ctx.user.id) {
    row = await ctx.db.selectOne("profiles", `id=${eq(ctx.user.id)}`);
  } else {
    return fail("Unauthorized: login diperlukan.");
  }
  if (!row) return fail("Profil tidak ditemukan.");
  const profile = { ...row };
  if (ctx.user && ctx.user.email) profile.email = ctx.user.email;
  return { success: true, profile, data: profile };
}

/* ------------------------------------------------------------------ */
/* CRUD generik (create/update/delete/get_data)                        */
/* ------------------------------------------------------------------ */

function crudWriteGuard(tab, actionLabel) {
  if (tab.write === false) {
    if (tab.name === "OAUTH_CONNECTIONS") {
      return actionLabel === "delete"
        ? "Koneksi OAuth hanya lewat delete_oauth_connection/disconnect_oauth."
        : "Koneksi OAuth hanya lewat save_oauth_connection.";
    }
    if (tab.name === "ACTIVITY_LOG") {
      return "ACTIVITY_LOG hanya boleh dibaca lewat CRUD generik (log audit).";
    }
    if (tab.name === "PROFILES") {
      return "profiles tidak boleh ditulis lewat CRUD generik; pakai get_profile/Supabase Auth.";
    }
    return `Tab ${tab.name} hanya boleh dibaca lewat CRUD generik.`;
  }
  return null;
}

async function getData(ctx, body) {
  const tab = resolveTab(pick(body, "sheet", "tab", "table"));
  if (tab.error) return fail(tab.error);
  const idValue = pick(body, "id", tab.idField);
  if (tab.name === "OAUTH_CONNECTIONS") {
    /* Jangan pernah kembalikan token lewat jalur baca generik
       (tabelnya memang tanpa kolom token; select eksplisit jaga-jaga). */
    const qs = idValue
      ? `select=${CONNECTION_COLUMNS}&conn_id=${eq(idValue)}`
      : `select=${CONNECTION_COLUMNS}&order=created_at.asc`;
    const rows = await selectAll(ctx, tab.table, qs);
    if (idValue) {
      return rows.length
        ? { success: true, data: rows[0] }
        : fail("Baris tidak ditemukan.");
    }
    return { success: true, data: rows };
  }
  if (idValue) {
    const row = await ctx.db.selectOne(
      tab.table, `${tab.idField}=${eq(idValue)}`);
    if (!row) return fail("Baris tidak ditemukan.");
    return { success: true, data: row };
  }
  const rows = await selectAll(ctx, tab.table, "order=created_at.asc")
    .catch(() => selectAll(ctx, tab.table));
  return { success: true, data: rows };
}

async function createData(ctx, body) {
  const tab = resolveTab(pick(body, "sheet", "tab", "table"));
  if (tab.error) return fail(tab.error);
  const guard = crudWriteGuard(tab, "create");
  if (guard) return fail(guard);
  const payload = body.payload || body.data || {};
  const { row, error } = sanitizeRow(tab.table, payload);
  if (error) return fail(error);
  if (!row[tab.idField]) {
    if (tab.idField === "setting_key") {
      return fail("setting_key wajib diisi.");
    }
    row[tab.idField] = newId();
  }
  const now = new Date().toISOString();
  if (COLUMNS[tab.table].created_at && !row.created_at) row.created_at = now;
  if (COLUMNS[tab.table].updated_at) row.updated_at = now;
  try {
    const inserted = await ctx.db.insert(tab.table, [row]);
    const data = Array.isArray(inserted) && inserted.length ? inserted[0] : row;
    return { success: true, data };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function updateData(ctx, body) {
  const tab = resolveTab(pick(body, "sheet", "tab", "table"));
  if (tab.error) return fail(tab.error);
  const guard = crudWriteGuard(tab, "update");
  if (guard) return fail(guard);
  const payload = body.payload || body.data || {};
  const idValue = pick(body, "id") || payload[tab.idField];
  if (!idValue) return fail(`id wajib diisi untuk update ${tab.name}.`);
  const { row, error } = sanitizeRow(tab.table, payload);
  if (error) return fail(error);
  delete row[tab.idField];
  if (COLUMNS[tab.table].updated_at) {
    row.updated_at = new Date().toISOString();
  }
  if (Object.keys(row).length === 0) return fail("Tidak ada field yang diubah.");
  try {
    const updated = await ctx.db.update(
      tab.table, `${tab.idField}=${eq(idValue)}`, row);
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true, data: updated[0] };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function deleteData(ctx, body) {
  const tab = resolveTab(pick(body, "sheet", "tab", "table"));
  if (tab.error) return fail(tab.error);
  const guard = crudWriteGuard(tab, "delete");
  if (guard) return fail(guard);
  const idValue = pick(body, "id", tab.idField);
  if (!idValue) return fail(`id wajib diisi untuk delete ${tab.name}.`);
  try {
    const deleted = await ctx.db.delete(
      tab.table, `${tab.idField}=${eq(idValue)}`);
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------------------------------------------ */
/* Composer: save_composer_post + delete_post                          */
/* ------------------------------------------------------------------ */

/** Alias field lama/camelCase -> kolom contents (lihat _normContent_). */
function normalizeContentPayload(p) {
  const o = { ...(p || {}) };
  const alias = (target, ...sources) => {
    if (o[target] === undefined || o[target] === null || o[target] === "") {
      const v = pick(o, ...sources);
      if (v !== undefined) o[target] = v;
    }
  };
  alias("brand_name", "brandName", "brand");
  alias("content_title", "title");
  alias("content_description", "description");
  alias("content_pillar", "pillar");
  alias("content_status", "status");
  alias("scheduled_date", "scheduledDate");
  alias("scheduled_time", "scheduledTime");
  alias("hashtag", "hashtags");
  alias("video_url", "media_url", "mediaUrl");
  alias("platform_post_id", "external_post_id");
  alias("publish_error", "error_message");
  alias("published_date", "published_at");
  alias("next_retry_at", "next_attempt_at");
  return o;
}

/**
 * Slot kosong berikutnya untuk brand (findNextFreeSlot_ GAS):
 * mulai hari ini Asia/Jakarta, hari aktif slot, jam belum lewat untuk
 * hari ini, dan belum ditempati konten non-Published di tanggal+jam itu.
 * Cari maks 30 hari ke depan.
 */
async function findNextFreeSlot(ctx, brandName) {
  const slots = (await selectAll(ctx, "schedule_slots",
    `brand_name=${eq(brandName)}&is_active=eq.true`))
    .filter((s) => normalizeTime(s.time_slot));
  if (slots.length === 0) {
    return fail(
      `Brand "${brandName}" belum punya slot. Tambah slot di Pengaturan & Slot.`);
  }
  const contents = await selectAll(ctx, "contents",
    `brand_name=${eq(brandName)}&select=scheduled_date,scheduled_time,content_status`);
  const occupied = new Set();
  for (const c of contents) {
    if (String(c.content_status || "") === "Published") continue;
    const d = String(c.scheduled_date || "").slice(0, 10);
    const t = normalizeTime(c.scheduled_time);
    if (d && t) occupied.add(`${d} ${t}`);
  }
  const dayKeys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const nowParts = jakartaParts(new Date());
  const [y, m, d] = nowParts.date.split("-").map(Number);
  for (let offset = 0; offset < 30; offset++) {
    const dayUtc = new Date(Date.UTC(y, m - 1, d + offset));
    const dateStr = dayUtc.toISOString().slice(0, 10);
    const key = dayKeys[dayUtc.getUTCDay()];
    const times = [...new Set(
      slots
        .filter((s) => s[key] === true || toBool(s[key]) === true)
        .map((s) => normalizeTime(s.time_slot))
        .filter(Boolean)
    )].sort();
    for (const t of times) {
      if (offset === 0 && t <= nowParts.time) continue;
      if (!occupied.has(`${dateStr} ${t}`)) {
        return { success: true, scheduled_date: dateStr, scheduled_time: t };
      }
    }
  }
  return fail("Tidak ada slot kosong dalam 30 hari ke depan untuk brand ini.");
}

async function saveComposerPost(ctx, body) {
  const payload = normalizeContentPayload(body.payload || body);
  const brandName = String(payload.brand_name || "").trim();
  if (!brandName) return fail("brand_name wajib diisi.");
  payload.brand_name = brandName;

  /* Panel TikTok composer (Content Sharing Guidelines): payload
   * yang membawa tiktok_options dinormalisasi ke field yang
   * dikenal lalu divalidasi — privacy wajib dipilih manual,
   * commercial ON wajib Your brand/Branded content, branded
   * tidak boleh SELF_ONLY. Payload TikTok TANPA tiktok_options
   * (pemanggil lama/antrean) tetap diterima jalur legacy; yang
   * ditolak hanya opsi yang ada tapi tidak lengkap. Platform
   * bukan TikTok: opsi dibersihkan supaya tidak nempel. */
  if (payload.tiktok_options !== undefined) {
    if (String(payload.platform || "") === "TikTok") {
      const options = normalizeTikTokOptions(payload.tiktok_options);
      const optionsError = validateTikTokOptions(
        options || { privacy_level: "" }
      );
      if (optionsError) return fail(optionsError);
      payload.tiktok_options = options;
    } else {
      payload.tiktok_options = null;
    }
  }

  const autoQueue =
    body.autoQueue === true || payload.autoQueue === true ||
    body.auto_queue === true;
  if (autoQueue) {
    const slot = await findNextFreeSlot(ctx, brandName);
    if (!slot.success) return slot;
    payload.scheduled_date = slot.scheduled_date;
    payload.scheduled_time = slot.scheduled_time;
  }

  const { row, error } = sanitizeRow("contents", payload);
  if (error) return fail(error);
  const now = new Date().toISOString();
  row.updated_at = now;
  try {
    let data;
    if (row.content_id) {
      const contentId = row.content_id;
      delete row.content_id;
      delete row.created_at;
      const updated = await ctx.db.update(
        "contents", `content_id=${eq(contentId)}`, row);
      if (!Array.isArray(updated) || updated.length === 0) {
        return fail("Baris tidak ditemukan.");
      }
      data = updated[0];
    } else {
      row.content_id = newId();
      if (!row.content_status) row.content_status = "Draft";
      row.created_at = now;
      const inserted = await ctx.db.insert("contents", [row]);
      data = Array.isArray(inserted) && inserted.length ? inserted[0] : row;
    }
    return {
      success: true,
      data,
      content_id: data.content_id,
      scheduled_date: data.scheduled_date || payload.scheduled_date || null,
      scheduled_time: data.scheduled_time || payload.scheduled_time || null,
      autoQueued: autoQueue,
    };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function deletePost(ctx, body) {
  const contentId = pick(body, "contentId", "content_id", "id");
  if (!contentId) return fail("contentId wajib diisi.");
  try {
    const deleted = await ctx.db.delete(
      "contents", `content_id=${eq(contentId)}`);
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------------------------------------------ */
/* Brand context tulis, slot, campaign, notifikasi                     */
/* ------------------------------------------------------------------ */

async function saveBrandContext(ctx, body) {
  const payload = { ...(body.payload || body) };
  const brandName = String(
    pick(payload, "brand_name", "brandName", "brand") ||
    pick(body, "brand_name", "brandName", "brand") || ""
  ).trim();
  if (!brandName) return fail("brand_name wajib diisi.");
  payload.brand_name = brandName;
  /* Bentuk v17: {brandName, context:{...}} -> context_json. */
  const context = body.context || payload.context;
  if (context && typeof context === "object") {
    payload.context_json = context;
  }
  delete payload.context;
  const { row, error } = sanitizeRow("brand_context", payload);
  if (error) return fail(error);
  row.updated_at = new Date().toISOString();
  try {
    const existing = await ctx.db.selectOne(
      "brand_context", `brand_name=${eq(brandName)}`);
    let data;
    if (existing) {
      const patch = { ...row };
      delete patch.brand_id;
      delete patch.created_at;
      const updated = await ctx.db.update(
        "brand_context", `brand_id=${eq(existing.brand_id)}`, patch);
      data = Array.isArray(updated) && updated.length ? updated[0] : existing;
    } else {
      if (!row.brand_id) row.brand_id = newId();
      row.created_at = row.updated_at;
      const inserted = await ctx.db.insert("brand_context", [row]);
      data = Array.isArray(inserted) && inserted.length ? inserted[0] : row;
    }
    return { success: true, data, brand_id: data.brand_id, brand_name: brandName };
  } catch (err) {
    return fail(`Simpan konteks brand gagal: ${err.message || err}`);
  }
}

async function deleteBrandContext(ctx, body) {
  const brandId = pick(body, "brandId", "brand_id");
  const brandName = brandOf(body);
  if (!brandId && !brandName) return fail("brandId wajib diisi.");
  try {
    const filter = brandId
      ? `brand_id=${eq(brandId)}`
      : `brand_name=${eq(brandName)}`;
    const deleted = await ctx.db.delete("brand_context", filter);
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function addSlot(ctx, body) {
  const brandName = brandOf(body);
  const timeSlot = normalizeTime(pick(body, "timeSlot", "time_slot"));
  if (!brandName || !pick(body, "timeSlot", "time_slot")) {
    return fail("brandName dan timeSlot wajib diisi.");
  }
  if (!timeSlot) return fail("timeSlot tidak valid (harus HH:MM).");
  const row = {
    slot_id: newId(),
    brand_name: brandName,
    time_slot: timeSlot,
    mon: true, tue: true, wed: true, thu: true, fri: true,
    sat: true, sun: true,
    is_active: true,
  };
  /* Hari aktif boleh dioverride eksplisit dari body (superset GAS). */
  for (const day of ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "is_active"]) {
    if (body[day] !== undefined) {
      const b = toBool(body[day]);
      if (b !== null) row[day] = b;
    }
  }
  try {
    const inserted = await ctx.db.insert("schedule_slots", [row]);
    const data = Array.isArray(inserted) && inserted.length ? inserted[0] : row;
    return { success: true, slot_id: data.slot_id, data };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function toggleSlot(ctx, body) {
  const slotId = pick(body, "slotId", "slot_id", "id");
  const dayKey = pick(body, "dayKey", "day_key");
  const allowed = ["mon", "tue", "wed", "thu", "fri", "sat", "sun", "is_active"];
  if (!slotId) return fail("slotId wajib diisi.");
  if (!allowed.includes(dayKey)) return fail("dayKey tidak valid.");
  const value = toBool(body.value);
  if (value === null) return fail("value harus boolean.");
  try {
    const updated = await ctx.db.update(
      "schedule_slots", `slot_id=${eq(slotId)}`,
      { [dayKey]: value, updated_at: new Date().toISOString() });
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true, data: updated[0] };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function deleteSlot(ctx, body) {
  const slotId = pick(body, "slotId", "slot_id", "id");
  if (!slotId) return fail("slotId wajib diisi.");
  try {
    const deleted = await ctx.db.delete(
      "schedule_slots", `slot_id=${eq(slotId)}`);
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return fail("Baris tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function saveCampaign(ctx, body) {
  const payload = { ...(body.payload || body) };
  if (!payload.name && payload.campaign_name) payload.name = payload.campaign_name;
  const { row, error } = sanitizeRow("campaigns", payload);
  if (error) return fail(error);
  const now = new Date().toISOString();
  row.updated_at = now;
  try {
    if (!row.campaign_id) {
      if (!row.name) return fail("name wajib diisi.");
      row.campaign_id = "CMP-" + Date.now();
      row.created_at = now;
      await ctx.db.insert("campaigns", [row]);
      return { success: true, campaign_id: row.campaign_id, data: row };
    }
    const campaignId = row.campaign_id;
    delete row.campaign_id;
    delete row.created_at;
    const updated = await ctx.db.update(
      "campaigns", `campaign_id=${eq(campaignId)}`, row);
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Campaign tidak ditemukan.");
    }
    return { success: true, campaign_id: campaignId, data: updated[0] };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function markNotificationRead(ctx, body) {
  const notifId = pick(
    body, "notificationId", "notification_id", "notif_id", "notifId", "id");
  if (!notifId) return fail("notificationId wajib diisi.");
  try {
    const updated = await ctx.db.update(
      "notifications", `notif_id=${eq(notifId)}`,
      { is_read: true, updated_at: new Date().toISOString() });
    if (!Array.isArray(updated) || updated.length === 0) {
      return fail("Notifikasi tidak ditemukan.");
    }
    return { success: true };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------------------------------------------ */
/* Urutan feed (FEED_LAYOUT)                                           */
/* ------------------------------------------------------------------ */

async function saveFeedOrder(ctx, body) {
  const brandName = brandOf(body);
  const platform = pick(body, "platform");
  const orderedIds = body.orderedIds || body.ordered_ids;
  if (!brandName || !platform) {
    return fail("brandName dan platform wajib diisi.");
  }
  if (!Array.isArray(orderedIds)) {
    return fail("orderedIds harus array content_id.");
  }
  const validRows = await selectAll(ctx, "contents",
    `brand_name=${eq(brandName)}&platform=${eq(platform)}` +
    "&content_status=neq.Published&select=content_id");
  const valid = new Set(validRows.map((c) => String(c.content_id)));
  const seen = new Set();
  const clean = [];
  for (const id of orderedIds.map(String)) {
    if (valid.has(id) && !seen.has(id)) {
      seen.add(id);
      clean.push(id);
    }
  }
  const now = new Date().toISOString();
  try {
    const existing = await ctx.db.selectOne("feed_layout",
      `brand_name=${eq(brandName)}&platform=${eq(platform)}`);
    if (existing) {
      await ctx.db.update("feed_layout",
        `layout_id=${eq(existing.layout_id)}`,
        { ordered_ids: clean, updated_at: now });
    } else {
      await ctx.db.insert("feed_layout", [{
        layout_id: newId(),
        brand_name: brandName,
        platform: String(platform),
        ordered_ids: clean,
        created_at: now,
        updated_at: now,
      }]);
    }
    return { success: true, ordered_ids: clean };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function getFeedOrder(ctx, body) {
  const brandName = brandOf(body);
  const platform = pick(body, "platform");
  if (!brandName || !platform) {
    return fail("brandName dan platform wajib diisi.");
  }
  const row = await ctx.db.selectOne("feed_layout",
    `brand_name=${eq(brandName)}&platform=${eq(platform)}`);
  if (!row) return { success: true, ordered_ids: [] };
  let ids = row.ordered_ids;
  if (typeof ids === "string") {
    try { ids = JSON.parse(ids || "[]"); } catch { ids = []; }
  }
  return { success: true, ordered_ids: Array.isArray(ids) ? ids.map(String) : [] };
}

/* ------------------------------------------------------------------ */
/* Aset: upload_asset (Storage), Drive via jembatan GAS, delete_asset              */
/* ------------------------------------------------------------------ */

const ALLOWED_MEDIA_MIME_TYPES = [
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "video/mp4", "video/quicktime", "video/webm",
  /* Backsound music composer (2 Jan 2027): track MP3/M4A/WAV/OGG
     dari Audio Library/berlisensi disimpan sebagai aset Audio. */
  "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/x-wav",
  "audio/ogg", "audio/aac",
];
/* Base64 lewat JSON hanya untuk file kecil (frontend: <= 3 MB).
   File besar memakai jalur upload langsung, bukan action ini. */
const MAX_UPLOAD_ASSET_BYTES = 25 * 1024 * 1024;

function decodeBase64(b64) {
  const clean = String(b64).replace(/^data:[^,]*,/, "").replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function storagePathPart(value, fallback) {
  const s = String(value || "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s || fallback;
}

async function uploadAsset(ctx, body) {
  const p = body.payload || body;
  const fileName = pick(p, "fileName", "file_name");
  const mimeType = String(pick(p, "mimeType", "mime_type") || "application/octet-stream");
  const base64Data = pick(p, "base64Data", "base64_data");
  const brandName = String(pick(p, "brandName", "brand_name", "brand") || "General");
  const externalUrl = pick(p, "file_url", "fileUrl");

  /* Metadata + URL eksternal tanpa byte: catat sebagai tautan media
     (padanan addMediaLink GAS). */
  if (!base64Data && externalUrl) {
    const record = {
      media_id: newId(),
      brand_name: brandName,
      file_name: fileName || "External Media",
      file_url: String(externalUrl),
      type: pick(p, "type") || "Image",
      uploaded_at: new Date().toISOString(),
    };
    try {
      await ctx.db.insert("media_library", [record]);
      return { success: true, media_id: record.media_id, file_url: record.file_url, media: record };
    } catch (err) {
      return fail(err.message || String(err));
    }
  }

  if (!fileName || !base64Data) {
    return fail("fileName dan base64Data wajib diisi.");
  }
  if (!ALLOWED_MEDIA_MIME_TYPES.includes(mimeType)) {
    return fail(`Jenis file tidak diizinkan: ${mimeType}.`);
  }
  let bytes;
  try {
    bytes = decodeBase64(base64Data);
  } catch {
    return fail("base64Data tidak valid.");
  }
  if (bytes.length > MAX_UPLOAD_ASSET_BYTES) {
    return fail(
      `File terlalu besar (${bytes.length} byte). Maksimal ${MAX_UPLOAD_ASSET_BYTES} byte untuk upload_asset; file besar memakai jalur upload langsung.`);
  }

  const bucket = ctx.env && ctx.env.SUPABASE_STORAGE_BUCKET;
  if (!bucket) {
    return fail(
      "Upload aset belum aktif di Worker: env SUPABASE_STORAGE_BUCKET belum diisi, dan jalur Google Drive lama tidak diport (Worker tidak punya kredensial Drive). Isi bucket Supabase Storage dulu, lalu coba lagi.");
  }
  const base = String(ctx.env.SUPABASE_URL || "").replace(/\/$/, "");
  const secretKey = ctx.env.SUPABASE_SECRET_KEY;
  if (!base || !secretKey) {
    return fail("SUPABASE_URL/SUPABASE_SECRET_KEY belum diisi di env Worker.");
  }

  const mediaId = newId();
  const path =
    `${storagePathPart(brandName, "General")}/${mediaId}-` +
    storagePathPart(fileName, "asset");
  const res = await fetchWithTimeout(
    `${base}/storage/v1/object/${encodeURIComponent(bucket)}/` +
      path.split("/").map(encodeURIComponent).join("/"),
    {
      method: "POST",
      headers: {
        apikey: secretKey,
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": mimeType,
        "x-upsert": "false",
      },
      body: bytes,
    },
    60000
  );
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 300);
    return fail(`Upload ke Supabase Storage gagal (HTTP ${res.status}): ${text}`);
  }
  /* Bucket private: file_url adalah signed URL berumur panjang agar
     frontend dan platform publish bisa mengambil byte tanpa bucket
     dibuka publik. Token signed hanya memberi akses objek ini. */
  const signRes = await fetchWithTimeout(
    `${base}/storage/v1/object/sign/${encodeURIComponent(bucket)}/` +
      path.split("/").map(encodeURIComponent).join("/"),
    {
      method: "POST",
      headers: {
        apikey: secretKey,
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expiresIn: 365 * 24 * 60 * 60 }),
    },
    30000
  );
  const signBody = await signRes.json().catch(() => ({}));
  const signedPath = signBody.signedURL || signBody.signedUrl || "";
  if (!signRes.ok || !signedPath) {
    return fail(
      `File terunggah ke Storage (${path}) tapi signed URL gagal dibuat (HTTP ${signRes.status}).`);
  }
  const fileUrl = signedPath.startsWith("http")
    ? signedPath
    : `${base}/storage/v1${signedPath.startsWith("/") ? "" : "/"}${signedPath}`;
  const record = {
    media_id: mediaId,
    brand_name: brandName,
    file_name: String(fileName),
    file_url: fileUrl,
    type: mimeType.startsWith("video") ? "Video"
      : mimeType.startsWith("audio") ? "Audio" : "Image",
    uploaded_at: new Date().toISOString(),
  };
  try {
    await ctx.db.insert("media_library", [record]);
  } catch (err) {
    return fail(
      `File terunggah ke Storage (${path}) tapi baris media_library gagal dicatat: ${err.message || err}`);
  }
  return {
    success: true,
    file_id: path,
    media_id: mediaId,
    file_url: fileUrl,
    media: record,
  };
}

/* init/finalize upload resumable Drive: proxy jembatan GAS.
 * Validasi MIME/ukuran sengaja dilakukan GAS (pemilik folder Drive +
 * cap 5 GB), bukan diduplikasi di sini, supaya satu sumber kebenaran.
 * Field yang diteruskan di-whitelist; secret/action dari body
 * pengguna tidak pernah diteruskan. */
function driveUploadPayload(body, fields) {
  const p = (body && (body.payload || body)) || {};
  const out = {};
  for (const field of fields) {
    const v = pick(p, field, field.replace(/([A-Z])/g, "_$1").toLowerCase());
    if (v !== undefined) out[field] = v;
  }
  return out;
}

async function initDriveUpload(ctx, body) {
  const payload = driveUploadPayload(body, [
    "fileName", "mimeType", "fileSize", "brandName",
  ]);
  try {
    return await postGasAction(ctx.env, "init_drive_upload", payload, {
      fetchImpl: ctx.fetchImpl,
    });
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function finalizeDriveUpload(ctx, body) {
  const payload = driveUploadPayload(body, [
    "fileId", "fileName", "mimeType", "fileSize", "brandName",
  ]);
  let gas;
  try {
    gas = await postGasAction(ctx.env, "finalize_drive_upload", payload, {
      fetchImpl: ctx.fetchImpl,
    });
  } catch (err) {
    return fail(err.message || String(err));
  }
  /* GAS sudah menulis MEDIA_LIBRARY Sheets; dashboard baru membaca
   * media_library Supabase, jadi catat baris yang sama di sini. */
  const fileId = String(gas.file_id || payload.fileId || "");
  const record = {
    media_id: fileId,
    brand_name: String(payload.brandName || gas.brand_name || "General"),
    file_name: String(gas.file_name || payload.fileName || ""),
    file_url: String(
      gas.file_url || `https://drive.google.com/file/d/${fileId}/view`
    ),
    type: String(gas.mime_type || payload.mimeType || "video/mp4"),
    uploaded_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  try {
    await ctx.db.upsert("media_library", [record], "media_id", {
      returning: false,
    });
    return { ...gas, media_library_recorded: true, media: record };
  } catch (err) {
    return {
      ...gas,
      media_library_recorded: false,
      warning:
        "File tersimpan di Drive dan tercatat di GAS, tapi baris " +
        `media_library Supabase gagal dicatat: ${err.message || err}`,
    };
  }
}

async function deleteAsset(ctx, body) {
  const mediaId = pick(body, "mediaId", "media_id", "id");
  if (!mediaId) return fail("mediaId wajib diisi.");
  const row = await ctx.db.selectOne(
    "media_library", `media_id=${eq(mediaId)}`);
  if (!row) return fail("Metadata file tidak ditemukan.");
  try {
    await ctx.db.delete("media_library", `media_id=${eq(mediaId)}`);
  } catch (err) {
    return fail(err.message || String(err));
  }
  /* Best-effort: hapus objek Storage bila file_url menunjuk bucket kita.
     Kegagalan di sini tidak menggagalkan penghapusan metadata (sama
     seperti GAS yang hanya menghapus baris), tapi dilaporkan. */
  let storageNote = null;
  const bucket = ctx.env && ctx.env.SUPABASE_STORAGE_BUCKET;
  const base = String((ctx.env && ctx.env.SUPABASE_URL) || "").replace(/\/$/, "");
  const secretKey = ctx.env && ctx.env.SUPABASE_SECRET_KEY;
  const prefixes = [
    `${base}/storage/v1/object/public/${bucket}/`,
    `${base}/storage/v1/object/sign/${bucket}/`,
  ];
  const prefix = prefixes.find((candidate) =>
    String(row.file_url || "").startsWith(candidate));
  if (bucket && base && secretKey && prefix) {
    const path = decodeURIComponent(
      String(row.file_url).slice(prefix.length).split("?")[0]);
    try {
      const res = await fetchWithTimeout(
        `${base}/storage/v1/object/${encodeURIComponent(bucket)}/` +
          path.split("/").map(encodeURIComponent).join("/"),
        {
          method: "DELETE",
          headers: { apikey: secretKey, Authorization: `Bearer ${secretKey}` },
        },
        30000
      );
      if (!res.ok) storageNote = `objek Storage tidak terhapus (HTTP ${res.status})`;
    } catch (err) {
      storageNote = `objek Storage tidak terhapus (${err.message || err})`;
    }
  }
  return storageNote ? { success: true, note: storageNote } : { success: true };
}

/* ------------------------------------------------------------------ */

export const actions = {
  get_data: getData,
  get_dashboard_data: dashboardData,
  get_stats: stats,
  get_brand_context: getBrandContext,
  get_media_files: getMediaFiles,
  get_notifications: (ctx) => getNotifications(ctx),
  get_campaigns: (ctx) => getCampaigns(ctx),
  get_full_vercel_bootstrap_data: (ctx) => bootstrap(ctx),
  bootstrap: (ctx) => bootstrap(ctx),
  analytics,
  save_composer_post: saveComposerPost,
  delete_post: deletePost,
  save_brand_context: saveBrandContext,
  delete_brand_context: deleteBrandContext,
  add_slot: addSlot,
  toggle_slot: toggleSlot,
  delete_slot: deleteSlot,
  upload_asset: uploadAsset,
  init_drive_upload: initDriveUpload,
  finalize_drive_upload: finalizeDriveUpload,
  delete_asset: deleteAsset,
  create: createData,
  update: updateData,
  delete: deleteData,
  mark_notification_read: markNotificationRead,
  save_campaign: saveCampaign,
  save_feed_order: saveFeedOrder,
  get_feed_order: getFeedOrder,
  get_profile: getProfile,
};
