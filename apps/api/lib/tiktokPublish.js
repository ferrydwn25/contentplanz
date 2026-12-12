/**
 * ContentPlan — lib/tiktokPublish.js
 *
 * Publish video ke TikTok via Content Posting API (Direct Post).
 * Modul ESM mandiri, mengikuti konvensi lib/refreshToken.js:
 * hanya butuh fetch global, tanpa dependensi pada state frontend.
 *
 * Sumber dokumentasi (dibaca 7 Des 2026):
 * - Get Started Direct Post:
 *   https://developers.tiktok.com/doc/content-posting-api-get-started
 * - Media Transfer Guide (aturan chunk):
 *   https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide
 * - Get Post Status (nilai status + fail_reason):
 *   https://developers.tiktok.com/docs/en/content-posting-api-reference-get-video-status
 *
 * Alur: creator_info/query -> video/init -> upload chunk (FILE_UPLOAD)
 * atau tunggu pull (PULL_FROM_URL) -> status/fetch (polling terbatas).
 *
 * PENTING — batas audit TikTok (bukan asumsi, dari dokumentasi resmi):
 * konten yang diposting oleh client yang BELUM diaudit TikTok dibatasi
 * ke mode privat (SELF_ONLY), apa pun privacy_level yang diminta.
 * Audit Content Posting API diperlukan supaya video bisa tampil publik.
 * Modul ini TIDAK menutupi hal itu: bila init/status mengembalikan kode
 * error TikTok (mis. scope belum disetujui / audit belum lolos), kode dan
 * pesan asli TikTok diteruskan apa adanya di error yang dilempar.
 *
 * Aturan hasil (sama seperti publishYouTube di api/cron-publish.js):
 * status Published HANYA bila TikTok mengembalikan PUBLISH_COMPLETE.
 * Bila polling habis sebelum selesai -> status Processing + publishId,
 * supaya router bisa mengecek ulang nanti; JANGAN pernah menandai
 * Published dari init yang diterima atau upload yang selesai saja.
 *
 * Keamanan: token (accessToken, driveAccessToken, upload_token di
 * upload_url) TIDAK PERNAH ditulis ke log. openId TIDAK dikarang —
 * harus dikirim pemanggil dari koneksi OAuth yang tersimpan di GAS.
 * Modul ini TIDAK menandai Published di Sheet/GAS; itu urusan router.
 */

const TIKTOK_API_BASE = "https://open.tiktokapis.com";

/* Endpoint persis dari dokumentasi resmi TikTok. */
const ENDPOINT_CREATOR_INFO = "/v2/post/publish/creator_info/query/";
const ENDPOINT_VIDEO_INIT = "/v2/post/publish/video/init/";
const ENDPOINT_STATUS_FETCH = "/v2/post/publish/status/fetch/";

/* Batas dari Media Transfer Guide TikTok. */
const MIN_CHUNK_SIZE = 5 * 1024 * 1024; /* 5 MB, kecuali chunk terakhir */
const MAX_CHUNK_SIZE = 64 * 1024 * 1024; /* 64 MB per chunk */
const MAX_LAST_CHUNK_SIZE = 128 * 1024 * 1024; /* chunk terakhir maks 128 MB */
const DEFAULT_CHUNK_SIZE = 10 * 1024 * 1024; /* 10 MB, aman di tengah rentang */
const MAX_TITLE_LENGTH = 2200; /* judul TikTok maks 2200 karakter */
const MAX_VIDEO_SIZE = 4 * 1024 * 1024 * 1024; /* video maks 4 GB */

/* Batas waktu default: polling status maks ~45 detik supaya masih muat
 * di batas durasi fungsi Vercel (60 detik, lihat vercel.json). */
const DEFAULT_POLL_BUDGET_MS = 45000;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_API_TIMEOUT_MS = 10000;
const DEFAULT_CHUNK_TIMEOUT_MS = 60000;
const DEFAULT_OVERALL_BUDGET_MS = 55000;

/* Status TikTok -> status ContentPlan. */
const TIKTOK_STATUS_PUBLISH_COMPLETE = "PUBLISH_COMPLETE";
const TIKTOK_STATUS_FAILED = "FAILED";

/**
 * Error publish TikTok. Pesan user-facing berbahasa Indonesia, tanpa
 * em-dash dan tanpa tanda kutip ganda (aturan email/konten Ferry).
 * tiktokCode + tiktokMessage menyimpan kode/pesan ASLI dari TikTok
 * supaya penyebab gagal (termasuk masalah audit/scope) jelas.
 */
export class TikTokPublishError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "TikTokPublishError";
    this.code = code; /* kode internal ContentPlan, mis. tiktok_api_error */
    this.tiktokCode = options.tiktokCode || null;
    this.tiktokMessage = options.tiktokMessage || null;
    this.publishId = options.publishId || null;
    this.retryable = options.retryable !== false;
    this.failReason = options.failReason || null;
  }
}

function truncate(text, maxLen) {
  const s = String(text == null ? "" : text);
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Baca respons JSON TikTok dan lempar TikTokPublishError bila
 * error.code bukan ok. TikTok kadang mengembalikan HTTP 200 dengan
 * error.code non-ok (mis. scope_not_authorized, spam_risk), jadi
 * yang dicek adalah error.code, bukan hanya status HTTP.
 */
async function parseTikTokResponse(res, publishId) {
  let body = {};
  try {
    body = await res.json();
  } catch (e) {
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
        /* 401 / token tidak valid dan scope tidak diizinkan bukan
         * masalah sementara: retry tidak akan membantu. */
        retryable: !/access_token_invalid|access_token_expired|scope_not_authorized|invalid/i.test(code)
      }
    );
  }
  return body.data || {};
}

/**
 * Query Creator Info — wajib dipanggil sebelum tiap posting menurut
 * dokumentasi TikTok. Mengembalikan privacy_level_options yang boleh
 * dipakai kreator ini, plus batas durasi video dan status duet/stitch.
 */
export async function queryTikTokCreatorInfo(accessToken, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
  const res = await fetchWithTimeout(
    TIKTOK_API_BASE + ENDPOINT_CREATOR_INFO,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({})
    },
    timeoutMs
  );
  return parseTikTokResponse(res, null);
}

/**
 * Hitung chunk_size dan total_chunk_count sesuai aturan TikTok:
 * total_chunk_count = video_size dibagi chunk_size, dibulatkan ke bawah;
 * sisa byte digabung ke chunk terakhir (boleh melebihi chunk_size,
 * maks 128 MB). Video di bawah 5 MB diunggah utuh dalam 1 chunk.
 */
export function computeChunkPlan(videoSize, preferredChunkSize = DEFAULT_CHUNK_SIZE) {
  if (!videoSize || !isFinite(videoSize) || videoSize <= 0) {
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

/**
 * Cari ukuran file Drive bila pemanggil tidak mengirim videoSize:
 * minta 1 byte pertama lewat header Range, lalu baca total dari
 * header Content-Range (format: bytes 0-0/<total>).
 */
async function fetchDriveFileSize(downloadUrl, driveAccessToken, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
  const res = await fetchWithTimeout(
    downloadUrl,
    {
      headers: {
        Authorization: "Bearer " + driveAccessToken,
        Range: "bytes=0-0"
      },
      redirect: "follow"
    },
    timeoutMs
  );
  if (!res.ok && res.status !== 206) {
    throw new TikTokPublishError(
      "gagal_mengambil_video_dari_drive",
      "Drive mengembalikan HTTP " + res.status + " saat memeriksa ukuran video.",
      { retryable: true }
    );
  }
  const contentRange = res.headers.get("content-range") || "";
  const match = /\/(\d+)\s*$/.exec(contentRange);
  const size = match ? Number(match[1]) : 0;
  try {
    if (res.body) await res.body.cancel();
  } catch (e) { /* abaikan */ }
  if (!size || !isFinite(size) || size <= 0) {
    throw new TikTokPublishError(
      "gagal_mengambil_video_dari_drive",
      "Ukuran video dari Drive tidak bisa dibaca, chunk upload tidak bisa dimulai.",
      { retryable: true }
    );
  }
  return size;
}

/**
 * Ambil jumlah byte berikutnya dari buffer pending (pola yang sama
 * dengan takeBytes di api/cron-publish.js).
 */
function takeBytes(pending, take) {
  const out = new Uint8Array(take);
  let filled = 0;
  while (filled < take && pending.length > 0) {
    const first = pending[0];
    const need = take - filled;
    if (first.length <= need) {
      out.set(first, filled);
      filled += first.length;
      pending.shift();
    } else {
      out.set(first.subarray(0, need), filled);
      pending[0] = first.subarray(need);
      filled += need;
    }
  }
  return out.subarray(0, filled);
}

/**
 * PUT satu chunk ke upload_url TikTok.
 * TikTok mengembalikan 201 bila seluruh file sudah diterima, 206 bila
 * masih ada chunk berikutnya. Header Content-Range wajib:
 * bytes <awal>-<akhir>/<total>.
 */
async function uploadTikTokChunk(uploadUrl, chunk, start, total, mimeType, timeoutMs) {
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
          "Content-Range": "bytes " + start + "-" + end + "/" + total
        },
        body: chunk
        /* upload_url TikTok sudah membawa upload_token di query string;
         * JANGAN tambahkan header Authorization di sini. */
      },
      timeoutMs
    );
  } catch (e) {
    throw new TikTokPublishError(
      "gagal_upload_chunk_tiktok",
      e.name === "AbortError"
        ? "Timeout saat mengunggah chunk video ke TikTok."
        : "Gagal mengunggah chunk video ke TikTok: " + truncate(e.message || e, 200),
      { retryable: true }
    );
  }
  if (res.status !== 201 && res.status !== 206) {
    let detail = "HTTP " + res.status;
    try {
      const j = await res.json();
      if (j && j.error && j.error.message) detail = truncate(j.error.message, 300);
    } catch (e) { /* abaikan, pakai HTTP status */ }
    throw new TikTokPublishError(
      "gagal_upload_chunk_tiktok",
      "TikTok menolak chunk video (" + detail + ").",
      { retryable: res.status >= 500 || res.status === 429 }
    );
  }
  return { done: res.status === 201 };
}

/**
 * Streaming upload FILE_UPLOAD dari Drive: GET downloadUrl (Bearer
 * token Drive dari GAS, pola yang sama dengan streamUploadToYouTube
 * di api/cron-publish.js) lalu PUT per chunk ke TikTok. File TIDAK
 * PERNAH dibuffer utuh: paling banyak satu chunk yang ditahan memori.
 */
async function streamDriveToTikTok(source, uploadUrl, chunkPlan, deadlineMs, mimeType) {
  const total = source.videoSize;
  let downloadRes;
  try {
    downloadRes = await fetchWithTimeout(
      source.driveDownloadUrl,
      {
        headers: { Authorization: "Bearer " + source.driveAccessToken },
        redirect: "follow"
      },
      DEFAULT_CHUNK_TIMEOUT_MS
    );
  } catch (e) {
    throw new TikTokPublishError(
      "gagal_mengambil_video_dari_drive",
      e.name === "AbortError"
        ? "Timeout saat mengunduh video dari Drive."
        : "Gagal mengunduh video dari Drive: " + truncate(e.message || e, 200),
      { retryable: true }
    );
  }
  if (!downloadRes.ok || !downloadRes.body) {
    throw new TikTokPublishError(
      "gagal_mengambil_video_dari_drive",
      "Drive mengembalikan HTTP " + downloadRes.status + " saat mengunduh video.",
      { retryable: true }
    );
  }

  const reader = downloadRes.body.getReader();
  const pending = [];
  let pendingLen = 0;
  let streamDone = false;
  let offset = 0;
  let chunkIndex = 0;
  try {
    for (;;) {
      if (Date.now() > deadlineMs) {
        throw new TikTokPublishError(
          "batas_waktu_publish",
          "Budget waktu publish habis di tengah upload; posting bisa diulang dari nol pada percobaan berikutnya.",
          { retryable: true }
        );
      }
      while (pendingLen < chunkPlan.chunkSize && !streamDone) {
        const r = await reader.read();
        if (r.done) {
          streamDone = true;
          break;
        }
        if (r.value && r.value.length > 0) {
          pending.push(new Uint8Array(r.value));
          pendingLen += r.value.length;
        }
      }
      if (pendingLen === 0) {
        throw new TikTokPublishError(
          "gagal_upload_chunk_tiktok",
          "Stream Drive habis sebelum seluruh video terkirim ke TikTok.",
          { retryable: true }
        );
      }
      /* Chunk terakhir menelan seluruh sisa byte (sesuai aturan TikTok:
       * chunk terakhir boleh melebihi chunk_size, maks 128 MB). */
      const isLastPlannedChunk = chunkIndex === chunkPlan.totalChunkCount - 1;
      const take = isLastPlannedChunk ? pendingLen : Math.min(chunkPlan.chunkSize, pendingLen);
      if (!isLastPlannedChunk && take > MAX_LAST_CHUNK_SIZE) {
        throw new TikTokPublishError(
          "gagal_upload_chunk_tiktok",
          "Chunk video melebihi batas TikTok 128 MB.",
          { retryable: false }
        );
      }
      const chunk = takeBytes(pending, take);
      pendingLen -= chunk.length;
      const result = await uploadTikTokChunk(
        uploadUrl, chunk, offset, total, mimeType, DEFAULT_CHUNK_TIMEOUT_MS
      );
      offset += chunk.length;
      chunkIndex += 1;
      if (result.done) return;
      if (offset >= total) {
        throw new TikTokPublishError(
          "gagal_upload_chunk_tiktok",
          "Seluruh byte terkirim tapi TikTok tidak mengonfirmasi upload selesai.",
          { retryable: true }
        );
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (e) { /* stream sudah selesai / batal */ }
  }
}

/**
 * Upload FILE_UPLOAD dari byte yang sudah ada di memori (Buffer /
 * Uint8Array). Dipakai bila router sudah memegang byte video.
 */
async function uploadBytesToTikTok(videoBytes, uploadUrl, chunkPlan, deadlineMs, mimeType) {
  const total = videoBytes.length;
  let offset = 0;
  let chunkIndex = 0;
  while (offset < total) {
    if (Date.now() > deadlineMs) {
      throw new TikTokPublishError(
        "batas_waktu_publish",
        "Budget waktu publish habis di tengah upload; posting bisa diulang dari nol pada percobaan berikutnya.",
        { retryable: true }
      );
    }
    const isLastPlannedChunk = chunkIndex === chunkPlan.totalChunkCount - 1;
    const take = isLastPlannedChunk
      ? total - offset
      : Math.min(chunkPlan.chunkSize, total - offset);
    const chunk = videoBytes.subarray
      ? videoBytes.subarray(offset, offset + take)
      : videoBytes.slice(offset, offset + take);
    const result = await uploadTikTokChunk(
      uploadUrl, chunk, offset, total, mimeType, DEFAULT_CHUNK_TIMEOUT_MS
    );
    offset += take;
    chunkIndex += 1;
    if (result.done) return;
  }
  throw new TikTokPublishError(
    "gagal_upload_chunk_tiktok",
    "Seluruh byte terkirim tapi TikTok tidak mengonfirmasi upload selesai.",
    { retryable: true }
  );
}

/**
 * Cek status publish sekali ke /v2/post/publish/status/fetch/.
 * Mengembalikan data mentah TikTok: status, fail_reason,
 * publicaly_available_post_id (ejaan asli TikTok), uploaded_bytes.
 */
export async function fetchTikTokPublishStatus(accessToken, publishId, timeoutMs = DEFAULT_API_TIMEOUT_MS) {
  const res = await fetchWithTimeout(
    TIKTOK_API_BASE + ENDPOINT_STATUS_FETCH,
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + accessToken,
        "Content-Type": "application/json; charset=UTF-8"
      },
      body: JSON.stringify({ publish_id: publishId })
    },
    timeoutMs
  );
  return parseTikTokResponse(res, publishId);
}

/**
 * Polling status sampai terminal (PUBLISH_COMPLETE / FAILED) atau
 * budget habis. Bila budget habis -> kembalikan Processing, bukan
 * Published; router bisa memanggil fetchTikTokPublishStatus lagi
 * nanti dengan publishId yang sama.
 */
async function pollTikTokStatus(accessToken, publishId, pollBudgetMs, pollIntervalMs) {
  const deadline = Date.now() + pollBudgetMs;
  let lastStatus = null;
  let lastData = null;
  for (;;) {
    let data;
    try {
      data = await fetchTikTokPublishStatus(accessToken, publishId);
    } catch (e) {
      /* Status fetch gagal sesaat (mis. rate limit 30/menit): jangan
       * langsung gagalkan posting, coba lagi selama budget tersedia. */
      if (Date.now() + pollIntervalMs > deadline) {
        return { status: "Processing", publishId, lastStatus, lastData };
      }
      await sleep(pollIntervalMs);
      continue;
    }
    lastData = data;
    lastStatus = data.status || null;
    if (lastStatus === TIKTOK_STATUS_PUBLISH_COMPLETE || lastStatus === TIKTOK_STATUS_FAILED) {
      return { status: lastStatus, publishId, lastStatus, lastData };
    }
    if (Date.now() + pollIntervalMs > deadline) {
      return { status: "Processing", publishId, lastStatus, lastData };
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * Publish satu video ke TikTok (Direct Post).
 *
 * @param {object} input
 * @param {string} input.accessToken — access token TikTok kreator
 *   (dari GAS, sudah di-refresh pemanggil bila perlu).
 * @param {string} input.openId — open_id kreator dari koneksi OAuth
 *   yang tersimpan; TIDAK dikarang di modul ini.
 * @param {Uint8Array|Buffer} [input.videoBytes] — byte video di memori.
 * @param {string} [input.driveDownloadUrl] — URL unduh Drive dari GAS
 *   (action get_youtube_source atau sejenisnya) + driveAccessToken.
 * @param {string} [input.driveAccessToken] — token OAuth Apps Script
 *   dari GAS untuk mengunduh file Drive.
 * @param {number} [input.videoSize] — ukuran video dalam byte (dari
 *   GAS fileSize). Bila kosong dan sumbernya Drive, ukuran dibaca
 *   lewat permintaan Range ke Drive.
 * @param {string} [input.videoMimeType] — mis. video/mp4 (default).
 * @param {string} [input.publicVideoUrl] — URL publik video (hanya
 *   dipakai bila tidak ada sumber byte; domain HARUS sudah
 *   diverifikasi di aplikasi TikTok developer).
 * @param {string} input.title — caption video, maks 2200 karakter.
 * @param {string} [input.privacyLevel] — PUBLIC_TO_EVERYONE,
 *   MUTUAL_FOLLOW_FRIENDS, atau SELF_ONLY. Bila kosong, dipakai
 *   SELF_ONLY bila diizinkan kreator (paling aman untuk client yang
 *   belum diaudit). Nilai yang tidak ada di privacy_level_options
 *   kreator ditolak dengan error jelas.
 * @param {boolean} [input.disableComment]
 * @param {boolean} [input.disableDuet]
 * @param {boolean} [input.disableStitch]
 * @param {number} [input.videoCoverTimestampMs] — posisi cover, ms.
 * @param {number} [input.pollBudgetMs] — budget polling status
 *   (default 45000).
 * @param {number} [input.pollIntervalMs] — jeda antar cek status
 *   (default 5000).
 * @param {number} [input.overallBudgetMs] — budget total modul ini
 *   (default 55000, di bawah maxDuration 60 detik Vercel).
 *
 * @returns {Promise<object>} { publishId, platformPostId, status,
 *   publishError?, tiktokStatus?, failReason? }
 *   status Published HANYA bila TikTok mengembalikan PUBLISH_COMPLETE.
 *   platformPostId hanya terisi bila TikTok mengembalikan
 *   publicaly_available_post_id (video publik lolos moderasi);
 *   video privat (mis. client belum diaudit) tetap Published tapi
 *   tanpa platformPostId.
 * @throws TikTokPublishError bila init / upload / status gagal
 *   dengan kode TikTok asli di tiktokCode / tiktokMessage.
 */
export async function publishTikTokVideo(input) {
  const startedAt = Date.now();
  const overallBudgetMs = Number(input.overallBudgetMs || DEFAULT_OVERALL_BUDGET_MS);
  const deadlineMs = startedAt + overallBudgetMs;
  const pollBudgetMs = Number(input.pollBudgetMs || DEFAULT_POLL_BUDGET_MS);
  const pollIntervalMs = Number(input.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS);

  if (!input || typeof input !== "object") {
    throw new TikTokPublishError("input_tidak_valid", "Input publish TikTok kosong.", { retryable: false });
  }
  if (!input.accessToken) {
    throw new TikTokPublishError("token_tiktok_tidak_ada", "Access token TikTok tidak tersedia, hubungkan ulang akun TikTok.", { retryable: false });
  }
  if (!input.openId) {
    throw new TikTokPublishError("open_id_tidak_ada", "open_id TikTok tidak tersedia, hubungkan ulang akun TikTok.", { retryable: false });
  }
  const title = String(input.title || "").trim();
  if (!title) {
    throw new TikTokPublishError("judul_kosong", "Judul video TikTok tidak boleh kosong.", { retryable: false });
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new TikTokPublishError(
      "judul_terlalu_panjang",
      "Judul video melebihi batas TikTok 2200 karakter (" + title.length + " karakter).",
      { retryable: false }
    );
  }

  /* Pilih sumber video. Prioritas: byte dari Drive (FILE_UPLOAD) dulu,
   * karena tidak butuh domain terverifikasi; PULL_FROM_URL hanya bila
   * tidak ada sumber byte sama sekali. */
  const hasDriveSource = Boolean(input.driveDownloadUrl && input.driveAccessToken);
  const hasMemoryBytes = Boolean(
    input.videoBytes && input.videoBytes.length > 0
  );
  const hasPublicUrl = Boolean(input.publicVideoUrl);
  if (!hasDriveSource && !hasMemoryBytes && !hasPublicUrl) {
    throw new TikTokPublishError(
      "sumber_video_tidak_ada",
      "Tidak ada sumber video: butuh byte video dari Drive atau URL publik video.",
      { retryable: false }
    );
  }
  if (input.driveDownloadUrl && !input.driveAccessToken) {
    throw new TikTokPublishError(
      "token_drive_tidak_ada",
      "URL unduh Drive tersedia tapi token akses Drive tidak ada.",
      { retryable: false }
    );
  }
  const useFileUpload = hasDriveSource || hasMemoryBytes;
  const mimeType = input.videoMimeType || "video/mp4";

  /* 1. Creator info: validasi privacy_level terhadap opsi kreator. */
  let creatorInfo = null;
  try {
    creatorInfo = await queryTikTokCreatorInfo(input.accessToken);
  } catch (e) {
    if (e instanceof TikTokPublishError) throw e;
    throw new TikTokPublishError(
      "gagal_cek_creator_info",
      "Gagal memeriksa info kreator TikTok: " + truncate(e.message || e, 200),
      { retryable: true }
    );
  }
  const privacyOptions = Array.isArray(creatorInfo.privacy_level_options)
    ? creatorInfo.privacy_level_options
    : [];
  let privacyLevel = input.privacyLevel || null;
  if (privacyLevel) {
    if (privacyOptions.length > 0 && !privacyOptions.includes(privacyLevel)) {
      throw new TikTokPublishError(
        "privacy_level_tidak_diizinkan",
        "privacy_level " + privacyLevel + " tidak diizinkan untuk kreator ini. Pilihan yang tersedia: " + privacyOptions.join(", ") + ".",
        { retryable: false }
      );
    }
  } else if (privacyOptions.includes("SELF_ONLY")) {
    /* Default paling aman: client yang belum diaudit TikTok akan
     * dipaksa privat juga, jadi minta SELF_ONLY secara eksplisit. */
    privacyLevel = "SELF_ONLY";
  } else if (privacyOptions.length > 0) {
    privacyLevel = privacyOptions[0];
  } else {
    privacyLevel = "SELF_ONLY";
  }

  /* 2. Init: siapkan source_info sesuai sumber video. */
  let videoSize = Number(input.videoSize || 0) || 0;
  if (useFileUpload && hasMemoryBytes) {
    videoSize = input.videoBytes.length;
  }
  if (useFileUpload && hasDriveSource && !videoSize) {
    videoSize = await fetchDriveFileSize(input.driveDownloadUrl, input.driveAccessToken);
  }
  let sourceInfo;
  let chunkPlan = null;
  if (useFileUpload) {
    chunkPlan = computeChunkPlan(videoSize);
    sourceInfo = {
      source: "FILE_UPLOAD",
      video_size: videoSize,
      chunk_size: chunkPlan.chunkSize,
      total_chunk_count: chunkPlan.totalChunkCount
    };
  } else {
    sourceInfo = {
      source: "PULL_FROM_URL",
      video_url: input.publicVideoUrl
    };
  }

  const postInfo = {
    title,
    privacy_level: privacyLevel,
    disable_comment: Boolean(input.disableComment),
    disable_duet: Boolean(input.disableDuet),
    disable_stitch: Boolean(input.disableStitch),
    video_cover_timestamp_ms: Number(input.videoCoverTimestampMs || 1000)
  };

  let initData;
  try {
    const res = await fetchWithTimeout(
      TIKTOK_API_BASE + ENDPOINT_VIDEO_INIT,
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + input.accessToken,
          "Content-Type": "application/json; charset=UTF-8"
        },
        body: JSON.stringify({ post_info: postInfo, source_info: sourceInfo })
      },
      DEFAULT_API_TIMEOUT_MS
    );
    initData = await parseTikTokResponse(res, null);
  } catch (e) {
    if (e instanceof TikTokPublishError) throw e;
    throw new TikTokPublishError(
      "gagal_init_publish_tiktok",
      "Gagal memulai publish TikTok: " + truncate(e.message || e, 200),
      { retryable: true }
    );
  }
  const publishId = initData.publish_id;
  if (!publishId) {
    throw new TikTokPublishError(
      "tiktok_tidak_mengembalikan_publish_id",
      "TikTok menerima init tapi tidak mengembalikan publish_id.",
      { retryable: true }
    );
  }

  /* 3. Transfer video (hanya FILE_UPLOAD; PULL_FROM_URL diunduh
   * sendiri oleh server TikTok dari URL yang diberikan). */
  if (useFileUpload) {
    const uploadUrl = initData.upload_url;
    if (!uploadUrl) {
      throw new TikTokPublishError(
        "tiktok_tidak_mengembalikan_upload_url",
        "TikTok menerima init FILE_UPLOAD tapi tidak mengembalikan upload_url.",
        { publishId, retryable: true }
      );
    }
    try {
      if (hasMemoryBytes) {
        await uploadBytesToTikTok(input.videoBytes, uploadUrl, chunkPlan, deadlineMs, mimeType);
      } else {
        await streamDriveToTikTok(
          { driveDownloadUrl: input.driveDownloadUrl, driveAccessToken: input.driveAccessToken, videoSize },
          uploadUrl,
          chunkPlan,
          deadlineMs,
          mimeType
        );
      }
    } catch (e) {
      if (e instanceof TikTokPublishError) {
        e.publishId = e.publishId || publishId;
        throw e;
      }
      throw new TikTokPublishError(
        "gagal_upload_chunk_tiktok",
        "Gagal mengunggah video ke TikTok: " + truncate(e.message || e, 200),
        { publishId, retryable: true }
      );
    }
  }

  /* 4. Polling status dengan budget terbatas. Sisa budget keseluruhan
   * dipakai supaya polling tidak melewati batas durasi Vercel. */
  const remainingMs = deadlineMs - Date.now();
  const effectivePollBudget = Math.max(0, Math.min(pollBudgetMs, remainingMs));
  const poll = await pollTikTokStatus(input.accessToken, publishId, effectivePollBudget, pollIntervalMs);

  const publicPostIds = Array.isArray(poll.lastData && poll.lastData.publicaly_available_post_id)
    ? poll.lastData.publicaly_available_post_id
    : [];
  const platformPostId = publicPostIds.length > 0 ? String(publicPostIds[0]) : null;

  if (poll.status === TIKTOK_STATUS_PUBLISH_COMPLETE) {
    return {
      publishId,
      platformPostId,
      status: "Published",
      tiktokStatus: poll.lastStatus,
      failReason: null,
      publishError: null
    };
  }
  if (poll.status === TIKTOK_STATUS_FAILED) {
    const failReason = (poll.lastData && poll.lastData.fail_reason) || null;
    return {
      publishId,
      platformPostId: null,
      status: "Failed",
      tiktokStatus: poll.lastStatus,
      failReason,
      publishError: failReason
        ? "TikTok gagal mempublikasikan video: " + failReason + "."
        : "TikTok gagal mempublikasikan video tanpa alasan rinci."
    };
  }
  /* Masih processing saat budget habis: kembalikan Processing, bukan
   * Published. Router bisa mengecek ulang dengan publishId ini. */
  return {
    publishId,
    platformPostId: null,
    status: "Processing",
    tiktokStatus: poll.lastStatus,
    failReason: null,
    publishError: null
  };
}

export default publishTikTokVideo;
