/**
 * Klien Supabase untuk Worker: PostgREST + RPC + verifikasi JWT.
 *
 * - Akses data memakai secret key (env SUPABASE_SECRET_KEY) sebagai
 *   apikey + Bearer. Secret key melewati RLS, jadi Worker adalah satu-
 *   satunya jalur data; token OAuth di oauth_tokens hanya terbaca di
 *   sini (server), tidak pernah dikirim ke browser kecuali action
 *   server-ke-server yang memang memerlukannya.
 * - Auth pengguna: JWT Supabase Auth diverifikasi ke GET /auth/v1/user
 *   dengan publishable key (env SUPABASE_PUBLISHABLE_KEY).
 *
 * Semua method melempar Error dengan pesan dari PostgREST bila gagal;
 * pemanggil mengubahnya jadi {success:false, error} bergaya GAS.
 */
import { fetchWithTimeout } from "./util.js";

function restHeaders(env, extra = {}) {
  const key = env.SUPABASE_SECRET_KEY;
  if (!key) throw new Error("SUPABASE_SECRET_KEY belum diisi di env Worker");
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function rest(env, method, path, { body, prefer, timeoutMs = 30000 } = {}) {
  const base = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  if (!base) throw new Error("SUPABASE_URL belum diisi di env Worker");
  const headers = restHeaders(env, prefer ? { Prefer: prefer } : {});
  const res = await fetchWithTimeout(
    `${base}/rest/v1/${path}`,
    {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    timeoutMs
  );
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const msg =
      (data && (data.message || data.hint || data.code)) ||
      `PostgREST ${res.status}`;
    throw new Error(`supabase_${method}_${path.split("?")[0]}: ${msg}`);
  }
  return data;
}

/**
 * db.select('contents', 'brand_name=eq.Babol&order=scheduled_date.asc')
 * queryString adalah query PostgREST mentah (tanpa '?').
 */
export function makeDb(env) {
  return {
    select(table, queryString = "") {
      const qs = queryString ? `?${queryString}` : "";
      return rest(env, "GET", `${table}${qs}`);
    },
    async selectOne(table, queryString = "") {
      const rows = await this.select(table, queryString);
      return Array.isArray(rows) && rows.length ? rows[0] : null;
    },
    insert(table, rows, { returning = true } = {}) {
      return rest(env, "POST", table, {
        body: rows,
        prefer: returning ? "return=representation" : "return=minimal",
      });
    },
    upsert(table, rows, onConflict, { returning = true } = {}) {
      const qs = onConflict ? `?on_conflict=${encodeURIComponent(onConflict)}` : "";
      return rest(env, "POST", `${table}${qs}`, {
        body: rows,
        prefer:
          "resolution=merge-duplicates," +
          (returning ? "return=representation" : "return=minimal"),
      });
    },
    update(table, filterQueryString, patch, { returning = true } = {}) {
      return rest(env, "PATCH", `${table}?${filterQueryString}`, {
        body: patch,
        prefer: returning ? "return=representation" : "return=minimal",
      });
    },
    delete(table, filterQueryString) {
      return rest(env, "DELETE", `${table}?${filterQueryString}`, {
        prefer: "return=representation",
      });
    },
    rpc(fn, args = {}) {
      return rest(env, "POST", `rpc/${fn}`, { body: args });
    },
  };
}

/**
 * Verifikasi JWT pengguna ke Supabase Auth.
 * Mengembalikan objek user Supabase, atau null bila token tidak valid.
 */
export async function verifyUser(env, jwt) {
  if (!jwt) return null;
  const base = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const pub = env.SUPABASE_PUBLISHABLE_KEY;
  if (!base || !pub) throw new Error("SUPABASE_URL/PUBLISHABLE_KEY belum diisi");
  const res = await fetchWithTimeout(
    `${base}/auth/v1/user`,
    { headers: { apikey: pub, Authorization: `Bearer ${jwt}` } },
    15000
  );
  if (!res.ok) return null;
  const user = await res.json().catch(() => null);
  return user && user.id ? user : null;
}

/** Escape nilai untuk filter PostgREST eq. (kutip bila ada karakter khusus). */
export function eq(value) {
  const s = String(value);
  return /[",()]/.test(s) ? `eq."${s.replace(/"/g, '\\"')}"` : `eq.${s}`;
}
