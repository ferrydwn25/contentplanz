/**
 * Best Time to Post v1 (Instagram) — port gas-archive/BestTime.gs
 * (computeBestTime_ v17 + saveContentMetrics_) ke Worker + Supabase.
 *
 * Algoritma Twiligent (MIT): engagement = likes + comments; bucket
 * hari (0=Sunday..6=Saturday) dan jam (0-23) dalam Asia/Jakarta;
 * nilai bucket = rata-rata engagement per postingan
 * (Math.round(total/count), 0 bila count=0); pemenang avgEngagement
 * tertinggi, seri dimenangkan bucket paling awal (strict >), hanya
 * bucket posts>0. Minimum sampel 10 postingan valid — di bawah itu
 * TIDAK ada rekomendasi ({success:true, sampleSize, enoughData:false,
 * message:'Data belum cukup...'}), jangan karang jam.
 * Output lengkap: bestPostingDay, bestPostingHour, postsByDayOfWeek
 * (7), postsByHour (24), heatmap + heatmapPosts (7x24), timezone.
 *
 * Data: tabel content_metrics (platform='Instagram',
 * instagram_media_id = kunci dedup sync, published_at = timestamp
 * terbit IG). save_content_metrics upsert per instagram_media_id
 * (metric_id baris lama dipertahankan).
 *
 * Deviasi dari GAS karena skema Supabase:
 * - content_id TIDAK diisi instagram_media_id (di Sheets bebas; di
 *   Supabase content_id FK ke contents dan media IG bukan id konten).
 *   content_id hanya diisi bila caller mengirim content_id yang
 *   benar-benar ada di tabel contents; selain itu NULL.
 * - engagement_rate NULL (bukan '') bila tidak dihitung.
 * - Field views/shares/saves: GAS insert 0 dan update tidak
 *   menyentuhnya. Di sini field yang DIKIRIM caller ditulis apa
 *   adanya (sync analytics membawa angka asli); yang tidak dikirim
 *   tidak disentuh saat update dan 0/NULL saat insert — perilaku
 *   payload IG lama (likes/comments saja) tetap sama.
 */
import { fail, pick } from "../lib/util.js";
import { eq } from "../lib/supabase.js";

export const BEST_TIME_MIN_SAMPLE = 10;
export const BEST_TIME_TIMEZONE = "Asia/Jakarta";
const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEEKDAY_TO_DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function roundedAverage(total, count) {
  return count > 0 ? Math.round(total / count) : 0;
}

function pickHighest(items, field) {
  if (!items || items.length === 0) return null;
  return items.reduce(
    (best, item) => (item[field] > best[field] ? item : best),
    items[0]
  );
}

function parseDate(v) {
  if (v === undefined || v === null || v === "") return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

const jakartaFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: BEST_TIME_TIMEZONE,
  weekday: "short",
  hour: "2-digit",
  hourCycle: "h23",
});

/** {dow: 0=Sunday..6, hour: 0-23} dalam Asia/Jakarta. */
export function jakartaDowHour(date) {
  const parts = {};
  for (const p of jakartaFmt.formatToParts(date)) parts[p.type] = p.value;
  return { dow: WEEKDAY_TO_DOW[parts.weekday], hour: Number(parts.hour) % 24 };
}

/**
 * Hitung murni dari baris content_metrics (untuk tes + action).
 * rows: [{brand_name, platform, likes, comments, published_at}].
 * options: {brand, platform}. Platform selain Instagram -> error
 * jujur (v1 IG saja). Filter brand meniru GAS: brand kosong/'ALL' =
 * semua; baris tanpa brand_name tetap dihitung untuk brand mana pun
 * (quirk GAS dipertahankan supaya angka tidak berubah saat cutover).
 */
export function computeBestTime(rows, options = {}) {
  const brand = options.brand;
  const plat = options.platform || "Instagram";
  if (plat !== "Instagram") {
    return fail(
      `Best Time v1 hanya mendukung Instagram (platform diminta: ${plat}).`
    );
  }
  const valid = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r) continue;
    if (brand && brand !== "ALL" && r.brand_name && String(r.brand_name) !== String(brand)) {
      continue;
    }
    if (String(r.platform || "").trim() !== "Instagram") continue;
    const d = parseDate(r.published_at);
    if (!d) continue;
    valid.push({ date: d, likes: num(r.likes), comments: num(r.comments) });
  }
  const sampleSize = valid.length;
  if (sampleSize < BEST_TIME_MIN_SAMPLE) {
    return {
      success: true,
      sampleSize,
      enoughData: false,
      timezone: BEST_TIME_TIMEZONE,
      message:
        `Data belum cukup: baru ${sampleSize} postingan Instagram ` +
        `tersinkron (minimum ${BEST_TIME_MIN_SAMPLE}). ` +
        "Sinkronkan metrik dulu, lalu coba lagi.",
    };
  }

  const dayBuckets = [];
  const hourBuckets = [];
  const joint = [];
  for (let i = 0; i < 7; i++) {
    dayBuckets.push({ count: 0, likes: 0, comments: 0 });
    joint.push([]);
    for (let h = 0; h < 24; h++) joint[i].push({ count: 0, likes: 0, comments: 0 });
  }
  for (let h = 0; h < 24; h++) hourBuckets.push({ count: 0, likes: 0, comments: 0 });

  for (const p of valid) {
    const { dow, hour } = jakartaDowHour(p.date);
    for (const b of [dayBuckets[dow], hourBuckets[hour], joint[dow][hour]]) {
      b.count++;
      b.likes += p.likes;
      b.comments += p.comments;
    }
  }

  const postsByDayOfWeek = dayBuckets.map((b, idx) => ({
    day: DAY_NAMES[idx],
    shortDay: DAY_SHORT[idx],
    posts: b.count,
    avgLikes: roundedAverage(b.likes, b.count),
    avgComments: roundedAverage(b.comments, b.count),
    avgEngagement: roundedAverage(b.likes + b.comments, b.count),
  }));
  const postsByHour = hourBuckets.map((b, idx) => ({
    hour: idx,
    label: idx + ":00",
    posts: b.count,
    avgEngagement: roundedAverage(b.likes + b.comments, b.count),
  }));
  const heatmap = joint.map((row) =>
    row.map((b) => roundedAverage(b.likes + b.comments, b.count))
  );
  const heatmapPosts = joint.map((row) => row.map((b) => b.count));

  const bestDay = pickHighest(
    postsByDayOfWeek.filter((x) => x.posts > 0),
    "avgEngagement"
  );
  const bestHour = pickHighest(
    postsByHour.filter((x) => x.posts > 0),
    "avgEngagement"
  );

  return {
    success: true,
    sampleSize,
    enoughData: true,
    bestPostingDay: bestDay ? bestDay.day : "",
    bestPostingHour: bestHour ? bestHour.label : "",
    postsByDayOfWeek,
    postsByHour,
    heatmap,
    heatmapPosts,
    timezone: BEST_TIME_TIMEZONE,
  };
}

/* ------------------------- tulis metrik (sync) ------------------------- */

function inList(values) {
  // PostgREST in.(...) — kutip tiap nilai, escape kutip/backslash.
  return `in.(${values
    .map((v) => `"${String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
    .join(",")})`;
}

/**
 * Upsert batch metrik. Kunci dedup: instagram_media_id bila ada,
 * selain itu metric_id (caller analytics memakai metric_id
 * deterministik per platform+post). Mengembalikan
 * {success, added, updated, skipped} seperti GAS.
 */
export async function saveContentMetrics(db, metrics, brandName) {
  const list = metrics || [];
  if (!Array.isArray(list)) return fail("metrics harus berupa array.");
  if (list.length === 0) return { success: true, added: 0, updated: 0, skipped: 0 };

  // Normalisasi + dedup dalam batch (terakhir menang).
  const byKey = new Map();
  let skipped = 0;
  for (const m of list) {
    if (!m || typeof m !== "object") {
      skipped++;
      continue;
    }
    const mediaId = String(m.instagram_media_id || "").trim() || null;
    const metricId = String(m.metric_id || "").trim() || mediaId;
    if (!metricId) {
      skipped++;
      continue;
    }
    byKey.set(mediaId || metricId, { m, mediaId, metricId });
  }
  const items = [...byKey.values()];
  if (items.length === 0) return { success: true, added: 0, updated: 0, skipped };

  // Baris lama: cari per instagram_media_id dan per metric_id.
  const mediaIds = items.map((i) => i.mediaId).filter(Boolean);
  const metricIds = items.map((i) => i.metricId);
  const existingByMedia = new Map();
  const existingByMetric = new Map();
  const lookups = [];
  if (mediaIds.length) {
    lookups.push(
      db
        .select(
          "content_metrics",
          `select=metric_id,instagram_media_id,content_id,views,shares,saves,engagement_rate` +
            `&instagram_media_id=${inList(mediaIds)}`
        )
        .then((rows) => {
          for (const r of rows || []) {
            if (r.instagram_media_id) existingByMedia.set(String(r.instagram_media_id), r);
            existingByMetric.set(String(r.metric_id), r);
          }
        })
    );
  }
  lookups.push(
    db
      .select(
        "content_metrics",
        `select=metric_id,instagram_media_id,content_id,views,shares,saves,engagement_rate` +
          `&metric_id=${inList(metricIds)}`
      )
      .then((rows) => {
        for (const r of rows || []) existingByMetric.set(String(r.metric_id), r);
      })
  );
  await Promise.all(lookups);

  // content_id hanya bila benar-benar ada di contents (FK).
  const wantedContentIds = [
    ...new Set(
      items.map((i) => String(i.m.content_id || "").trim()).filter(Boolean)
    ),
  ];
  const knownContentIds = new Set();
  if (wantedContentIds.length) {
    const rows = await db.select(
      "contents",
      `select=content_id&content_id=${inList(wantedContentIds)}`
    );
    for (const r of rows || []) knownContentIds.add(String(r.content_id));
  }

  const nowIso = new Date().toISOString();
  let added = 0;
  let updated = 0;
  const rowsToUpsert = items.map(({ m, mediaId, metricId }) => {
    const existing =
      (mediaId && existingByMedia.get(mediaId)) || existingByMetric.get(metricId) || null;
    if (existing) updated++;
    else added++;
    const has = (k) => m[k] !== undefined && m[k] !== null && m[k] !== "";
    const contentId = String(m.content_id || "").trim();
    return {
      metric_id: existing ? existing.metric_id : metricId,
      content_id:
        contentId && knownContentIds.has(contentId)
          ? contentId
          : existing
            ? existing.content_id
            : null,
      brand_name: m.brand_name || brandName || null,
      platform: m.platform || "Instagram",
      views: has("views") ? num(m.views) : existing ? existing.views : 0,
      likes: num(m.likes),
      comments: num(m.comments),
      shares: has("shares") ? num(m.shares) : existing ? existing.shares : 0,
      saves: has("saves") ? num(m.saves) : existing ? existing.saves : null,
      engagement_rate: has("engagement_rate")
        ? Number(m.engagement_rate)
        : existing
          ? existing.engagement_rate
          : null,
      recorded_at: m.recorded_at || nowIso,
      instagram_media_id: mediaId || (existing && existing.instagram_media_id) || null,
      published_at: m.published_at || null,
      updated_at: nowIso,
    };
  });

  await db.upsert("content_metrics", rowsToUpsert, "metric_id", {
    returning: false,
  });
  return { success: true, added, updated, skipped };
}

export const actions = {
  async get_best_time(ctx, body) {
    const brand = pick(body, "brand", "brand_name", "brandName");
    const platform = body.platform || "Instagram";
    if (platform !== "Instagram") {
      return fail(
        `Best Time v1 hanya mendukung Instagram (platform diminta: ${platform}).`
      );
    }
    const rows = await ctx.db.select(
      "content_metrics",
      "select=brand_name,platform,likes,comments,published_at" +
        `&platform=${eq("Instagram")}&published_at=not.is.null&limit=5000`
    );
    return computeBestTime(rows || [], { brand, platform });
  },

  /**
   * Server-to-server di GAS (dipanggil social-sync); di Worker router
   * TIDAK memasukkannya ke SERVER_ONLY scaffold — koordinator perlu
   * memutuskan: tambahkan 'save_content_metrics' ke SERVER_ONLY bila
   * frontend tidak boleh menulis metrik. Handler ini sendiri aman
   * untuk pengguna login (hanya upsert metrik).
   */
  async save_content_metrics(ctx, body) {
    return saveContentMetrics(
      ctx.db,
      body.metrics || [],
      pick(body, "brand", "brand_name", "brandName")
    );
  },
};
