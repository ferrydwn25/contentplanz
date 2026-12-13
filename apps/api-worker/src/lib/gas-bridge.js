/**
 * Jembatan GAS (Fase 6, jalur transisi sampai Fase 10).
 *
 * Worker Cloudflare tidak punya kredensial Google Drive Ferry, jadi
 * byte file Drive privat dan sesi upload resumable Drive masih
 * dilayani GAS produksi lama (yang berjalan sebagai Ferry). Modul ini
 * satu-satunya jalur Worker -> GAS untuk action POST:
 *
 *   POST <GAS_EXEC_URL>  { secret: GAS_API_SECRET, action, ...payload }
 *
 * Env: GAS_EXEC_URL (var, sudah di wrangler.toml) + GAS_API_SECRET
 * (secret Worker, nilai sama dengan Script Property GAS). Keduanya
 * sudah terpasang di staging + produksi untuk impor token; jembatan
 * ini memakai pasangan yang sama. Saat Fase 10 (GAS dimatikan),
 * env ini dicabut dan pemanggil di sini harus sudah punya pengganti
 * (Drive API langsung / storage sendiri) — kegagalan env kosong di
 * bawah memang dibuat jelas supaya tidak ada yang diam-diam bergantung.
 *
 * Keamanan: secret hanya ada di body request server-ke-server, tidak
 * pernah masuk pesan error/log/respons. Pesan error GAS diteruskan
 * terpotong (itu pesan aplikasi, mis. "Jenis file tidak diizinkan"),
 * bukan isi respons mentah.
 */

const DEFAULT_TIMEOUT_MS = 60000;

export class GasBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GasBridgeError";
    this.code = code;
    // Kegagalan jembatan umumnya sementara (GAS cold start/timeout/
    // belum dikonfigurasi): pemanggil publish boleh retry di slot
    // berikutnya, bukan gagal permanen.
    this.retryable = true;
  }
}

/** True bila kedua env jembatan terisi. */
export function gasBridgeAvailable(env) {
  return Boolean(
    env && String(env.GAS_EXEC_URL || "").trim() &&
      String(env.GAS_API_SECRET || "").trim()
  );
}

function bridgeConfigError(env) {
  if (!env || !String(env.GAS_EXEC_URL || "").trim()) {
    return new GasBridgeError(
      "jembatan_gas_belum_dikonfigurasi",
      "Jembatan GAS belum aktif: env GAS_EXEC_URL belum diisi di Worker."
    );
  }
  if (!String(env.GAS_API_SECRET || "").trim()) {
    return new GasBridgeError(
      "jembatan_gas_belum_dikonfigurasi",
      "Jembatan GAS belum aktif: env GAS_API_SECRET belum diisi di Worker."
    );
  }
  return null;
}

/**
 * POST satu action ke GAS. Mengembalikan body JSON GAS apa adanya
 * bila success !== false; melempar GasBridgeError bila env kosong,
 * jaringan/timeout gagal, HTTP bukan 2xx, JSON tidak valid, atau GAS
 * menjawab success:false (pesan error GAS diteruskan terpotong).
 * deps.fetchImpl bisa disuntik untuk tes unit.
 */
export async function postGasAction(env, action, payload = {}, deps = {}) {
  const configError = bridgeConfigError(env);
  if (configError) throw configError;
  const fetchImpl = deps.fetchImpl || fetch;
  const timeoutMs = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(String(env.GAS_EXEC_URL).trim(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: String(env.GAS_API_SECRET).trim(),
        action,
        ...(payload || {}),
      }),
      redirect: "follow",
      signal: controller.signal,
    });
  } catch (err) {
    throw new GasBridgeError(
      "jembatan_gas_gagal",
      err && err.name === "AbortError"
        ? `Jembatan GAS timeout (${timeoutMs} ms) pada action ${action}.`
        : `Jembatan GAS tidak terjangkau pada action ${action}: ${String((err && err.message) || err).slice(0, 200)}`
    );
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new GasBridgeError(
      "jembatan_gas_gagal",
      `Jembatan GAS mengembalikan HTTP ${res.status} pada action ${action}.`
    );
  }
  if (!data || typeof data !== "object") {
    throw new GasBridgeError(
      "jembatan_gas_gagal",
      `Jembatan GAS mengembalikan respons bukan JSON pada action ${action}.`
    );
  }
  if (data.success === false) {
    throw new GasBridgeError(
      "jembatan_gas_ditolak",
      String(data.error || `GAS menolak action ${action} tanpa pesan.`).slice(0, 400)
    );
  }
  return data;
}

/** Decode base64 (tanpa Buffer) menjadi Uint8Array. */
export function decodeBase64(b64) {
  const clean = String(b64 || "").replace(/^data:[^,]*,/, "").replace(/\s/g, "");
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Ambil sumber byte file Drive privat lewat GAS get_youtube_source.
 * Kontrak GAS live yang dipakai worker/dispatcher lama:
 *   { success, mode?, downloadUrl, accessToken, fileSize, mimeType,
 *     fileName }
 * Arsip v17 juga mengenal mode base64 untuk file <= 100 MB:
 *   { success, mode:'base64', base64, fileSize, mimeType, fileName }
 * Keduanya diterima dan dinormalisasi; respons tanpa downloadUrl
 * maupun base64 adalah kegagalan jelas, bukan sukses kosong.
 * Mengembalikan { fileId, mode, downloadUrl, accessToken, base64,
 * fileSize, mimeType, fileName }.
 */
export async function fetchDriveSource(env, fileId, deps = {}) {
  const id = String(fileId || "").trim();
  if (!id) {
    throw new GasBridgeError(
      "file_id_kosong",
      "fileId Drive wajib diisi untuk mengambil sumber video."
    );
  }
  const data = await postGasAction(env, "get_youtube_source", { fileId: id }, deps);
  const downloadUrl = String(data.downloadUrl || data.download_url || "");
  const accessToken = String(data.accessToken || data.access_token || "");
  const base64 = typeof data.base64 === "string" && data.base64 ? data.base64 : "";
  const fileSize = Number(data.fileSize || data.file_size || 0) || 0;
  if (!downloadUrl && !base64) {
    throw new GasBridgeError(
      "jembatan_gas_sumber_kosong",
      "GAS tidak mengembalikan sumber video yang valid (downloadUrl/base64 kosong) untuk file Drive ini."
    );
  }
  if (downloadUrl && fileSize <= 0) {
    throw new GasBridgeError(
      "jembatan_gas_sumber_kosong",
      "GAS tidak mengembalikan fileSize yang valid untuk file Drive ini."
    );
  }
  return {
    fileId: id,
    mode: base64 && !downloadUrl ? "base64" : "large",
    downloadUrl,
    accessToken,
    base64,
    fileSize,
    mimeType: String(data.mimeType || data.mime_type || "video/mp4"),
    fileName: String(data.fileName || data.file_name || ""),
  };
}
