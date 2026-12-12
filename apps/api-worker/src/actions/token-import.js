/**
 * Impor token OAuth dari GAS produksi ke tabel oauth_tokens Supabase.
 *
 * Action server-only `import_oauth_tokens_from_gas` (lihat router.js
 * SERVER_ONLY; hanya header x-api-secret / body.secret yang diterima).
 *
 * Alur: Worker memanggil GET <GAS_EXEC_URL>?api=oauth_tokens&secret=...
 * (kontrak GAS v17: doGet memeriksa p.secret lewat validateSecret, lalu
 * handleGetOAuthTokens -> getSecureOAuthTokensForServer mengembalikan
 * {success:true, connections:[{conn_id, brand_name, platform,
 * platform_user_id, username, access_token, refresh_token, expires_at,
 * status}]} hanya untuk koneksi berstatus Connected). Token dipetakan
 * ke baris oauth_connections yang sudah termigrasi, lalu di-upsert ke
 * oauth_tokens (unik per connection_id) lewat PostgREST secret key.
 *
 * Keamanan nilai token:
 * - Nilai token tidak pernah masuk respons action, log aktivitas
 *   (router hanya mencatat "ok"/error), pesan error, atau file.
 *   Respons hanya hitungan + daftar tak-terpetakan berisi
 *   brand/platform/platform_user_id/alasan.
 * - Kegagalan fetch/parse GAS menghasilkan error generik berisi status
 *   HTTP saja; isi respons GAS tidak diteruskan. fetchWithTimeout dari
 *   lib/util.js SENGAJA tidak dipakai karena pesan timeout-nya
 *   menyertakan URL, dan URL GAS membawa secret di query (kontrak GAS
 *   memang begitu; pola yang sama dipakai social-sync Vercel lama).
 * - Query ke oauth_tokens yang sudah ada hanya memilih
 *   connection_id + updated_at, tidak pernah kolom token.
 *
 * Pemetaan (berurutan):
 * 1. conn_id GAS persis sama dengan oauth_connections.conn_id.
 * 2. brand_name + platform (trim, case-insensitive) + platform_user_id
 *    persis, bila GAS membawa platform_user_id.
 * 3. Legacy: GAS tanpa platform_user_id, atau baris DB tanpa
 *    platform_user_id, hanya dipetakan bila kandidat brand+platform
 *    tepat satu. Lebih dari satu kandidat = ambigu, tidak ditebak,
 *    dilaporkan di `unmapped` dengan alasan.
 *
 * Idempoten + kebijakan timpa:
 * - Upsert per connection_id; menjalankan dua kali menghasilkan baris
 *   yang sama (hanya updated_at yang bergerak).
 * - Baris oauth_tokens yang updated_at-nya LEBIH BARU dari waktu impor
 *   dimulai tidak ditimpa (ada reconnect segar yang balapan dengan
 *   impor); dihitung sebagai skipped_newer_existing. Selain itu impor
 *   menimpa, karena token GAS adalah sumber kebenaran saat cutover.
 * - access_token/refresh_token kosong dari GAS tidak menimpa nilai
 *   lama: kolom itu dihilangkan dari payload upsert (dikelompokkan per
 *   himpunan kolom, karena PostgREST mengisi kolom yang hilang di
 *   sebagian baris batch dengan null).
 * - platform_user_id/expires_at di oauth_connections dilengkapi dari
 *   GAS hanya bila baris DB masih kosong (platform_user_id) atau GAS
 *   membawa expires_at; dihitung sebagai connections_updated.
 */
import { eq } from "../lib/supabase.js";

const GAS_TIMEOUT_MS = 60000;

function norm(value) {
  return String(value ?? "").trim();
}

function normKey(value) {
  return norm(value).toLowerCase();
}

function validExpiresAt(value) {
  const s = norm(value);
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/**
 * Petakan koneksi GAS ke baris oauth_connections.
 * Mengembalikan {mapped:[{gas, conn}], unmapped:[{brand_name, platform,
 * platform_user_id, reason}], skippedNoToken:number, duplicates:number}.
 * Fungsi murni untuk tes; nilai token hanya lewat di objek gas.
 */
export function mapGasConnections(gasConnections, dbConnections) {
  const byConnId = new Map();
  const byBrandPlatform = new Map();
  for (const conn of dbConnections || []) {
    if (conn && conn.conn_id) byConnId.set(String(conn.conn_id), conn);
    const key = `${normKey(conn.brand_name)}|${normKey(conn.platform)}`;
    if (!byBrandPlatform.has(key)) byBrandPlatform.set(key, []);
    byBrandPlatform.get(key).push(conn);
  }

  const mapped = [];
  const unmapped = [];
  const seenConnIds = new Set();
  let skippedNoToken = 0;
  let duplicates = 0;

  for (const gas of gasConnections || []) {
    const brand = norm(gas && gas.brand_name);
    const platform = norm(gas && gas.platform);
    const userId = norm(gas && gas.platform_user_id);
    const hasToken = Boolean(norm(gas && gas.access_token) || norm(gas && gas.refresh_token));
    if (!hasToken) {
      skippedNoToken += 1;
      continue;
    }

    let conn = null;
    let reason = "";
    if (gas.conn_id && byConnId.has(String(gas.conn_id))) {
      conn = byConnId.get(String(gas.conn_id));
    } else {
      const candidates =
        byBrandPlatform.get(`${normKey(brand)}|${normKey(platform)}`) || [];
      if (userId) {
        const exact = candidates.filter(
          (c) => norm(c.platform_user_id) === userId
        );
        if (exact.length === 1) {
          conn = exact[0];
        } else if (exact.length > 1) {
          reason = "ambiguous_exact_match";
        } else {
          const legacy = candidates.filter((c) => !norm(c.platform_user_id));
          if (legacy.length === 1 && candidates.length === 1) {
            conn = legacy[0];
          } else if (candidates.length === 0) {
            reason = "no_matching_connection";
          } else {
            reason = "no_exact_platform_user_id_match";
          }
        }
      } else if (candidates.length === 1) {
        conn = candidates[0];
      } else if (candidates.length === 0) {
        reason = "no_matching_connection";
      } else {
        reason = "ambiguous_legacy_without_platform_user_id";
      }
    }

    if (!conn) {
      unmapped.push({
        brand_name: brand,
        platform,
        platform_user_id: userId || null,
        reason: reason || "no_matching_connection",
      });
      continue;
    }
    if (seenConnIds.has(String(conn.conn_id))) {
      duplicates += 1;
      continue;
    }
    seenConnIds.add(String(conn.conn_id));
    mapped.push({ gas, conn });
  }

  return { mapped, unmapped, skippedNoToken, duplicates };
}

/** Baris upsert oauth_tokens; kolom token kosong dihilangkan. */
export function buildTokenRow(gas, conn) {
  const row = {
    connection_id: String(conn.conn_id),
    brand_name: norm(conn.brand_name) || norm(gas.brand_name),
    platform: norm(conn.platform) || norm(gas.platform),
    platform_user_id: norm(conn.platform_user_id) || norm(gas.platform_user_id) || null,
    expires_at: validExpiresAt(gas.expires_at),
  };
  const access = norm(gas.access_token);
  const refresh = norm(gas.refresh_token);
  if (access) row.access_token = access;
  if (refresh) row.refresh_token = refresh;
  return row;
}

/** Kelompokkan baris per himpunan kolom agar kolom hilang tidak jadi null. */
export function groupRowsByColumns(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = Object.keys(row).sort().join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
}

async function fetchGasTokens(env, fetchImpl) {
  const execUrl = norm(env.GAS_EXEC_URL);
  const secret = norm(env.GAS_API_SECRET);
  if (!execUrl) throw new Error("GAS_EXEC_URL belum diisi di env Worker");
  if (!secret) throw new Error("GAS_API_SECRET belum diisi di env Worker");
  const sep = execUrl.includes("?") ? "&" : "?";
  const url = `${execUrl}${sep}api=oauth_tokens&secret=${encodeURIComponent(secret)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GAS_TIMEOUT_MS);
  let res;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (err) {
    // Jangan sertakan URL/pesan asli: URL membawa secret.
    throw new Error(
      err && err.name === "AbortError"
        ? "gas_oauth_tokens_timeout"
        : "gas_oauth_tokens_fetch_failed"
    );
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`gas_oauth_tokens_http_${res.status}`);
  }
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error("gas_oauth_tokens_invalid_json");
  }
  if (!data || data.success !== true || !Array.isArray(data.connections)) {
    throw new Error("gas_oauth_tokens_unexpected_response");
  }
  return data.connections;
}

/**
 * Handler action. deps.fetchImpl bisa disuntik untuk tes unit;
 * produksi memakai fetch global Worker.
 */
export async function importOAuthTokensFromGas(ctx, body = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const startedAt = deps.now ? deps.now() : new Date();
  const gasConnections = await fetchGasTokens(ctx.env, fetchImpl);

  const dbConnections = await ctx.db.select(
    "oauth_connections",
    "select=conn_id,brand_name,platform,platform_user_id,expires_at,status"
  );
  const { mapped, unmapped, skippedNoToken, duplicates } =
    mapGasConnections(gasConnections, dbConnections);

  const existing = await ctx.db.select(
    "oauth_tokens",
    "select=connection_id,updated_at"
  );
  const existingByConn = new Map(
    (existing || []).map((r) => [String(r.connection_id), r])
  );

  const rows = [];
  let skippedNewerExisting = 0;
  let connectionsUpdated = 0;
  for (const { gas, conn } of mapped) {
    const prev = existingByConn.get(String(conn.conn_id));
    if (
      prev &&
      prev.updated_at &&
      Date.parse(prev.updated_at) > startedAt.getTime()
    ) {
      skippedNewerExisting += 1;
      continue;
    }
    rows.push(buildTokenRow(gas, conn));

    const patch = {};
    if (!norm(conn.platform_user_id) && norm(gas.platform_user_id)) {
      patch.platform_user_id = norm(gas.platform_user_id);
    }
    const expiresAt = validExpiresAt(gas.expires_at);
    if (expiresAt && expiresAt !== validExpiresAt(conn.expires_at)) {
      patch.expires_at = expiresAt;
    }
    if (Object.keys(patch).length) {
      await ctx.db.update(
        "oauth_connections",
        `conn_id=${eq(conn.conn_id)}`,
        patch,
        { returning: false }
      );
      connectionsUpdated += 1;
    }
  }

  for (const group of groupRowsByColumns(rows)) {
    await ctx.db.upsert("oauth_tokens", group, "connection_id", {
      returning: false,
    });
  }

  return {
    success: true,
    received: gasConnections.length,
    mapped: mapped.length,
    imported: rows.length,
    unmapped,
    unmapped_count: unmapped.length,
    skipped_no_token: skippedNoToken,
    skipped_duplicates: duplicates,
    skipped_newer_existing: skippedNewerExisting,
    connections_updated: connectionsUpdated,
  };
}

export const actions = {
  import_oauth_tokens_from_gas: (ctx, body) =>
    importOAuthTokensFromGas(ctx, body),
};
