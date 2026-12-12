/**
 * UPLOAD LANGSUNG YOUTUBE — FINALIZE (9 Des 2026)
 *
 * POST /api/youtube-direct-complete
 *
 * Langkah terakhir jalur upload video besar langsung dari dashboard:
 * browser sudah selesai PUT semua chunk ke session URI YouTube dan
 * menerima id video dari YouTube. Endpoint ini memvalidasi sesi lalu
 * menandai postingan sebagai Published di Sheet lewat aksi
 * mark_publish_result yang sudah ada — payload penanda SAMA PERSIS
 * dengan yang dipakai publishYouTubeNow() di
 * lib/youtubePublish.js untuk hasil sukses (content_id +
 * status "Published" + platform_post_id = id video), supaya Sheet
 * konsisten dengan jalur /api/publish.
 *
 * Bila penandaan ke GAS gagal, video SUDAH terbit di YouTube — maka
 * respons tetap mengembalikan platform_post_id (id video) bersama
 * error yang jelas, supaya frontend bisa memberi tahu pengguna bahwa
 * videonya live di YouTube walau Sheet belum tertandai (bukan gagal
 * diam-diam).
 *
 * Body: { session_token, content_id, video_id, title }
 * Sukses: { success: true, status: "Published", platform_post_id }
 * Gagal:  { success: false, status: "Failed", error, publish_error,
 *           platform_post_id? }
 */

async function forwardToGas(GAS_URL, body) {
  const gasRes = await fetch(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "follow"
  });
  const text = await gasRes.text();
  try {
    return { status: gasRes.ok ? 200 : 502, data: JSON.parse(text) };
  } catch (e) {
    return { status: 502, data: { success: false, error: "GAS mengembalikan respons bukan JSON." } };
  }
}

/* Validasi session_token ke GAS, server-ke-server (pola gas-proxy.js,
 * sama persis seperti api/publish.js). */
async function isSessionValid(GAS_URL, API_SECRET, sessionToken) {
  if (!sessionToken || typeof sessionToken !== "string") return false;
  try {
    const { data } = await forwardToGas(GAS_URL, {
      action: "validate_session",
      session_token: sessionToken,
      secret: API_SECRET
    });
    return !!(data && data.success === true);
  } catch (e) {
    return false;
  }
}

function fail(res, error, extra = {}) {
  return res.status(200).json({ success: false, status: "Failed", error, ...extra });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Metode harus POST." });
  }
  const GAS_URL = process.env.GAS_WEB_APP_URL;
  const API_SECRET = process.env.GAS_API_SECRET;
  if (!GAS_URL || !API_SECRET) {
    return res.status(500).json({ success: false, error: "Environment variables GAS_WEB_APP_URL atau GAS_API_SECRET belum diset di Vercel." });
  }

  let body = req.body || {};
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  /* 1. Sesi wajib valid. */
  if (!(await isSessionValid(GAS_URL, API_SECRET, body.session_token))) {
    return res.status(401).json({ success: false, error: "sesi_tidak_valid" });
  }

  const contentId = String(body.content_id || "").trim();
  const videoId = String(body.video_id || "").trim();
  if (!contentId) return fail(res, "content_id_wajib_untuk_youtube");
  if (!videoId) return fail(res, "video_id_kosong");
  /* Id video YouTube selalu 11 karakter [A-Za-z0-9_-] — tolak yang
   * lain supaya id sampah tidak pernah tertandai Published. */
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return fail(res, "video_id_tidak_valid", {
      publish_error: "Id video dari YouTube tidak valid: " + videoId.slice(0, 30)
    });
  }

  /* 2. Tandai Published — payload sama persis dengan jalur sukses
   * publishYouTubeNow(): content_id + status + platform_post_id.
   * Respons GAS dicek eksplisit (markPublishResult di lib bersifat
   * best-effort tanpa laporan, jadi di sini panggil GAS langsung). */
  let marked;
  try {
    marked = await forwardToGas(GAS_URL, {
      secret: API_SECRET,
      action: "mark_publish_result",
      content_id: contentId,
      status: "Published",
      platform_post_id: videoId
    });
  } catch (e) {
    return fail(res, "gagal_menandai_published", {
      platform_post_id: videoId,
      publish_error: "Video SUDAH terbit di YouTube (id: " + videoId + "), tapi penandaan Published ke Sheet gagal: " + e.message + ". Cek videonya di YouTube Studio.",
      retryable: true
    });
  }
  if (!marked || marked.status !== 200 || !marked.data || marked.data.success === false) {
    const detail = (marked && marked.data && marked.data.error) ? String(marked.data.error) : ("HTTP " + (marked ? marked.status : "?"));
    return fail(res, "gagal_menandai_published", {
      platform_post_id: videoId,
      publish_error: "Video SUDAH terbit di YouTube (id: " + videoId + "), tapi penandaan Published ke Sheet gagal: " + detail.slice(0, 300) + ". Cek videonya di YouTube Studio.",
      retryable: true
    });
  }

  return res.status(200).json({ success: true, status: "Published", platform_post_id: videoId });
}
