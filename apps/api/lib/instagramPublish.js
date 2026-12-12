/**
 * ContentPlan - lib/instagramPublish.js
 *
 * Publish Instagram (feed image, video, Reels) lewat Instagram Graph API
 * dengan jalur Facebook Login for Business, sama seperti OAuth dan
 * social-sync yang sudah ada di repo ini.
 *
 * Host dan versi disamakan dengan repo: graph.facebook.com v21.0
 * (api/oauth.js dan api/social-sync.js memakai v21.0). Versi Graph API
 * yang lebih baru (v25.0 / v26.0) ada, tapi mengganti versi adalah
 * keputusan terpisah karena parameter container bisa berubah antar versi.
 *
 * Sumber dokumentasi yang dipakai (7 Des 2026):
 * - Panduan Content Publishing Meta, diringkas di
 *   https://adaptlypost.com/blog/instagram-resumable-upload
 *   (langkah resumable, header rupload, kode error, polling)
 * - Alur container + publish dan batas kuota, diringkas di
 *   https://publishclip.com/blog/instagram-reels-api
 *   dan https://rizamo.com/guides/how-to-post-to-instagram-via-api/
 * - Referensi endpoint IG User media Meta:
 *   https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/ig-user/media
 *   (dibuka 7 Des 2026, Meta mengembalikan 403 pada fetch teks, jadi
 *   parameter diverifikasi lewat ringkasan di atas, bukan dari halaman itu)
 *
 * Alur resmi, tiga langkah:
 *   1. POST /{ig-user-id}/media -> container id
 *   2. GET /{container-id}?fields=status_code sampai FINISHED
 *   3. POST /{ig-user-id}/media_publish { creation_id } -> media id
 *
 * Keputusan soal URL publik vs resumable upload:
 * - Container biasa TIDAK menerima byte file. Meta yang mengunduh media
 *   dari URL yang kita berikan, jadi URL harus HTTPS publik, tetap bisa
 *   diakses selama Meta memproses, dan bukan URL bertanda tangan yang
 *   cepat kedaluwarsa. URL localhost, IP privat, atau di balik login
 *   pasti gagal di langkah 2 dengan status ERROR.
 * - IMAGE hanya bisa lewat image_url publik. TIDAK ADA jalur resumable
 *   untuk gambar. Bila image tanpa URL publik, fungsi ini mengembalikan
 *   error media_butuh_url_publik, bukan berpura-pura bisa upload.
 * - VIDEO / REELS punya dua jalur. Bila ada videoUrl publik, pakai
 *   container biasa (video_url). Bila hanya ada byte file (videoBytes
 *   atau driveDownloadUrl yang bisa diunduh server), pakai resumable
 *   upload: init container dengan upload_type=resumable, lalu kirim byte
 *   ke uri rupload yang dikembalikan Meta, lalu poll, lalu publish.
 * - Resumable HANYA tersedia untuk aplikasi Facebook Login for Business.
 *   ContentPlanz memakai jalur itu (dialog oauth Facebook + config ID),
 *   jadi jalur ini berlaku di sini. Aplikasi dengan Instagram Login
 *   langsung (graph.instagram.com) tidak bisa memakai resumable.
 * - Meta TIDAK mendokumentasikan prosedur resume antar chunk: semua
 *   contoh memakai offset 0 dan satu POST berisi seluruh file, dan tidak
 *   ada endpoint yang melaporkan berapa byte sudah diterima server.
 *   Modul ini mengirim byte per chunk berurutan dengan header offset
 *   yang maju (default 8 MB per chunk, mengikuti worker YouTube repo
 *   ini) supaya file besar tidak dikirim sekaligus dari memori serverless.
 *   Bila satu chunk ditolak Meta, proses berhenti dan error asli Meta
 *   dilempar, bukan dicoba diam-diam. TIDAK ADA panggilan finalize
 *   terpisah di API ini: container dianggap selesai saat polling
 *   mengembalikan FINISHED.
 * - Batasan serverless: Vercel Functions di repo ini dibatasi sekitar
 *   10 detik per request dan 4,5 MB body efektif. Video besar yang
 *   diunduh dulu ke memori lalu diunggah ulang dari fungsi ini akan
 *   menabrak batas itu. Untuk video besar, pemanggil sebaiknya memakai
 *   videoUrl publik atau worker di luar serverless (pola yang sama
 *   dengan upload YouTube 5 GB di repo ini).
 *
 * Batasan lain yang perlu diketahui pemanggil:
 * - Akun harus Instagram Business atau Creator yang tertaut ke Facebook
 *   Page. Akun personal ditolak API.
 * - Permission publish: jalur Facebook Login memakai
 *   instagram_content_publish (bersama instagram_basic); jalur Instagram
 *   Login memakai instagram_business_content_publish. Permission ini
 *   butuh App Review untuk dipakai di luar admin / tester aplikasi.
 *   Selama aplikasi masih Development dan akun belum diterima sebagai
 *   tester, Meta menolak dengan error permission. Error asli Meta
 *   selalu disertakan supaya penyebabnya terbaca.
 * - Container kedaluwarsa 24 jam bila tidak diterbitkan. Batas terbit
 *   sekitar 50-100 postingan API per akun per 24 jam (angka di dokumen
 *   Meta dan panduan pihak ketiga tidak konsisten; yang dipakai Meta
 *   untuk menolak adalah subcode 51 saat kuota habis).
 * - Token TIDAK PERNAH ditulis ke log. URL yang berisi token juga tidak
 *   pernah di-log. Username tidak dibutuhkan dan tidak dikarang di sini.
 *
 * Semua pesan error user-facing memakai bahasa Indonesia, tanpa em-dash
 * dan tanpa tanda kutip ganda.
 */

const GRAPH_HOST = 'https://graph.facebook.com';
const GRAPH_VERSION = 'v21.0';
const RUPLOAD_HOST = 'https://rupload.facebook.com';

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_POLL_MAX_ATTEMPTS = 12;
const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;
const DEFAULT_GRAPH_TIMEOUT_MS = 15000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120000;
const MAX_CAPTION_LENGTH = 2200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options, timeoutMs, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await doFetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJsonSafely(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (e) {
    return { _raw: text.slice(0, 500) };
  }
}

function metaDetail(body) {
  const err = body && body.error ? body.error : null;
  if (!err) return null;
  return {
    code: err.code !== undefined ? err.code : null,
    subcode: err.error_subcode !== undefined ? err.error_subcode : null,
    type: err.type || null,
    message: err.message || '',
    fbtraceId: err.fbtrace_id || null
  };
}

function describeMetaError(body, httpStatus) {
  const detail = metaDetail(body);
  if (detail && detail.message) {
    const sub = detail.subcode !== null ? (' subcode ' + detail.subcode) : '';
    const code = detail.code !== null ? (' kode ' + detail.code) : '';
    return 'Meta menolak permintaan (' + httpStatus + code + sub + '): ' + detail.message;
  }
  if (body && body._raw) return 'Meta mengembalikan respons yang bukan JSON (HTTP ' + httpStatus + ').';
  return 'Meta mengembalikan error tanpa pesan (HTTP ' + httpStatus + ').';
}

/**
 * Error publish Instagram. Selalu membawa kode mesin (code) yang stabil
 * untuk dicabang pemanggil, pesan Indonesia untuk pengguna (message),
 * dan detail asli Meta (meta) bila ada. Properti containerId diisi bila
 * container sudah dibuat, supaya pemanggil bisa melanjutkan polling atau
 * publish nanti tanpa membuat container baru.
 */
export class InstagramPublishError extends Error {
  constructor(code, message, meta, containerId) {
    super(message);
    this.name = 'InstagramPublishError';
    this.code = code;
    this.meta = meta || null;
    if (containerId) this.containerId = containerId;
  }
}

function isPublicHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(value);
  } catch (e) {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return false;
  if (/^(10|192\.168)\./.test(host)) return false;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(host)) return false;
  return true;
}

function normalizeBytes(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (input instanceof ArrayBuffer) return Buffer.from(new Uint8Array(input));
  return null;
}

async function fetchDriveBytes(driveDownloadUrl, timeoutMs, fetchImpl) {
  let res;
  try {
    res = await fetchWithTimeout(
      driveDownloadUrl,
      { method: 'GET', redirect: 'follow' },
      timeoutMs,
      fetchImpl
    );
  } catch (e) {
    throw new InstagramPublishError(
      'drive_tidak_bisa_diunduh',
      'File Drive tidak bisa diunduh dari server. Periksa tautan unduhan Drive, lalu coba lagi.'
    );
  }
  if (!res.ok) {
    throw new InstagramPublishError(
      'drive_tidak_bisa_diunduh',
      'File Drive tidak bisa diunduh dari server (HTTP ' + res.status + '). Tautan mungkin privat atau sudah kedaluwarsa.'
    );
  }
  const contentType = (res.headers && res.headers.get) ? (res.headers.get('content-type') || '') : '';
  if (contentType.indexOf('text/html') !== -1) {
    throw new InstagramPublishError(
      'drive_tidak_bisa_diunduh',
      'Tautan Drive mengembalikan halaman login, bukan file video. Berikan tautan unduhan yang bisa diakses server tanpa login.'
    );
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) {
    throw new InstagramPublishError(
      'drive_tidak_bisa_diunduh',
      'File Drive yang diunduh kosong. Periksa file sumber di Drive, lalu coba lagi.'
    );
  }
  return buf;
}

function graphUrl(path) {
  return GRAPH_HOST + '/' + GRAPH_VERSION + path;
}

async function graphPost(path, params, accessToken, timeoutMs, fetchImpl) {
  const body = new URLSearchParams(params);
  body.set('access_token', accessToken);
  let res;
  try {
    res = await fetchWithTimeout(
      graphUrl(path),
      { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body },
      timeoutMs,
      fetchImpl
    );
  } catch (e) {
    throw new InstagramPublishError(
      'meta_api_error',
      'Tidak bisa menghubungi Meta. Periksa koneksi server, lalu coba lagi.'
    );
  }
  const data = await readJsonSafely(res);
  if (!res.ok || data.error) {
    throw new InstagramPublishError(
      'meta_api_error',
      describeMetaError(data, res.status),
      metaDetail(data)
    );
  }
  return data;
}

async function graphGet(path, query, accessToken, timeoutMs, fetchImpl) {
  const qs = new URLSearchParams(query);
  qs.set('access_token', accessToken);
  let res;
  try {
    res = await fetchWithTimeout(graphUrl(path) + '?' + qs.toString(), { method: 'GET' }, timeoutMs, fetchImpl);
  } catch (e) {
    throw new InstagramPublishError(
      'meta_api_error',
      'Tidak bisa menghubungi Meta. Periksa koneksi server, lalu coba lagi.'
    );
  }
  const data = await readJsonSafely(res);
  if (!res.ok || data.error) {
    throw new InstagramPublishError(
      'meta_api_error',
      describeMetaError(data, res.status),
      metaDetail(data)
    );
  }
  return data;
}

async function createContainer(input, accessToken, opts) {
  const params = {};
  if (input.caption) params.caption = input.caption;
  if (input.coverUrl) params.cover_url = input.coverUrl;

  if (input.mediaType === 'IMAGE') {
    params.image_url = input.imageUrl;
    const data = await graphPost(
      '/' + input.igUserId + '/media',
      params,
      accessToken,
      opts.timeoutMs,
      opts.fetchImpl
    );
    if (!data.id) {
      throw new InstagramPublishError('container_gagal_dibuat', 'Meta tidak mengembalikan id container untuk gambar ini.');
    }
    return { containerId: data.id, uploadUri: null };
  }

  const graphMediaType = input.mediaType === 'REELS' ? 'REELS' : 'VIDEO';
  params.media_type = graphMediaType;

  if (input.videoUrl) {
    params.video_url = input.videoUrl;
    const data = await graphPost(
      '/' + input.igUserId + '/media',
      params,
      accessToken,
      opts.timeoutMs,
      opts.fetchImpl
    );
    if (!data.id) {
      throw new InstagramPublishError('container_gagal_dibuat', 'Meta tidak mengembalikan id container untuk video ini.');
    }
    return { containerId: data.id, uploadUri: null };
  }

  params.upload_type = 'resumable';
  const data = await graphPost(
    '/' + input.igUserId + '/media',
    params,
    accessToken,
    opts.timeoutMs,
    opts.fetchImpl
  );
  if (!data.id) {
    throw new InstagramPublishError('container_gagal_dibuat', 'Meta tidak mengembalikan id container untuk upload resumable ini.');
  }
  if (!data.uri) {
    throw new InstagramPublishError(
      'resumable_tanpa_uri',
      'Meta membuat container resumable tanpa alamat upload. Coba lagi, atau pakai URL video publik.',
      null,
      data.id
    );
  }
  return { containerId: data.id, uploadUri: data.uri };
}

async function uploadResumableBytes(uploadUri, bytes, accessToken, opts) {
  const totalBytes = bytes.length;
  const chunkSize = opts.chunkSizeBytes || DEFAULT_CHUNK_SIZE_BYTES;
  let offset = 0;
  while (offset < totalBytes) {
    const end = Math.min(offset + chunkSize, totalBytes);
    const chunk = bytes.subarray(offset, end);
    let res;
    try {
      res = await fetchWithTimeout(
        uploadUri,
        {
          method: 'POST',
          headers: {
            Authorization: 'OAuth ' + accessToken,
            offset: String(offset),
            file_size: String(totalBytes),
            'Content-Type': 'application/octet-stream'
          },
          body: chunk
        },
        opts.uploadTimeoutMs,
        opts.fetchImpl
      );
    } catch (e) {
      throw new InstagramPublishError(
        'upload_resumable_gagal',
        'Upload video ke Meta terputus pada byte ' + offset + ' dari ' + totalBytes + '. Coba lagi dari awal dengan container baru.'
      );
    }
    const data = await readJsonSafely(res);
    const debugInfo = data && data.debug_info ? data.debug_info : null;
    if (!res.ok || data.success === false || (debugInfo && debugInfo.retriable === false)) {
      let detail = '';
      if (debugInfo && debugInfo.message) detail = ' ' + debugInfo.message;
      else if (data.error && data.error.message) detail = ' ' + data.error.message;
      else if (data.message) detail = ' ' + data.message;
      throw new InstagramPublishError(
        'upload_resumable_gagal',
        'Upload video ke Meta gagal pada byte ' + offset + ' dari ' + totalBytes + '.' + detail,
        metaDetail(data)
      );
    }
    offset = end;
  }
  return true;
}

async function pollContainerStatus(containerId, accessToken, opts) {
  const maxAttempts = opts.pollMaxAttempts || DEFAULT_POLL_MAX_ATTEMPTS;
  const intervalMs = opts.pollIntervalMs || DEFAULT_POLL_INTERVAL_MS;
  let lastStatus = '';
  let lastDetail = '';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const data = await graphGet(
      '/' + containerId,
      { fields: 'status_code,status' },
      accessToken,
      opts.timeoutMs,
      opts.fetchImpl
    );
    lastStatus = data.status_code || '';
    lastDetail = data.status || '';
    if (lastStatus === 'FINISHED') return { statusCode: lastStatus, status: lastDetail };
    if (lastStatus === 'PUBLISHED') return { statusCode: lastStatus, status: lastDetail };
    if (lastStatus === 'ERROR') {
      throw new InstagramPublishError(
        'container_error',
        'Meta gagal memproses media ini' + (lastDetail ? ' (' + lastDetail + ') ' : ' ') + 'Periksa format dan URL media, lalu coba lagi.',
        null,
        containerId
      );
    }
    if (lastStatus === 'EXPIRED') {
      throw new InstagramPublishError(
        'container_expired',
        'Container sudah kedaluwarsa karena tidak diterbitkan dalam 24 jam. Buat container baru, lalu terbitkan.',
        null,
        containerId
      );
    }
    if (attempt < maxAttempts) await sleep(intervalMs);
  }
  throw new InstagramPublishError(
    'container_belum_selesai',
    'Media masih diproses Meta setelah ' + maxAttempts + ' kali pengecekan. Container masih tersimpan, coba terbitkan lagi nanti.',
    null,
    containerId
  );
}

async function fetchPermalink(mediaId, accessToken, opts) {
  try {
    const data = await graphGet(
      '/' + mediaId,
      { fields: 'permalink' },
      accessToken,
      opts.timeoutMs,
      opts.fetchImpl
    );
    return data.permalink || null;
  } catch (e) {
    return null;
  }
}

/**
 * Terbitkan satu postingan Instagram.
 *
 * @param {object} input
 * @param {string} input.accessToken - token IG (long-lived) dari GAS.
 * @param {string} input.igUserId - platform_user_id dari koneksi OAuth.
 * @param {string} [input.caption] - caption, maks 2200 karakter.
 * @param {string} input.mediaType - IMAGE, REELS, atau VIDEO.
 * @param {string} [input.imageUrl] - URL gambar publik (wajib untuk IMAGE).
 * @param {string} [input.videoUrl] - URL video publik (jalur biasa).
 * @param {Buffer|Uint8Array|ArrayBuffer} [input.videoBytes] - byte video
 *   untuk jalur resumable (dipakai bila videoUrl tidak ada).
 * @param {string} [input.driveDownloadUrl] - URL unduhan file Drive yang
 *   bisa diakses server tanpa login; byte-nya diunduh dulu lalu dikirim
 *   lewat resumable. Dipakai bila videoUrl dan videoBytes tidak ada.
 * @param {string} [input.coverUrl] - URL sampul publik untuk REELS.
 * @param {object} [options]
 * @param {number} [options.pollIntervalMs] - jeda antar cek status.
 * @param {number} [options.pollMaxAttempts] - maks cek status.
 * @param {number} [options.chunkSizeBytes] - ukuran chunk resumable.
 * @param {number} [options.timeoutMs] - timeout panggilan Graph API.
 * @param {number} [options.uploadTimeoutMs] - timeout upload rupload.
 * @param {function} [options.fetchImpl] - fetch pengganti (untuk tes).
 * @returns {Promise<{platformPostId: string, permalink: string|null,
 *   containerId: string, mediaType: string}>}
 * @throws {InstagramPublishError} dengan code stabil + pesan Indonesia
 *   + detail asli Meta di properti meta.
 */
export async function publishInstagramPost(input, options) {
  const opts = {
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    pollMaxAttempts: DEFAULT_POLL_MAX_ATTEMPTS,
    chunkSizeBytes: DEFAULT_CHUNK_SIZE_BYTES,
    timeoutMs: DEFAULT_GRAPH_TIMEOUT_MS,
    uploadTimeoutMs: DEFAULT_UPLOAD_TIMEOUT_MS,
    fetchImpl: null,
    ...(options || {})
  };

  if (!input || typeof input !== 'object') {
    throw new InstagramPublishError('input_tidak_valid', 'Data postingan Instagram tidak lengkap.');
  }
  const accessToken = input.accessToken;
  const igUserId = input.igUserId;
  if (!accessToken || typeof accessToken !== 'string') {
    throw new InstagramPublishError('token_tidak_ada', 'Token Instagram tidak tersedia. Hubungkan ulang akun Instagram di ContentPlanz.');
  }
  if (!igUserId || typeof igUserId !== 'string') {
    throw new InstagramPublishError('ig_user_id_tidak_ada', 'ID akun Instagram Business tidak tersedia. Hubungkan ulang akun Instagram di ContentPlanz.');
  }
  if (input.mediaType !== 'IMAGE' && input.mediaType !== 'REELS' && input.mediaType !== 'VIDEO') {
    throw new InstagramPublishError('media_type_tidak_valid', 'Jenis media harus IMAGE, REELS, atau VIDEO.');
  }
  if (input.caption && input.caption.length > MAX_CAPTION_LENGTH) {
    throw new InstagramPublishError(
      'caption_terlalu_panjang',
      'Caption melebihi 2200 karakter. Pendekkan caption, lalu coba lagi.'
    );
  }
  if (input.coverUrl && !isPublicHttpsUrl(input.coverUrl)) {
    throw new InstagramPublishError(
      'url_media_tidak_publik',
      'URL sampul harus HTTPS publik dan tetap bisa diakses selama Meta memproses.'
    );
  }

  let videoBytes = null;
  if (input.mediaType === 'IMAGE') {
    if (!isPublicHttpsUrl(input.imageUrl)) {
      throw new InstagramPublishError(
        'media_butuh_url_publik',
        'Gambar Instagram butuh URL publik (HTTPS) karena Meta yang mengunduh gambar itu. Unggah gambar ke hosting publik dulu, lalu coba lagi.'
      );
    }
  } else {
    if (input.videoUrl && !isPublicHttpsUrl(input.videoUrl)) {
      throw new InstagramPublishError(
        'url_media_tidak_publik',
        'URL video harus HTTPS publik dan tetap bisa diakses selama Meta memproses. Tautan Drive privat tidak bisa dipakai sebagai URL video.'
      );
    }
    if (!input.videoUrl) {
      videoBytes = normalizeBytes(input.videoBytes);
      if (!videoBytes && input.driveDownloadUrl) {
        if (!/^https?:\/\//.test(input.driveDownloadUrl)) {
          throw new InstagramPublishError(
            'media_butuh_url_publik',
            'Video butuh URL video publik atau file video yang bisa diunduh server. Berikan salah satunya.'
          );
        }
        videoBytes = await fetchDriveBytes(input.driveDownloadUrl, opts.uploadTimeoutMs, opts.fetchImpl);
      }
      if (!videoBytes) {
        throw new InstagramPublishError(
          'media_butuh_url_publik',
          'Video butuh URL video publik atau file video untuk upload resumable. Tautan Drive privat saja tidak cukup bila server tidak bisa mengunduhnya.'
        );
      }
    }
  }

  const created = await createContainer(input, accessToken, opts);
  const containerId = created.containerId;

  if (created.uploadUri) {
    try {
      await uploadResumableBytes(created.uploadUri, videoBytes, accessToken, opts);
    } catch (e) {
      if (e instanceof InstagramPublishError) {
        e.containerId = e.containerId || containerId;
        throw e;
      }
      throw e;
    }
  }

  const polled = await pollContainerStatus(containerId, accessToken, opts);
  if (polled.statusCode === 'PUBLISHED') {
    const permalink = await fetchPermalink(containerId, accessToken, opts);
    return { platformPostId: containerId, permalink, containerId, mediaType: input.mediaType };
  }

  let published;
  try {
    published = await graphPost(
      '/' + igUserId + '/media_publish',
      { creation_id: containerId },
      accessToken,
      opts.timeoutMs,
      opts.fetchImpl
    );
  } catch (e) {
    if (e instanceof InstagramPublishError) {
      e.containerId = e.containerId || containerId;
      throw e;
    }
    throw e;
  }
  if (!published.id) {
    throw new InstagramPublishError(
      'publish_gagal',
      'Meta tidak mengembalikan id postingan setelah publish. Cek akun Instagram sebelum mencoba lagi, supaya tidak terbit ganda.',
      null,
      containerId
    );
  }

  const permalink = await fetchPermalink(published.id, accessToken, opts);
  return { platformPostId: published.id, permalink, containerId, mediaType: input.mediaType };
}

export default publishInstagramPost;
