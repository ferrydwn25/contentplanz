/**
 * Util bersama API Worker ContentPlanz.
 * Tanpa Node API: hanya Web API standar (fetch, URL, crypto) supaya
 * jalan di Cloudflare Workers dan bisa dites dengan node biasa.
 */

export function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/** fetch dengan timeout; error jelas, tidak menggantung selamanya. */
export async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`timeout_${timeoutMs}ms: ${String(url).slice(0, 120)}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalisasi jam ke "HH:MM" dua digit (syarat CHECK scheduled_time dan
 * jalur publish: "9:00" harus jadi "09:00"). Mengembalikan null bila
 * kosong/tidak valid.
 */
export function normalizeTime(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s) return null;
  const m = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;
  return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

/**
 * Backoff retry publish (semantik markPublishResult GAS v17):
 * percobaan gagal ke-1..4 menunggu 5/15/30/60 menit, ke-5 Failed.
 * attemptsAfter = jumlah percobaan SETELAH kegagalan ini dicatat.
 */
export function publishBackoffMinutes(attemptsAfter) {
  const table = [5, 15, 30, 60];
  if (attemptsAfter >= 5) return null; // Failed, tidak retry lagi
  return table[Math.max(0, attemptsAfter - 1)] ?? 60;
}

/** Bagian tanggal/jam Asia/Jakarta dari sebuah Date. */
export function jakartaParts(date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  const parts = {};
  for (const p of fmt.formatToParts(date)) parts[p.type] = p.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: parts.hour,
    minute: parts.minute,
    time: `${parts.hour}:${parts.minute}`,
    weekday: parts.weekday,
  };
}

/** UUID acak (crypto Web API, tersedia di Workers dan node >= 19). */
export function newId() {
  return crypto.randomUUID();
}

/** Perbandingan string constant-time untuk secret server-ke-server. */
export function timingSafeEqual(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/** Ambil nilai pertama yang terisi dari beberapa nama field (camel/snake). */
export function pick(obj, ...names) {
  for (const n of names) {
    if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== "") {
      return obj[n];
    }
  }
  return undefined;
}

/** Error domain bergaya GAS: {success:false, error}. */
export function fail(error) {
  return { success: false, error: String(error) };
}
