/**
 * ============================================================================
 * BestTime.gs — Best Time to Post v1 (Instagram)
 * ContentPlan Enterprise v3.5 — file BARU (bukan kode live).
 * Dibuat 4 Des 2026 (subagent Best Time). Ikuti skill
 * gas_live_deploy_verification: baca live dulu, JANGAN PERNAH deploy file
 * gas/ repo apa adanya — termasuk file ini: tempel sebagai file BARU di
 * editor Apps Script, lalu ikuti DEPLOY-NOTES.md.
 *
 * DESAIN (lihat INTEGRATION-SPEC.md)
 * - Jalur data TERSIMPAN, satu sumber kebenaran: /api/social-sync
 *   mode=sync_metrics menulis CONTENT_METRICS; computeBestTime_ membacanya.
 *   TIDAK ada jalur compute-live terpisah di v1.
 * - Algoritma = port Twiligent (MIT, release 3.11.0, commit 2898f7cf):
 *   engagement satu postingan = likes + comments (views/shares/saves
 *   TIDAK masuk); kelompokkan per hari (0=Sunday..6=Saturday) dan per jam
 *   (0-23); tiap bucket = RATA-RATA engagement per postingan
 *   (Math.round(total/count), 0 bila count=0); pemenang = avgEngagement
 *   tertinggi; seri -> bucket paling awal (perbandingan strict >, akumulator
 *   items[0]). Output selalu 7 entri hari + 24 entri jam.
 * - DEVIASI v1 dari Twiligent (didokumentasikan di INTEGRATION-SPEC):
 *   (a) timezone EKSPLISIT Asia/Jakarta — timestamp ISO dikonversi ke WIB
 *       dulu (Utilities.formatDate,pola 'u' untuk hari ISO 1=Senin..7=Minggu
 *       lalu dipetakan ke 0=Sunday..6=Saturday, 'H' untuk jam), karena
 *       Twiligent memakai zona lokal server secara implisit;
 *   (b) minimum sample 10 postingan valid — di bawah itu TIDAK ada
 *       rekomendasi (cukup kembalikan { success:true, sampleSize,
 *       enoughData:false });
 *   (c) perbaiki quirk Twiligent: tanggal+media dipasangkan SEBELUM filter
 *       timestamp invalid (baris bertimestamp invalid dilewati utuh, tidak
 *       menggeser pasangan baris lain), dan bestPostingDay di-guard
 *       posts>0 (jangan pernah kembalikan 'Sunday' dari data kosong).
 * - TAMBAHAN v1 di luar return Twiligent: 'heatmap' (rata-rata engagement
 *   gabungan hari x jam, 7x24) + 'heatmapPosts' (jumlah posting per sel)
 *   — dibutuhkan kartu Analytics untuk menggambar heatmap 7 baris x 24
 *   kolom. Nilai sel memakai rumus rata-rata yang sama.
 * - Kolom baru CONTENT_METRICS (append-only, pola setupInboxTabs):
 *   'instagram_media_id', 'published_at' (timestamp IG). content_id baris
 *   sync = IG media id; dedup key = instagram_media_id.
 * - Scope v1: Instagram SAJA. YouTube eksplisit DI LUAR scope (tidak ada
 *   data publish-time engagement tersimpan).
 * - TIDAK ADA token/secret/password di file ini.
 *
 * ROUTE CASES — tambahkan ke routePostAction_() di Code.gs LIVE
 * (salinan persis; letakkan berdekatan dengan case 'sync_inbox_batch' /
 * 'reply_inbox' yang sudah ada):
 * case 'get_best_time': return computeBestTime_(body.brand, body.platform || 'Instagram');
 * case 'save_content_metrics': return saveContentMetrics_(body.metrics || [], body.brand);
 * // 'save_content_metrics' server-to-server SAJA (dipanggil
 * // /api/social-sync mode=sync_metrics dengan secret) — JANGAN masukkan
 * // ke POST_ACTION_ALLOWLIST gas-proxy. 'get_best_time' BOLEH masuk
 * // allowlist (baca frontend).
 *
 * SETUP — jalankan SEKALI di editor setelah deploy (atau otomatis dipanggil
 * saveContentMetrics_ di awal):
 * setupBestTimeColumns_()
 * LANGKAH PERTAMA SEBELUM ITU (wajib, lihat DEPLOY-NOTES.md langkah 1):
 * verifikasi header live CONTENT_METRICS di Sheets — header repo
 * (Config.gs:86) masih TODO VERIFIKASI vs live.
 * ============================================================================
 */

/* Header lengkap tab CONTENT_METRICS: 9 kolom lama (klaim repo
 * Config.gs:86 — TODO VERIFIKASI vs live; urutan dipertahankan) + 2 kolom
 * baru di akhir. JANGAN ubah urutan 9 kolom pertama. */
var BEST_TIME_HEADERS = [
  'content_id', 'brand_name', 'platform', 'views', 'likes',
  'comments', 'shares', 'engagement_rate', 'recorded_at',
  /* Kolom baru (4 Des 2026, Best Time v1): */
  'instagram_media_id', // id media IG (Graph API); kunci dedup sync
  'published_at' // timestamp terbit IG (ISO 8601 dari Graph API)
];

var BEST_TIME_SHEET = 'CONTENT_METRICS';
var BEST_TIME_MIN_SAMPLE = 10;
var BEST_TIME_TIMEZONE = 'Asia/Jakarta';
var BEST_TIME_DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
var BEST_TIME_DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/* ------------------------------ setup ------------------------------ */

/* Buat tab bila belum ada; bila sudah ada, tambahkan kolom baru yang belum
 * ada di akhir header. Idempotent, tidak menimpa data. Pola setupInboxTabs
 * (Inbox.gs:83-126). Jalankan sekali — atau biarkan saveContentMetrics_
 * memanggilnya otomatis di awal. */
function setupBestTimeColumns_() {
  var name = BEST_TIME_SHEET;
  if (typeof ensureSheetExists === 'function') {
    ensureSheetExists(name, BEST_TIME_HEADERS);
  } else if (typeof getSheet === 'function') {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = ss.getSheetByName(name);
    if (!sh) {
      sh = ss.insertSheet(name);
      sh.getRange(1, 1, 1, BEST_TIME_HEADERS.length).setValues([BEST_TIME_HEADERS]);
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
    BEST_TIME_HEADERS.forEach(function (h) {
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

function bt_num_(v) {
  var n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/* Rata-rata Twiligent (analyticsMath.ts): 0 bila count = 0, bila tidak
 * Math.round(total / count). */
function bt_roundedAverage_(total, count) {
  return count > 0 ? Math.round(total / count) : 0;
}

/* pickHighest Twiligent (analyticsMath.ts): reduce dengan akumulator
 * items[0] + perbandingan strict '>' — seri dimenangkan bucket paling awal.
 * Pemanggil HARUS menyaring dulu ke bucket posts > 0 (lihat compute). */
function bt_pickHighest_(items, field) {
  if (!items || items.length === 0) return null;
  return items.reduce(function (best, item) {
    return item[field] > best[field] ? item : best;
  }, items[0]);
}

/* Parse published_at (string ISO dari Graph API, atau Date dari sheet).
 * null bila kosong / tidak valid — baris seperti itu dilewati utuh. */
function bt_parseDate_(v) {
  if (v === undefined || v === null || v === '') return null;
  var d = (v instanceof Date) ? v : new Date(String(v));
  if (isNaN(d.getTime())) return null;
  return d;
}

/* ------------------------- tulis metrik (sync) --------------------------- */

/* Upsert batch metrik Instagram dari /api/social-sync mode=sync_metrics.
 * Pola syncInboxBatch_ (Code.gs:342-358): baca existing ke map dedup,
 * DB_insert hanya yang baru, DB_update bila sudah ada.
 * Dedup key: instagram_media_id (BUKAN content_id — media IG yang terbit
 * di luar ContentPlanz tidak punya content_id CONTENTS).
 * - INSERT: content_id = instagram_media_id; views = 0 (reach TIDAK
 * diambil sync ini — JANGAN karang angka); shares = 0; engagement_rate
 * kosong (views = 0, tidak bisa dihitung); recorded_at = now ISO.
 * - UPDATE: hanya likes/comments/published_at/recorded_at/brand_name yang
 * ditulis ulang. views/shares/engagement_rate SENGAJA TIDAK disentuh —
 * nilainya bisa berasal dari sumber lain (mis. entri manual) dan sync
 * ini tidak membawa angka pengganti yang benar.
 * Mengembalikan { success, added, updated, skipped }. */
function saveContentMetrics_(metrics, brandName) {
  var list = metrics || [];
  if (!Array.isArray(list)) return { success: false, error: 'metrics harus berupa array.' };
  if (list.length === 0) return { success: true, added: 0, updated: 0, skipped: 0 };

  /* Pastikan tab + 2 kolom baru ada sebelum menulis (idempotent). */
  var setup = setupBestTimeColumns_();
  if (!setup.success) return { success: false, error: setup.error || 'Gagal menyiapkan tab CONTENT_METRICS.' };

  var sheetName = (typeof SHEET_NAMES !== 'undefined' && SHEET_NAMES.contentMetrics)
    ? SHEET_NAMES.contentMetrics : BEST_TIME_SHEET;
  var known = {};
  try {
    DB_getAll(sheetName).forEach(function (m) {
      if (m.instagram_media_id) known[String(m.instagram_media_id)] = true;
    });
  } catch (e) {
    return { success: false, error: 'Gagal membaca ' + sheetName + ': ' + e.message };
  }

  var nowIso = new Date().toISOString();
  var added = 0, updated = 0, skipped = 0;
  list.forEach(function (m) {
    var mediaId = String((m && m.instagram_media_id) || (m && m.content_id) || '');
    if (!mediaId) { skipped++; return; }
    var likes = bt_num_(m.likes);
    var comments = bt_num_(m.comments);
    var row = {
      content_id: mediaId,
      brand_name: (m.brand_name || brandName || ''),
      platform: 'Instagram',
      views: 0,
      likes: likes,
      comments: comments,
      shares: 0,
      engagement_rate: '',
      recorded_at: (m.recorded_at || nowIso),
      instagram_media_id: mediaId,
      published_at: (m.published_at || '')
    };
    if (known[mediaId]) {
      /* Sudah ada: perbarui metriknya saja (lihat catatan di atas —
       * views/shares/engagement_rate tidak disentuh). */
      var res = DB_update(sheetName, mediaId, 'instagram_media_id', {
        brand_name: row.brand_name,
        likes: likes,
        comments: comments,
        recorded_at: row.recorded_at,
        published_at: row.published_at
      });
      if (res.success) updated++; else skipped++;
    } else {
      var ins = DB_insert(sheetName, row);
      if (ins.success) { added++; known[mediaId] = true; }
      else skipped++;
    }
  });
  return { success: true, added: added, updated: updated, skipped: skipped };
}

/* ------------------------------ hitung best time ------------------------------ */

/* Hitung Best Time to Post dari CONTENT_METRICS tersimpan (Instagram saja).
 * Port summarizeTiming Twiligent + 3 deviasi v1 (lihat header file).
 * - brand: nama brand, atau 'ALL'/kosong = semua brand.
 * - platform: v1 hanya 'Instagram'; platform lain -> error jujur.
 * - sampleSize < 10 -> { success:true, sampleSize, enoughData:false }
 *   TANPA best day/hour (JANGAN kembalikan jam karangan).
 * - sampleSize >= 10 -> paket lengkap + heatmap 7x24. */
function computeBestTime_(brand, platform) {
  var plat = (platform || 'Instagram');
  if (plat !== 'Instagram') {
    return { success: false, error: 'Best Time v1 hanya mendukung Instagram (platform diminta: ' + plat + ').' };
  }
  var sheetName = (typeof SHEET_NAMES !== 'undefined' && SHEET_NAMES.contentMetrics)
    ? SHEET_NAMES.contentMetrics : BEST_TIME_SHEET;
  var rows;
  try {
    rows = DB_getAll(sheetName);
  } catch (e) {
    return { success: false, error: 'Gagal membaca ' + sheetName + ': ' + e.message };
  }

  /* Pasangkan tanggal+media SEBELUM filter (perbaikan quirk Twiligent
   * §7.1.1): baris bertimestamp invalid dilewati utuh dan TIDAK dihitung
   * sebagai sampel, tanpa menggeser pasangan baris lain. */
  var valid = [];
  rows.forEach(function (r) {
    if (brand && brand !== 'ALL' && r.brand_name && String(r.brand_name) !== String(brand)) return;
    if (String(r.platform || '').trim() !== 'Instagram') return;
    var d = bt_parseDate_(r.published_at);
    if (!d) return;
    valid.push({ date: d, likes: bt_num_(r.likes), comments: bt_num_(r.comments) });
  });
  var sampleSize = valid.length;
  if (sampleSize < BEST_TIME_MIN_SAMPLE) {
    return { success: true, sampleSize: sampleSize, enoughData: false, timezone: BEST_TIME_TIMEZONE };
  }

  /* Bucket hari (7) + jam (24) + gabungan hari x jam (heatmap). */
  var dayBuckets = [], hourBuckets = [], joint = [];
  var i, h;
  for (i = 0; i < 7; i++) { dayBuckets.push({ count: 0, likes: 0, comments: 0 }); joint.push([]); for (h = 0; h < 24; h++) joint[i].push({ count: 0, likes: 0, comments: 0 }); }
  for (h = 0; h < 24; h++) hourBuckets.push({ count: 0, likes: 0, comments: 0 });

  valid.forEach(function (p) {
    /* Konversi eksplisit ke WIB (deviasi v1 dari Twiligent yang memakai
     * zona lokal server secara implisit). Pola 'u': hari ISO 1=Senin..
     * 7=Minggu -> dipetakan ke 0=Sunday..6=Saturday. Pola 'H': jam 0-23. */
    var isoDay = parseInt(Utilities.formatDate(p.date, BEST_TIME_TIMEZONE, 'u'), 10);
    var dow = isoDay % 7;
    var hour = parseInt(Utilities.formatDate(p.date, BEST_TIME_TIMEZONE, 'H'), 10);
    dayBuckets[dow].count++; dayBuckets[dow].likes += p.likes; dayBuckets[dow].comments += p.comments;
    hourBuckets[hour].count++; hourBuckets[hour].likes += p.likes; hourBuckets[hour].comments += p.comments;
    joint[dow][hour].count++; joint[dow][hour].likes += p.likes; joint[dow][hour].comments += p.comments;
  });

  var postsByDayOfWeek = dayBuckets.map(function (b, idx) {
    return {
      day: BEST_TIME_DAY_NAMES[idx],
      shortDay: BEST_TIME_DAY_SHORT[idx],
      posts: b.count,
      avgLikes: bt_roundedAverage_(b.likes, b.count),
      avgComments: bt_roundedAverage_(b.comments, b.count),
      avgEngagement: bt_roundedAverage_(b.likes + b.comments, b.count)
    };
  });
  var postsByHour = hourBuckets.map(function (b, idx) {
    return {
      hour: idx,
      label: idx + ':00', /* tanpa zero-padding, seperti Twiligent */
      posts: b.count,
      avgEngagement: bt_roundedAverage_(b.likes + b.comments, b.count)
    };
  });
  var heatmap = joint.map(function (row) {
    return row.map(function (b) { return bt_roundedAverage_(b.likes + b.comments, b.count); });
  });
  var heatmapPosts = joint.map(function (row) {
    return row.map(function (b) { return b.count; });
  });

  /* Pemenang = avgEngagement tertinggi, seri -> paling awal (strict >).
   * Guard posts > 0 (perbaikan quirk Twiligent §5): jangan pernah
   * kembalikan 'Sunday' dari bucket kosong. */
  var bestDay = bt_pickHighest_(postsByDayOfWeek.filter(function (x) { return x.posts > 0; }), 'avgEngagement');
  var bestHour = bt_pickHighest_(postsByHour.filter(function (x) { return x.posts > 0; }), 'avgEngagement');

  return {
    success: true,
    sampleSize: sampleSize,
    enoughData: true,
    bestPostingDay: bestDay ? bestDay.day : '',
    bestPostingHour: bestHour ? bestHour.label : '',
    postsByDayOfWeek: postsByDayOfWeek,
    postsByHour: postsByHour,
    heatmap: heatmap,
    heatmapPosts: heatmapPosts,
    timezone: BEST_TIME_TIMEZONE
  };
}
