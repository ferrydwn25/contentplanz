/**
 * Publish TikTok untuk Cloudflare Worker (Fase 2 migrasi).
 * Port dari apps/api/lib/tiktokPublish.js (Content Posting API
 * Direct Post): creator_info/query -> video/init -> upload chunk
 * FILE_UPLOAD (atau tunggu PULL_FROM_URL) -> status/fetch polling.
 *
 * Keputusan Ferry 12 Des 2026: HANYA push_by_file (FILE_UPLOAD)
 * sebagai jalur utama karena domain belum terverifikasi di portal
 * TikTok developer (domain contentplanz.cv terverifikasi 13 Des,
 * tapi FILE_UPLOAD tetap jalur utama). PULL_FROM_URL hanya bila
 * tidak ada sumber byte sama sekali. Byte diambil dari URL publik
 * video_url (streaming Range per chunk); video Drive privat diambil
 * lewat jembatan GAS (Fase 6, lib/gas-bridge.js) lalu di-stream
 * dengan header Authorization dari GAS. Jembatan gagal = gagal
 * jelas retryable, bukan diam-diam PULL_FROM_URL ke Drive.
 *
 * Audit: client belum diaudit dibatasi SELF_ONLY oleh TikTok.
 * Wrapper meminta SELF_ONLY secara eksplisit (env
 * TIKTOK_PRIVACY_LEVEL bisa mengubahnya setelah audit lolos);
 * tidak pernah memaksa publik. Published hanya PUBLISH_COMPLETE.
 *
 * Kepatuhan Content Sharing Guidelines (Direct Post, 30 Des 2026):
 * baris composer baru membawa contents.tiktok_options (privacy yang
 * dipilih manual user dari privacy_level_options, allow
 * comment/duet/stitch, commercial disclosure brand_organic/
 * brand_content, conn_id akun terpilih). Pilihan itu diteruskan apa
 * adanya ke post_info (brand_organic_toggle/brand_content_toggle,
 * disable_* = kebalikan allow, digabung penonaktifan kreator) dan
 * TIDAK PERNAH diganti default publik diam-diam: privacy kosong /
 * tidak lagi ditawarkan kreator / branded content SELF_ONLY =
 * error jelas. Baris lama tanpa tiktok_options tetap perilaku lama
 * (env TIKTOK_PRIVACY_LEVEL atau PUBLIC_TO_EVERYONE dengan fallback
 * opsi terpublik kreator) supaya antrean lama tidak rusak.
 */
import { fetchWithTimeout } from "../lib/util.js";
import { decodeBase64, fetchDriveSource } from "../lib/gas-bridge.js";
import {
  bytesSource,
  isDriveUrl,
  isPublicUrl,
  openByteSource,
  parseDriveFileId,
  truncate,
} from "./youtube.js";

const TIKTOK_API_BASE = "https://open.tiktokapis.com";
const ENDPOINT_CREATOR_INFO = "/v2/post/publish/creator_info/query/";
const ENDPOINT_VIDEO_INIT = "/v2/post/publish/video/init/";
const ENDPOINT_STATUS_FETCH = "/v2/post/publish/status/fetch/";

export const MIN_CHUNK_SIZE = 5 * 1024 * 1024;
export const MAX_CHUNK_SIZE = 64 * 1024 * 1024;
const MAX_LAST_CHUNK_SIZE = 128 * 1024 * 1024;
const DEFAULT_CHUNK_SIZE = 10 * 1024 * 1024;
const MAX_TITLE_LENGTH = 2200;
const MAX_VIDEO_SIZE = 4 * 1024 * 1024 * 1024;
const POLL_BUDGET_MS = 180000;
const POLL_INTERVAL_MS = 5000;
const API_TIMEOUT_MS = 30000;
const CHUNK_TIMEOUT_MS = 120000;
const MAX_BUFFER_BYTES = 100 * 1024 * 1024;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TikTokPublishError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "TikTokPublishError";
    this.code = code;
    this.tiktokCode = options.tiktokCode || null;
    this.tiktokMessage = options.tiktokMessage || null;
    this.publishId = options.publishId || null;
    this.retryable = options.retryable !== false;
    this.failReason = options.failReason || null;
  }
}

async function parseTikTokResponse(res, publishId) {
  let body = {};
  try {
    body = await res.json();
  } catch {
    throw new TikTokPublishError(
      "tiktok_respons_tidak_valid",
      "TikTok mengembalikan respons yang bukan JSON (HTTP " + res.status + ").",
      { publishId, retryable: true }
    );
  }
  const err = body && body.error ? body.error : {};
  const code = err.code || "";
  if (!res.ok || (code && code !== "ok")) {
    const tiktokMessage = truncate(err.message || ("HTTP " + res.status), 300);
    throw new TikTokPublishError(
      "tiktok_api_error",
      "TikTok menolak permintaan (" + (code || "HTTP " + res.status) + "): " + tiktokMessage,
      {
        tiktokCode: code || ("HTTP_" + res.status),
        tiktokMessage,
        publishId,
        retryable: !/access_token_invalid|access_token_expired|scope_not_authorized|invalid/i.test(code),
      }
    );
  }
  return body.data || {};
}

/** Privacy level resmi TikTok Direct Post. */
export const TIKTOK_PRIVACY_LEVELS = [
  "PUBLIC_TO_EVERYONE",
  "MUTUAL_FOLLOW_FRIENDS",
  "FOLLOWER_OF_CREATOR",
  "SELF_ONLY",
];

function toOptionBool(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value ?? "").trim().toLowerCase();
  if (["true", "1", "yes"].includes(s)) return true;
  if (["false", "0", "no", ""].includes(s)) return false;
  return false;
}

/**
 * Normalisasi contents.tiktok_options (objek jsonb atau string JSON)
 * ke bentuk kanonis, hanya field yang dikenal. Mengembalikan null
 * bila tidak ada opsi sama sekali (baris lama / bukan composer) —
 * null inilah penanda jalur legacy, jadi objek kosong pun null.
 * Objek yang membawa field apa pun dipertahankan apa adanya
 * (privacy_level bisa kosong; validasi yang menolaknya, bukan
 * normalisasi yang mengisinya diam-diam).
 */
export function normalizeTikTokOptions(raw) {
  let o = raw;
  if (typeof o === "string") {
    if (!o.trim()) return null;
    try {
      o = JSON.parse(o);
    } catch {
      return { privacy_level: "", invalid_json: true };
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const keys = [
    "privacy_level", "privacyLevel",
    "allow_comment", "allowComment", "allow_duet", "allowDuet",
    "allow_stitch", "allowStitch",
    "commercial_disclosure", "commercialDisclosure",
    "brand_organic", "brandOrganic", "brand_content", "brandContent",
    "conn_id", "connId", "video_duration_sec", "videoDurationSec",
  ];
  if (!keys.some((k) => o[k] !== undefined && o[k] !== null)) return null;
  const brandOrganic = toOptionBool(o.brand_organic ?? o.brandOrganic);
  const brandContent = toOptionBool(o.brand_content ?? o.brandContent);
  const commercialRaw = o.commercial_disclosure ?? o.commercialDisclosure;
  const duration = Number(o.video_duration_sec ?? o.videoDurationSec);
  return {
    privacy_level: String(o.privacy_level ?? o.privacyLevel ?? "").trim(),
    allow_comment: toOptionBool(o.allow_comment ?? o.allowComment),
    allow_duet: toOptionBool(o.allow_duet ?? o.allowDuet),
    allow_stitch: toOptionBool(o.allow_stitch ?? o.allowStitch),
    /* Toggle commercial ON tersimpan eksplisit supaya keadaan
     * "ON tapi belum pilih Your brand/Branded content" bisa
     * ditolak; brand terpilih menyiratkan toggle ON. */
    commercial_disclosure:
      commercialRaw === undefined || commercialRaw === null
        ? brandOrganic || brandContent
        : toOptionBool(commercialRaw),
    brand_organic: brandOrganic,
    brand_content: brandContent,
    ...(String(o.conn_id ?? o.connId ?? "").trim()
      ? { conn_id: String(o.conn_id ?? o.connId).trim() }
      : {}),
    ...(Number.isFinite(duration) && duration > 0
      ? { video_duration_sec: Math.round(duration) }
      : {}),
  };
}

/**
 * Validasi opsi composer (null = baris lama, lolos jalur legacy).
 * Mengembalikan pesan error jelas atau null bila valid. Aturan
 * guideline: privacy wajib dipilih manual; commercial disclosure
 * ON wajib minimal satu dari Your brand / Branded content; Branded
 * content tidak boleh SELF_ONLY (private).
 */
export function validateTikTokOptions(options) {
  if (!options) return null;
  if (options.invalid_json) {
    return "tiktok_options tidak valid (bukan JSON objek); pilih ulang pengaturan TikTok di composer.";
  }
  if (!options.privacy_level) {
    return "Privasi TikTok belum dipilih. Pilih privacy secara manual di panel TikTok sebelum menyimpan/menerbitkan (tidak ada default).";
  }
  if (!TIKTOK_PRIVACY_LEVELS.includes(options.privacy_level)) {
    return `privacy_level TikTok tidak dikenal: ${options.privacy_level}. Pilihan resmi: ${TIKTOK_PRIVACY_LEVELS.join(", ")}.`;
  }
  if (
    options.commercial_disclosure &&
    !options.brand_organic &&
    !options.brand_content
  ) {
    return "Commercial content disclosure aktif tapi belum dipilih: centang Your brand dan/atau Branded content. You need to indicate if your content promotes yourself, a third party, or both.";
  }
  if (options.brand_content && options.privacy_level === "SELF_ONLY") {
    return "Branded content visibility cannot be set to private: branded content tidak boleh SELF_ONLY (Hanya saya), pilih privasi publik/teman.";
  }
  return null;
}

/**
 * Bentuk aman creator_info untuk frontend: hanya field yang
 * dibutuhkan panel composer, token tidak pernah ikut. can_post
 * hanya terisi bila TikTok memang mengirim field penanda kreator
 * tidak bisa posting (nama field bervariasi antar versi API);
 * selain itu null = tidak diketahui, bukan dianggap bisa/tidak.
 */
export function shapeTikTokCreatorInfo(data, conn) {
  const d = data && typeof data === "object" ? data : {};
  let canPost = null;
  for (const key of [
    "can_post",
    "creator_can_post",
    "can_make_more_posts",
    "can_post_more",
  ]) {
    if (typeof d[key] === "boolean") {
      canPost = d[key];
      break;
    }
  }
  const maxDuration = Number(d.max_video_post_duration_sec);
  return {
    creator_nickname: String(d.creator_nickname || ""),
    creator_username: String(d.creator_username || ""),
    creator_avatar_url: String(d.creator_avatar_url || ""),
    privacy_level_options: Array.isArray(d.privacy_level_options)
      ? d.privacy_level_options.filter((o) =>
          TIKTOK_PRIVACY_LEVELS.includes(o)
        )
      : [],
    comment_disabled: d.comment_disabled === true,
    duet_disabled: d.duet_disabled === true,
    stitch_disabled: d.stitch_disabled === true,
    max_video_post_duration_sec:
      Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : null,
    can_post: canPost,
    conn_id: (conn && conn.conn_id) || null,
    brand_name: (conn && conn.brand_name) || null,
    username: (conn && conn.username) || null,
  };
}

export async function queryTikTokCreatorInfo(accessToken) {
  const res = await fetchWithTimeout(
    TIKTOK_API_BASE + ENDPOINT_CREATOR_INFO,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({}),
    },
    API_TIMEOUT_MS
  );
  return parseTikTokResponse(res, null);
}

/** Rencana chunk sesuai aturan TikTok (sama seperti modul lama). */
export function computeChunkPlan(videoSize, preferredChunkSize = DEFAULT_CHUNK_SIZE) {
  if (!videoSize || !Number.isFinite(videoSize) || videoSize <= 0) {
    throw new TikTokPublishError(
      "ukuran_video_tidak_valid",
      "Ukuran video tidak diketahui atau tidak valid, chunk upload tidak bisa dimulai.",
      { retryable: false }
    );
  }
  if (videoSize > MAX_VIDEO_SIZE) {
    throw new TikTokPublishError(
      "video_terlalu_besar",
      "Video melebihi batas TikTok 4 GB, tidak bisa diposting lewat API.",
      { retryable: false }
    );
  }
  const chunkSize = Math.min(
    Math.max(Math.min(preferredChunkSize, MAX_CHUNK_SIZE), MIN_CHUNK_SIZE),
    videoSize
  );
  const totalChunkCount = Math.max(1, Math.floor(videoSize / chunkSize));
  return { chunkSize, totalChunkCount };
}

async function uploadTikTokChunk(uploadUrl, chunk, start, total, mimeType) {
  const end = start + chunk.length - 1;
  let res;
  try {
    res = await fetchWithTimeout(
      uploadUrl,
      {
        method: "PUT",
        headers: {
          "Content-Type": mimeType,
          "Content-Length": String(chunk.length),
          "Content-Range": "bytes " + start + "-" + end + "/" + total,
        },
        body: chunk,
        // upload_url sudah membawa upload_token; tanpa Authorization.
      },
      CHUNK_TIMEOUT_MS
    );
  } catch (e) {
    throw new TikTokPublishError(
      "gagal_upload_chunk_tiktok",
      "Gagal mengunggah chunk video ke TikTok: " + truncate(e.message || e, 200),
      { retryable: true }
    );
  }
  if (res.status !== 201 && res.status !== 206) {
    let detail = "HTTP " + res.status;
    try {
      const j = await res.json();
      if (j && j.error && j.error.message) detail = truncate(j.error.message, 300);
    } catch { /* pakai status HTTP */ }
    throw new TikTokPublishError(
      "gagal_upload_chunk_tiktok",
      "TikTok menolak chunk video (" + detail + ").",
      { retryable: res.status >= 500 || res.status === 429 }
    );
  }
  return { done: res.status === 201 };
}

/**
 * Streaming FILE_UPLOAD dari sumber byte. Chunk terakhir menelan
 * seluruh sisa byte (aturan TikTok, maks 128 MB); karena itu sumber
 * dibaca dengan ukuran chunk rencana, dan sisa di akhir digabung:
 * implementasi membaca chunk per chunk rencana, menahan satu chunk
 * untuk memastikan chunk terakhir berisi sisa penuh.
 */
async function streamSourceToTikTok(source, uploadUrl, chunkPlan, total, mimeType) {
  let offset = 0;
  let chunkIndex = 0;
  let held = null;
  const send = async (chunk) => {
    if (chunk.length > MAX_LAST_CHUNK_SIZE) {
      throw new TikTokPublishError("gagal_upload_chunk_tiktok", "Chunk video melebihi batas TikTok 128 MB.", { retryable: false });
    }
    const result = await uploadTikTokChunk(uploadUrl, chunk, offset, total, mimeType);
    offset += chunk.length;
    chunkIndex += 1;
    return result.done;
  };
  for await (const { chunk } of source.chunks(chunkPlan.chunkSize)) {
    if (held) {
      // Ada chunk berikutnya, jadi held bukan chunk terakhir.
      if (chunkIndex >= chunkPlan.totalChunkCount - 1) {
        // Gabungkan held + sisa stream ke chunk terakhir.
        const parts = [held, chunk];
        let len = held.length + chunk.length;
        // Sisa stream dibaca lewat iterator yang sama tidak bisa di
        // sini; kasus ini hanya terjadi bila sumber memberi chunk
        // lebih kecil dari rencana (stream tanpa Range). Gabungan
        // dua chunk tetap di bawah 128 MB untuk rencana 10 MB.
        const merged = new Uint8Array(len);
        let at = 0;
        for (const p of parts) {
          merged.set(p, at);
          at += p.length;
        }
        held = merged;
        continue;
      }
      const done = await send(held);
      if (done) return;
    }
    held = chunk;
  }
  if (!held) {
    throw new TikTokPublishError("gagal_upload_chunk_tiktok", "Stream sumber habis sebelum seluruh video terkirim ke TikTok.", { retryable: true });
  }
  const done = await send(held);
  if (!done && offset >= total) {
    throw new TikTokPublishError("gagal_upload_chunk_tiktok", "Seluruh byte terkirim tapi TikTok tidak mengonfirmasi upload selesai.", { retryable: true });
  }
}

export async function fetchTikTokPublishStatus(accessToken, publishId) {
  const res = await fetchWithTimeout(
    TIKTOK_API_BASE + ENDPOINT_STATUS_FETCH,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify({ publish_id: publishId }),
    },
    API_TIMEOUT_MS
  );
  return parseTikTokResponse(res, publishId);
}

async function pollTikTokStatus(accessToken, publishId) {
  const deadline = Date.now() + POLL_BUDGET_MS;
  let lastStatus = null;
  let lastData = null;
  for (;;) {
    let data;
    try {
      data = await fetchTikTokPublishStatus(accessToken, publishId);
    } catch {
      if (Date.now() + POLL_INTERVAL_MS > deadline) {
        return { status: "Processing", publishId, lastStatus, lastData };
      }
      await sleep(POLL_INTERVAL_MS);
      continue;
    }
    lastData = data;
    lastStatus = data.status || null;
    if (lastStatus === "PUBLISH_COMPLETE" || lastStatus === "FAILED") {
      return { status: lastStatus, publishId, lastStatus, lastData };
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) {
      return { status: "Processing", publishId, lastStatus, lastData };
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

function statusResult(poll) {
  const publicPostIds = Array.isArray(poll.lastData && poll.lastData.publicaly_available_post_id)
    ? poll.lastData.publicaly_available_post_id
    : [];
  const platformPostId = publicPostIds.length > 0 ? String(publicPostIds[0]) : null;
  if (poll.status === "PUBLISH_COMPLETE") {
    return { publishId: poll.publishId, platformPostId, status: "Published", tiktokStatus: poll.lastStatus, failReason: null, publishError: null };
  }
  if (poll.status === "FAILED") {
    const failReason = (poll.lastData && poll.lastData.fail_reason) || null;
    return {
      publishId: poll.publishId,
      platformPostId: null,
      status: "Failed",
      tiktokStatus: poll.lastStatus,
      failReason,
      publishError: failReason
        ? "TikTok gagal mempublikasikan video: " + failReason + "."
        : "TikTok gagal mempublikasikan video tanpa alasan rinci.",
    };
  }
  return { publishId: poll.publishId, platformPostId: null, status: "Processing", tiktokStatus: poll.lastStatus, failReason: null, publishError: null };
}

/**
 * Publish satu video TikTok (Direct Post).
 * input: { accessToken, openId, title, privacyLevel?,
 *   privacyExplicit? (pilihan manual user: tidak boleh diganti
 *   fallback), videoSource?, videoBytes?, sourceUrl?,
 *   publicVideoUrl?, videoSize?, videoMimeType?,
 *   disableComment/Duet/Stitch?, brandOrganicToggle?,
 *   brandContentToggle?, videoDurationSec?,
 *   videoCoverTimestampMs?, resumePublishId? }
 * Prioritas sumber: byte (FILE_UPLOAD) dulu; PULL_FROM_URL hanya
 * bila tidak ada sumber byte. resumePublishId hanya mengecek status
 * publish sebelumnya, tidak membuat postingan baru.
 */
export async function publishTikTokVideo(input) {
  if (!input || typeof input !== "object") {
    throw new TikTokPublishError("input_tidak_valid", "Input publish TikTok kosong.", { retryable: false });
  }
  if (!input.accessToken) {
    throw new TikTokPublishError("token_tiktok_tidak_ada", "Access token TikTok tidak tersedia, hubungkan ulang akun TikTok.", { retryable: false });
  }
  if (!input.openId) {
    throw new TikTokPublishError("open_id_tidak_ada", "open_id TikTok tidak tersedia, hubungkan ulang akun TikTok.", { retryable: false });
  }
  if (input.resumePublishId) {
    const poll = await pollTikTokStatus(input.accessToken, input.resumePublishId);
    return statusResult(poll);
  }
  const title = String(input.title || "").trim();
  if (!title) {
    throw new TikTokPublishError("judul_kosong", "Judul video TikTok tidak boleh kosong.", { retryable: false });
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new TikTokPublishError("judul_terlalu_panjang", `Judul video melebihi batas TikTok 2200 karakter (${title.length} karakter).`, { retryable: false });
  }

  let source = input.videoSource || null;
  if (!source && input.videoBytes && input.videoBytes.length > 0) {
    const bytes = input.videoBytes instanceof Uint8Array ? input.videoBytes : new Uint8Array(input.videoBytes);
    source = bytesSource(bytes, input.videoMimeType || "video/mp4");
  }
  if (!source && input.sourceUrl) {
    if (!isPublicUrl(input.sourceUrl) || isDriveUrl(input.sourceUrl)) {
      throw new TikTokPublishError(
        "sumber_video_drive_tidak_tersedia",
        "Video Drive privat tidak bisa dibaca Worker (tanpa kredensial Drive), dan PULL_FROM_URL butuh domain terverifikasi. Pakai URL video publik untuk FILE_UPLOAD.",
        { retryable: false }
      );
    }
    try {
      source = await openByteSource(input.sourceUrl);
    } catch (e) {
      throw new TikTokPublishError("gagal_mengambil_video", "Video sumber tidak bisa diunduh: " + truncate(e.message, 200), { retryable: true });
    }
  }
  const useFileUpload = !!source;
  if (!useFileUpload && !input.publicVideoUrl) {
    throw new TikTokPublishError("sumber_video_tidak_ada", "Tidak ada sumber video: butuh byte video atau URL publik video.", { retryable: false });
  }
  const mimeType = input.videoMimeType || (source && source.mimeType) || "video/mp4";

  let creatorInfo;
  try {
    creatorInfo = await queryTikTokCreatorInfo(input.accessToken);
  } catch (e) {
    if (e instanceof TikTokPublishError) throw e;
    throw new TikTokPublishError("gagal_cek_creator_info", "Gagal memeriksa info kreator TikTok: " + truncate(e.message || e, 200), { retryable: true });
  }
  /* Guideline 1b/1c: kreator yang sedang tidak bisa posting
   * (bila creator_info menandainya) dan video melebihi
   * max_video_post_duration_sec (bila durasi diketahui) berhenti
   * di sini dengan error jelas, bukan ditolak TikTok di tengah. */
  const shapedCreator = shapeTikTokCreatorInfo(creatorInfo, null);
  if (shapedCreator.can_post === false) {
    throw new TikTokPublishError(
      "kreator_tidak_bisa_posting",
      "Kreator TikTok ini sedang tidak bisa membuat postingan baru saat ini. Coba lagi nanti.",
      { retryable: true }
    );
  }
  const durationSec = Number(input.videoDurationSec);
  if (
    shapedCreator.max_video_post_duration_sec &&
    Number.isFinite(durationSec) &&
    durationSec > shapedCreator.max_video_post_duration_sec
  ) {
    throw new TikTokPublishError(
      "durasi_video_melebihi_batas_tiktok",
      `Durasi video ${Math.round(durationSec)} detik melebihi batas maksimum kreator TikTok ini (${shapedCreator.max_video_post_duration_sec} detik, max_video_post_duration_sec).`,
      { retryable: false }
    );
  }
  if (input.brandContentToggle && input.privacyLevel === "SELF_ONLY") {
    throw new TikTokPublishError(
      "branded_content_tidak_boleh_private",
      "Branded content visibility cannot be set to private: branded content tidak boleh SELF_ONLY (Hanya saya), pilih privasi publik/teman.",
      { retryable: false }
    );
  }
  const privacyOptions = Array.isArray(creatorInfo.privacy_level_options)
    ? creatorInfo.privacy_level_options
    : [];
  let privacyLevel = input.privacyLevel || null;
  if (privacyLevel) {
    if (privacyOptions.length > 0 && !privacyOptions.includes(privacyLevel)) {
      if (input.privacyExplicit) {
        /* Pilihan manual user tidak lagi ditawarkan kreator ini
         * (mis. akun berubah privat): jangan diam-diam diganti
         * privasi lain, minta user memilih ulang di composer. */
        throw new TikTokPublishError(
          "privacy_level_tidak_diizinkan",
          `privacy_level ${privacyLevel} yang dipilih tidak lagi tersedia untuk kreator ini. Pilihan yang tersedia: ${privacyOptions.join(", ")}. Pilih ulang privasi di panel TikTok.`,
          { retryable: false }
        );
      }
      // Jalur legacy: akun privat tidak menawarkan
      // PUBLIC_TO_EVERYONE: pakai opsi terpublik yang tersedia,
      // jangan gagalkan antrean lama.
      const fallback = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]
        .find((o) => privacyOptions.includes(o));
      if (!fallback) {
        throw new TikTokPublishError(
          "privacy_level_tidak_diizinkan",
          `privacy_level ${privacyLevel} tidak diizinkan untuk kreator ini. Pilihan yang tersedia: ${privacyOptions.join(", ")}.`,
          { retryable: false }
        );
      }
      privacyLevel = fallback;
    }
  } else if (input.privacyExplicit) {
    throw new TikTokPublishError(
      "privacy_level_belum_dipilih",
      "Privasi TikTok belum dipilih. Pilih privacy secara manual di panel TikTok sebelum menerbitkan (tidak ada default).",
      { retryable: false }
    );
  } else if (privacyOptions.includes("PUBLIC_TO_EVERYONE")) {
    privacyLevel = "PUBLIC_TO_EVERYONE";
  } else if (privacyOptions.includes("SELF_ONLY")) {
    privacyLevel = "SELF_ONLY";
  } else if (privacyOptions.length > 0) {
    privacyLevel = privacyOptions[0];
  } else {
    privacyLevel = "SELF_ONLY";
  }

  let videoSize = Number(input.videoSize || 0) || 0;
  let chunkPlan = null;
  let sourceInfo;
  if (useFileUpload) {
    if (!videoSize) videoSize = source.size || 0;
    if (!videoSize) {
      // Ukuran tidak diketahui (tanpa Range/Content-Length): buffer
      // dengan batas wajar; lebih besar dari itu error jelas, bukan
      // diam-diam PULL_FROM_URL ke domain belum terverifikasi.
      try {
        const bytes = await source.readAllCapped(MAX_BUFFER_BYTES);
        videoSize = bytes.length;
        source = bytesSource(bytes, mimeType);
      } catch (e) {
        throw new TikTokPublishError(
          "sumber_terlalu_besar_untuk_worker",
          "Ukuran video sumber tidak diketahui dan file melebihi batas buffer Worker. Pakai URL sumber yang mendukung Range/Content-Length.",
          { retryable: false }
        );
      }
    }
    chunkPlan = computeChunkPlan(videoSize);
    sourceInfo = {
      source: "FILE_UPLOAD",
      video_size: videoSize,
      chunk_size: chunkPlan.chunkSize,
      total_chunk_count: chunkPlan.totalChunkCount,
    };
  } else {
    sourceInfo = { source: "PULL_FROM_URL", video_url: input.publicVideoUrl };
  }

  const postInfo = {
    title,
    privacy_level: privacyLevel,
    /* disable_* = kebalikan Allow yang dipilih user, digabung
     * penonaktifan dari pengaturan kreator sendiri: interaksi
     * yang dimatikan kreator tidak pernah dibuka paksa. */
    disable_comment:
      shapedCreator.comment_disabled || Boolean(input.disableComment),
    disable_duet: shapedCreator.duet_disabled || Boolean(input.disableDuet),
    disable_stitch:
      shapedCreator.stitch_disabled || Boolean(input.disableStitch),
    /* Commercial content disclosure apa adanya dari pilihan user
     * (Your brand = brand_organic, Branded content =
     * brand_content); baris lama tanpa opsi = keduanya false. */
    brand_organic_toggle: Boolean(input.brandOrganicToggle),
    brand_content_toggle: Boolean(input.brandContentToggle),
    video_cover_timestamp_ms: Number(input.videoCoverTimestampMs || 1000),
  };
  let initData;
  try {
    const res = await fetchWithTimeout(
      TIKTOK_API_BASE + ENDPOINT_VIDEO_INIT,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + input.accessToken,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({ post_info: postInfo, source_info: sourceInfo }),
      },
      API_TIMEOUT_MS
    );
    initData = await parseTikTokResponse(res, null);
  } catch (e) {
    if (e instanceof TikTokPublishError) throw e;
    throw new TikTokPublishError("gagal_init_publish_tiktok", "Gagal memulai publish TikTok: " + truncate(e.message || e, 200), { retryable: true });
  }
  const publishId = initData.publish_id;
  if (!publishId) {
    throw new TikTokPublishError("tiktok_tidak_mengembalikan_publish_id", "TikTok menerima init tapi tidak mengembalikan publish_id.", { retryable: true });
  }

  if (useFileUpload) {
    const uploadUrl = initData.upload_url;
    if (!uploadUrl) {
      throw new TikTokPublishError("tiktok_tidak_mengembalikan_upload_url", "TikTok menerima init FILE_UPLOAD tapi tidak mengembalikan upload_url.", { publishId, retryable: true });
    }
    try {
      await streamSourceToTikTok(source, uploadUrl, chunkPlan, videoSize, mimeType);
    } catch (e) {
      if (e instanceof TikTokPublishError) {
        e.publishId = e.publishId || publishId;
        throw e;
      }
      throw new TikTokPublishError("gagal_upload_chunk_tiktok", "Gagal mengunggah video ke TikTok: " + truncate(e.message || e, 200), { publishId, retryable: true });
    }
  }

  const poll = await pollTikTokStatus(input.accessToken, publishId);
  return { ...statusResult(poll), privacyLevel };
}

/** Wrapper baris contents -> hasil seragam dispatcher. */
export async function publishTikTok(ctx, post, { conn, accessToken }) {
  if (post.platform_post_id) {
    return { ok: false, reason: "already_published", detail: "Konten ini sudah punya platform_post_id.", retryable: false, skipped: true, platformPostId: post.platform_post_id };
  }
  const openId = String((conn && conn.platform_user_id) || "");
  if (!openId) {
    return { ok: false, reason: "open_id_tidak_ada", detail: "open_id TikTok tidak tersedia, hubungkan ulang akun TikTok.", retryable: false };
  }
  const videoUrl = String(post.video_url || "").trim();
  if (!videoUrl) {
    return { ok: false, reason: "video_kosong", detail: "video_url TikTok kosong.", retryable: false };
  }
  const resumeMatch = String(post.publish_error || "").match(/tiktok_publish_id=([A-Za-z0-9_.-]+)/);
  /* Opsi composer (guideline): ada = pilihan manual user wajib
   * dihormati dan divalidasi; tidak ada (baris lama) = jalur
   * legacy di bawah. Resume publish lama tidak diblokir validasi
   * opsi karena postingannya sudah dimulai di TikTok. */
  const tiktokOptions = normalizeTikTokOptions(post.tiktok_options);
  if (tiktokOptions && !resumeMatch) {
    const optionsError = validateTikTokOptions(tiktokOptions);
    if (optionsError) {
      return {
        ok: false,
        reason: "tiktok_options_tidak_valid",
        detail: optionsError,
        retryable: false,
      };
    }
  }
  const knownDurationSec =
    (tiktokOptions && tiktokOptions.video_duration_sec) ||
    Number(post.video_duration_sec ?? post.duration_sec) ||
    undefined;
  // Sumber byte: URL publik langsung, atau Drive privat lewat
  // jembatan GAS (kecuali resume: status publish lama cukup dicek).
  let sourceInput = { sourceUrl: videoUrl };
  if (!resumeMatch && isDriveUrl(videoUrl)) {
    const fileId = parseDriveFileId(videoUrl);
    if (!fileId) {
      return { ok: false, reason: "video_url_tidak_valid", detail: "video_url TikTok tautan Drive tanpa id file yang bisa dibaca.", retryable: false };
    }
    try {
      const src = await fetchDriveSource(ctx.env, fileId, {
        fetchImpl: ctx.fetchImpl,
      });
      const videoSource = src.downloadUrl
        ? await openByteSource(src.downloadUrl, {
            headers: src.accessToken
              ? { Authorization: `Bearer ${src.accessToken}` }
              : {},
          })
        : bytesSource(decodeBase64(src.base64), src.mimeType);
      sourceInput = {
        videoSource,
        videoSize: src.fileSize || videoSource.size || undefined,
        videoMimeType: src.mimeType,
      };
    } catch (e) {
      return {
        ok: false,
        reason: "gagal_mengambil_video_dari_drive",
        detail: truncate(e.message, 400),
        retryable: true,
      };
    }
  } else if (!resumeMatch && !isPublicUrl(videoUrl)) {
    return { ok: false, reason: "video_url_tidak_valid", detail: "video_url TikTok bukan URL publik yang valid.", retryable: false };
  }
  // Judul TikTok = caption (+ hashtag bila belum ada), dipotong ke
  // batas platform 2200. Versi lama hanya memakai judul/baris pertama.
  let title = String(post.caption || "").trim() || String(post.content_title || "").trim();
  const hashtag = String(post.hashtag || post.hashtags || "").trim();
  if (hashtag && !title.includes(hashtag)) title = (title ? title + "\n" + hashtag : hashtag);
  title = title.slice(0, MAX_TITLE_LENGTH);

  try {
    const out = await publishTikTokVideo({
      accessToken,
      openId,
      title,
      /* Baris composer: privacy persis pilihan manual user
       * (privacyExplicit, tanpa fallback diam-diam), Allow ->
       * disable_*, commercial -> brand_*_toggle. Baris lama tanpa
       * tiktok_options: perilaku lama (env TIKTOK_PRIVACY_LEVEL
       * atau publik, akun privat jatuh ke opsi terpublik kreator)
       * supaya antrean lama tidak rusak. */
      ...(tiktokOptions
        ? {
            privacyLevel: tiktokOptions.privacy_level,
            privacyExplicit: true,
            disableComment: !tiktokOptions.allow_comment,
            disableDuet: !tiktokOptions.allow_duet,
            disableStitch: !tiktokOptions.allow_stitch,
            brandOrganicToggle:
              tiktokOptions.commercial_disclosure &&
              tiktokOptions.brand_organic,
            brandContentToggle:
              tiktokOptions.commercial_disclosure &&
              tiktokOptions.brand_content,
          }
        : {
            privacyLevel:
              (ctx.env && ctx.env.TIKTOK_PRIVACY_LEVEL) ||
              "PUBLIC_TO_EVERYONE",
          }),
      videoDurationSec: knownDurationSec,
      ...sourceInput,
      resumePublishId: resumeMatch ? resumeMatch[1] : undefined,
    });
    if (out.status === "Published") {
      // platformPostId bisa kosong untuk video privat (SELF_ONLY):
      // tetap Published karena TikTok mengonfirmasi PUBLISH_COMPLETE,
      // publish_id disimpan sebagai id bila tidak ada id publik.
      return {
        ok: true,
        platformPostId: out.platformPostId || out.publishId,
        publishId: out.publishId,
        privacyLevel: out.privacyLevel,
        conn_id: conn && conn.conn_id,
      };
    }
    if (out.status === "Processing") {
      return {
        ok: false,
        processing: true,
        reason: "tiktok_processing",
        detail: `Video masih diproses TikTok. tiktok_publish_id=${out.publishId}`,
        publishId: out.publishId,
        retryable: true,
      };
    }
    return {
      ok: false,
      reason: "gagal_publish_tiktok",
      detail: truncate(out.publishError || out.failReason || "TikTok gagal mempublikasikan video.", 400),
      publishId: out.publishId,
      retryable: true,
    };
  } catch (e) {
    return {
      ok: false,
      reason: e.code || "gagal_publish_tiktok",
      detail: truncate(e.message, 400),
      publishId: e.publishId || null,
      retryable: e.retryable !== false,
    };
  }
}
