/**
 * ContentPlan - lib/threadsPublish.js
 *
 * Publish postingan ke Threads via Threads API (graph.threads.net v1.0),
 * diekstrak dari pola yang sudah terbukti di api/social-sync.js mode
 * send_reply (7 Des 2026): POST /v1.0/me/threads lalu
 * POST /v1.0/me/threads_publish dengan creation_id.
 *
 * Modul ESM mandiri (tanpa dependensi pada state frontend maupun
 * social-sync.js) - hanya butuh fetch global. Gaya mengikuti
 * lib/refreshToken.js: helper fetchWithTimeout lokal, Error dengan
 * pesan kode snake_case, dan TIDAK PERNAH menulis token ke log atau ke
 * pesan error.
 *
 * Fungsi ini HANYA memanggil API platform dan mengembalikan hasilnya.
 * Fungsi ini TIDAK menandai apa pun sebagai Published di Sheet/GAS -
 * penandaan status dilakukan router pemanggil (mis. api/cron-publish.js)
 * setelah fungsi ini berhasil.
 *
 * Alur API (dua langkah, sama seperti Instagram):
 *   1. Buat media container: POST /v1.0/me/threads
 *      - TEXT: media_type=TEXT, text (maks 500 karakter)
 *      - IMAGE: media_type=IMAGE, image_url (URL publik), text opsional
 *      - VIDEO: media_type=VIDEO, video_url (URL publik), text opsional
 *   2. Terbitkan: POST /v1.0/me/threads_publish dengan creation_id.
 *      Untuk IMAGE/VIDEO, kontainer harus berstatus FINISHED dulu -
 *      fungsi ini mengecek GET /v1.0/{container_id}?fields=status dengan
 *      polling terbatas sebelum menerbitkan.
 *
 * Batasan API yang perlu diketahui pemanggil:
 *   - Teks maks 500 karakter; gambar JPEG/PNG maks 8 MB; video MOV/MP4
 *     maks 5 menit dan 1 GB.
 *   - Media HARUS di URL publik yang bisa diunduh server Threads -
 *     file lokal atau URL privat tidak bisa dipakai.
 */

const THREADS_API_BASE = "https://graph.threads.net/v1.0";

/* Batas teks Threads: 500 karakter. */
const THREADS_MAX_TEXT_LENGTH = 500;

/* Polling status kontainer media: cek tiap 5 detik, maks ~40 detik total.
 * Batas ini menjaga fungsi tetap muat di durasi fungsi Vercel (60 detik)
 * bersama dua panggilan API lainnya. */
const MEDIA_STATUS_POLL_INTERVAL_MS = 5000;
const MEDIA_STATUS_POLL_MAX_MS = 40000;

async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ambil pesan error yang bisa dibaca dari body respons API Threads.
 * Hanya dipakai untuk pesan error - token tidak pernah masuk ke sini
 * karena token dikirim sebagai parameter body terpisah, bukan di URL.
 */
function apiErrorDetail(json, status) {
  if (json && json.error) {
    const e = json.error;
    if (typeof e === "string") return e;
    return e.message || e.error_user_msg || e.type || JSON.stringify(e);
  }
  if (json && json.error_message) return json.error_message;
  return "HTTP " + status;
}

/**
 * True bila URL memakai http/https dan bukan alamat lokal/privat.
 * Threads mengunduh media dari URL ini di sisi server, jadi URL lokal
 * (localhost, IP privat) pasti gagal di sisi Threads.
 */
function isPublicUrl(value) {
  if (typeof value !== "string") return false;
  let u;
  try {
    u = new URL(value);
  } catch (e) {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host === "0.0.0.0" || host === "::1") return false;
  if (host.startsWith("127.") || host.startsWith("10.") || host.startsWith("192.168.")) return false;
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
  return true;
}

/**
 * Terbitkan satu postingan ke Threads.
 *
 * @param {object} input
 * @param {string} input.accessToken - token akses Threads (scope
 *   threads_basic + threads_content_publish). Wajib.
 * @param {string} input.text - isi postingan. Wajib, maks 500 karakter.
 * @param {string} [input.imageUrl] - URL publik gambar (JPEG/PNG).
 *   Bila diisi, postingan dikirim sebagai IMAGE.
 * @param {string} [input.videoUrl] - URL publik video (MOV/MP4).
 *   Bila diisi, postingan dikirim sebagai VIDEO.
 * @returns {Promise<{ platformPostId: string, permalink?: string }>}
 *   platformPostId adalah id postingan dari Threads. permalink hanya
 *   diisi bila API mengembalikannya - tidak pernah dikarang.
 * @throws Error berkode snake_case bila validasi gagal atau API menolak,
 *   mis. teks_kosong, teks_melebihi_500_karakter, token_tidak_ada,
 *   media_butuh_url_publik, gagal_membuat_konten_threads,
 *   media_belum_siap, gagal_menerbitkan_threads.
 */
export async function publishThreadsPost(input) {
  const { accessToken, text, imageUrl, videoUrl } = input || {};

  if (!accessToken || typeof accessToken !== "string" || !accessToken.trim()) {
    throw new Error("token_tidak_ada: token akses Threads tidak diberikan.");
  }
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("teks_kosong: teks postingan Threads tidak boleh kosong.");
  }
  /* Hitung per karakter (bukan byte) supaya emoji dihitung satu karakter. */
  if ([...text].length > THREADS_MAX_TEXT_LENGTH) {
    throw new Error(
      "teks_melebihi_500_karakter: teks Threads maks 500 karakter, saat ini " +
      [...text].length + " karakter."
    );
  }
  if (imageUrl && videoUrl) {
    throw new Error("media_ganda: isi hanya satu media, gambar atau video, bukan keduanya.");
  }

  let mediaType = "TEXT";
  let mediaParam = null;
  if (imageUrl) {
    if (!isPublicUrl(imageUrl)) {
      throw new Error(
        "media_butuh_url_publik: gambar Threads harus di URL publik (http/https) " +
        "yang bisa diunduh server Threads, bukan file lokal atau URL privat."
      );
    }
    mediaType = "IMAGE";
    mediaParam = { name: "image_url", value: imageUrl };
  } else if (videoUrl) {
    if (!isPublicUrl(videoUrl)) {
      throw new Error(
        "media_butuh_url_publik: video Threads harus di URL publik (http/https) " +
        "yang bisa diunduh server Threads, bukan file lokal atau URL privat."
      );
    }
    mediaType = "VIDEO";
    mediaParam = { name: "video_url", value: videoUrl };
  }

  /* Langkah 1: buat media container. Pola sama seperti send_reply di
   * social-sync.js: form-urlencoded, token sebagai parameter body. */
  const createBody = new URLSearchParams({
    media_type: mediaType,
    text: text,
    access_token: accessToken
  });
  if (mediaParam) createBody.set(mediaParam.name, mediaParam.value);

  let createRes;
  try {
    createRes = await fetchWithTimeout(THREADS_API_BASE + "/me/threads", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: createBody
    });
  } catch (e) {
    throw new Error("gagal_membuat_konten_threads: jaringan gagal (" + e.message + ")");
  }
  const createJson = await createRes.json().catch(() => ({}));
  const containerId = createJson && createJson.id;
  if (!createRes.ok || !containerId) {
    throw new Error(
      "gagal_membuat_konten_threads: " + apiErrorDetail(createJson, createRes.status)
    );
  }

  /* Langkah 1b: untuk IMAGE/VIDEO, tunggu kontainer berstatus FINISHED
   * sebelum diterbitkan. Teks terbit langsung tanpa tunggu. */
  if (mediaType !== "TEXT") {
    const startedAt = Date.now();
    let status = "";
    while (Date.now() - startedAt < MEDIA_STATUS_POLL_MAX_MS) {
      await sleep(MEDIA_STATUS_POLL_INTERVAL_MS);
      let statusRes;
      try {
        statusRes = await fetchWithTimeout(
          THREADS_API_BASE + "/" + encodeURIComponent(containerId) +
          "?fields=status&access_token=" + encodeURIComponent(accessToken),
          { method: "GET" },
          4500
        );
      } catch (e) {
        continue;
      }
      const statusJson = await statusRes.json().catch(() => ({}));
      status = statusJson && statusJson.status ? String(statusJson.status) : "";
      if (status === "FINISHED") break;
      if (status === "ERROR" || status === "EXPIRED") {
        throw new Error(
          "media_belum_siap: Threads gagal memproses media (status " + status + "). " +
          "Periksa URL media dan coba lagi."
        );
      }
    }
    if (status !== "FINISHED") {
      throw new Error(
        "media_belum_siap: kontainer media Threads belum selesai diproses " +
        "dalam batas tunggu. Coba terbitkan lagi nanti dengan creation_id " + containerId + "."
      );
    }
  }

  /* Langkah 2: terbitkan kontainer. */
  let pubRes;
  try {
    pubRes = await fetchWithTimeout(THREADS_API_BASE + "/me/threads_publish", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ creation_id: containerId, access_token: accessToken })
    });
  } catch (e) {
    throw new Error("gagal_menerbitkan_threads: jaringan gagal (" + e.message + ")");
  }
  const pubJson = await pubRes.json().catch(() => ({}));
  const platformPostId = pubJson && pubJson.id;
  if (!pubRes.ok || !platformPostId) {
    throw new Error(
      "gagal_menerbitkan_threads: " + apiErrorDetail(pubJson, pubRes.status)
    );
  }

  /* permalink hanya bila API mengembalikannya - jangan dikarang. */
  const result = { platformPostId };
  if (pubJson.permalink) result.permalink = pubJson.permalink;
  return result;
}

export default publishThreadsPost;
