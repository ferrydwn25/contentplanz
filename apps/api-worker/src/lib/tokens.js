/**
 * Akses token OAuth: metadata di oauth_connections, token di
 * oauth_tokens (server-only, RLS tanpa policy).
 *
 * Aturan keras warisan GAS v17:
 * - conn_id yang disebut eksplisit tapi tidak dikenal = GAGAL tegas,
 *   tidak pernah diam-diam memakai channel lain.
 * - Token tidak pernah masuk respons action pengguna; hanya modul
 *   publish/OAuth dan action server-ke-server yang membacanya.
 */
import { eq } from "./supabase.js";

export async function getConnection(db, connId) {
  if (!connId) return null;
  return db.selectOne("oauth_connections", `conn_id=${eq(connId)}`);
}

export async function listConnections(db, { brand, platform } = {}) {
  const filters = [];
  if (brand) filters.push(`brand_name=${eq(brand)}`);
  if (platform) filters.push(`platform=${eq(platform)}`);
  filters.push("order=created_at.asc");
  return db.select("oauth_connections", filters.join("&"));
}

/** Baris token untuk satu koneksi, atau null. */
export async function readToken(db, connId) {
  if (!connId) return null;
  return db.selectOne("oauth_tokens", `connection_id=${eq(connId)}`);
}

/**
 * Simpan/perbarui token satu koneksi (upsert per connection_id).
 * conn = baris oauth_connections (brand_name/platform wajib di skema).
 */
export async function saveToken(db, conn, token) {
  // refresh_token lama dipertahankan bila payload tidak membawa yang
  // baru (Google/TikTok tidak selalu mengirim ulang refresh token).
  let refreshToken = token.refresh_token ?? null;
  if (!refreshToken) {
    const existing = await readToken(db, conn.conn_id).catch(() => null);
    if (existing && existing.refresh_token) {
      refreshToken = existing.refresh_token;
    }
  }
  const row = {
    connection_id: conn.conn_id,
    brand_name: conn.brand_name,
    platform: conn.platform,
    platform_user_id: conn.platform_user_id ?? null,
    access_token: token.access_token ?? null,
    refresh_token: refreshToken,
    expires_at: token.expires_at ?? null,
    updated_at: new Date().toISOString(),
  };
  const rows = await db.upsert("oauth_tokens", [row], "connection_id");
  return Array.isArray(rows) ? rows[0] : row;
}

export async function deleteToken(db, connId) {
  return db.delete("oauth_tokens", `connection_id=${eq(connId)}`);
}

/**
 * Resolusi koneksi untuk publish, urutan seperti GAS v17:
 * conn_id eksplisit -> youtube_conn_id di baris konten -> koneksi
 * tunggal brand+platform (legacy). Lebih dari satu kandidat tanpa
 * pilihan eksplisit = gagal tegas supaya tidak salah channel.
 */
export async function resolveConnection(db, { connId, brand, platform }) {
  if (connId) {
    const conn = await getConnection(db, connId);
    if (!conn) throw new Error(`conn_id_tidak_dikenal: ${connId}`);
    return conn;
  }
  const conns = await listConnections(db, { brand, platform });
  const active = conns.filter(
    (c) => !c.status || String(c.status).toLowerCase() !== "disconnected"
  );
  if (active.length === 1) return active[0];
  if (active.length === 0) {
    throw new Error(`koneksi_tidak_ada: ${brand || ""}/${platform || ""}`);
  }
  throw new Error(
    `koneksi_ambigu: ${active.length} koneksi ${platform} untuk ${brand}, pilih conn_id`
  );
}
