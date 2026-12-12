/**
 * CRON PUBLISH (/api/cron-publish) — ContentPlan
 *
 * PENTING — Vercel gratis TIDAK menjalankan Vercel Cron. Endpoint ini
 * SENGAJA dipicu dari LUAR (external trigger), misalnya layanan cron
 * eksternal yang memanggil URL endpoint ini tiap jam. JANGAN menambahkan
 * "crons" di vercel.json dengan harapan berjalan di paket gratis.
 * Lihat README bagian "Cron eksternal" untuk cara memicunya.
 *
 * KEAMANAN (perubahan Fase 2):
 * - Bila env CRON_SECRET diset, pemanggil WAJIB mengirimkannya lewat
 *   header `Authorization: Bearer <secret>` atau `x-cron-secret`.
 *   Bila secret tidak cocok / tidak ada -> 401, tidak ada yang diproses.
 *   Bila CRON_SECRET belum diset, endpoint tetap berjalan tetapi respons
 *   menyertakan peringatan agar secret segera diset (jangan dibiarkan
 *   terbuka tanpa secret di produksi).
 * - Endpoint ini TIDAK PERNAH menandai konten sebagai "Published" tanpa
 *   publikasi nyata yang berhasil.
 *
 * AUTO-PUBLISH YOUTUBE (4 Des 2026; keputusan Ferry 09:56 WIB — server
 * mengambil byte video privat dari Drive LEWAT GAS, tanpa service account):
 * - Dispatcher publishPost() merutekan platform "youtube" ke
 *   publishYouTube(); platform lain masih mengembalikan
 *   "publish_belum_diimplementasikan" seperti sebelumnya.
 * - Alur YouTube: cek idempotensi + batas attempt -> parse id file Drive
 *   dari video_url -> refresh token via lib/refreshToken.js ->
 *   minta sumber video ke GAS (action get_youtube_source, server-ke-server;
 *   token OAuth Apps Script hanya transit GAS -> Vercel, tidak pernah ke
 *   browser) -> buka sesi resumable upload ke YouTube -> streaming byte
 *   Drive ke sesi itu dalam chunk 8 MB (file TIDAK PERNAH dibuffer utuh
 *   di memori) -> tandai hasil per posting via mark_publish_result.
 * - Sesi resumable yang ditinggalkan (mis. budget waktu habis) TIDAK
 *   membuat video: YouTube baru membuat video saat chunk TERAKHIR
 *   diterima, jadi cron berikutnya mengulang upload dari nol dengan aman.
 * - Setelah SETIAP percobaan nyata, mark_publish_result dipanggil:
 *   Published (berhasil), Failed (permanen), atau Retry (bisa diulang,
 *   next_retry_at = +1 jam). Blok mark_published_by_cron lama sudah
 *   dihapus; GAS mempertahankannya hanya untuk kompatibilitas mundur.
 * - Token (access token YouTube, token Drive dari GAS, GAS_API_SECRET)
 *   TIDAK PERNAH ditulis ke log — log hanya content_id + reason.
 *
 * VIDEO BESAR / LARGE-VIDEO WORKER (4 Des 2026; keputusan Ferry 10:29 WIB):
 * - Video > 100 MB (LARGE_VIDEO_BYTES, sama dengan MAX_MEDIA_BYTES di
 *   Config.gs) TIDAK PERNAH diunggah dispatcher ini: fungsi Vercel
 *   max 60 dtk tidak akan pernah selesai mengunggah 1-5 GB.
 * - Setelah sumber video didapat (langkah 6) dan SEBELUM sesi resumable
 *   dibuka (langkah 7), publishYouTube memeriksa source.fileSize: bila
 *   > LARGE_VIDEO_BYTES, dispatcher menandai baris itu via
 *   mark_large_upload (GAS, best effort) lalu mengembalikan reason
 *   "large_video_queued" — handler menghitungnya sebagai skipped
 *   (BUKAN failed) dan TIDAK memanggil mark_publish_result untuknya.
 *   Worker GitHub Actions mengambil antrean itu via
 *   get_large_upload_queue di GAS dan mengunggahnya sendiri.
 * - Refresh token di langkah 5 SENGAJA tetap jalan SEBELUM pemeriksaan
 *   ukuran: cron tiap jam yang me-refresh token inilah yang menjaga
 *   token tetap segar untuk get_youtube_access_token worker.
 * - Video yang diantrekan tetap berstatus Ready dengan
 *   publish_attempts tidak berubah, jadi due_posts akan terus
 *   mengembalikannya tiap jam sampai worker mengklaimnya (status
 *   Uploading) — penanda large_upload=true yang membedakan jalur ini.
 */

import {
  GAS_TIMEOUT_MS,
  fetchJsonWithTimeout,
  fetchYouTubeTokens,
  publishPost,
  markPublishResult,
  isRetryable
} from "../lib/youtubePublish.js";

function checkCronSecret(req) {
  const expected = process.env.CRON_SECRET;
  if (!expected) return { ok: true, configured: false };
  const auth = req.headers.authorization || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const headerSecret = req.headers["x-cron-secret"] || "";
  const provided = bearer || headerSecret;
  if (!provided || provided !== expected) return { ok: false, configured: true };
  return { ok: true, configured: true };
}

export default async function handler(req, res) {
  if (req.method !== "GET" && req.method !== "POST") {
    return res.status(405).json({ success: false, error: "Method Not Allowed" });
  }

  const GAS_URL = process.env.GAS_WEB_APP_URL;
  const API_SECRET = process.env.GAS_API_SECRET;

  if (!GAS_URL || !API_SECRET) {
    return res.status(500).json({ success: false, error: "Missing GAS configuration" });
  }

  const cronCheck = checkCronSecret(req);
  if (!cronCheck.ok) {
    return res.status(401).json({ success: false, error: "Unauthorized: CRON_SECRET tidak cocok." });
  }

  try {
    // Hitung waktu sekarang dalam zona waktu WIB (Asia/Jakarta, UTC+7)
    const nowWIB = new Date(Date.now() + 7 * 3600 * 1000);
    const dateStr = nowWIB.toISOString().split("T")[0];
    const hourPrefix = nowWIB.toISOString().split("T")[1].substring(0, 2);

    // 1. Ambil daftar konten yang siap tayang di jam ini dari GAS
    //    PERBAIKAN 7 Des 2026: due_posts memakai timeout 10 detik
    //    (GAS_TIMEOUT_MS) + coba sekali lagi dengan jeda 2 detik —
    //    cerminan pola token-fetch di bawah (1b). Plain fetch tanpa
    //    timeout sebelumnya mati dengan error "terminated" saat koneksi
    //    ke GAS putus (cold start) dan tidak ada posting yang diproses.
    const checkUrl = `${GAS_URL}?api=due_posts&date=${dateStr}&hour=${hourPrefix}&secret=${encodeURIComponent(API_SECRET)}`;
    let dueText = null;
    let dueFetchError = null;
    for (let attempt = 0; attempt < 2 && dueText === null; attempt++) {
      try {
        const { text } = await fetchJsonWithTimeout(checkUrl, { redirect: "follow" }, GAS_TIMEOUT_MS);
        dueText = text;
      } catch (e) {
        dueFetchError = e;
        console.error(`cron-publish due_posts gagal (percobaan ${attempt + 1}/2):`, e.message);
        if (attempt === 0) await new Promise(r => setTimeout(r, 2000));
      }
    }
    if (dueText === null) {
      const detail = dueFetchError && dueFetchError.name === "AbortError"
        ? "timeout " + (GAS_TIMEOUT_MS / 1000) + " detik"
        : (dueFetchError ? dueFetchError.message : "tidak diketahui");
      return res.status(500).json({ success: false, error: "GAS tidak dapat dihubungi (due_posts gagal 2x): " + detail });
    }
    let dueData;
    try {
      dueData = JSON.parse(dueText);
    } catch (e) {
      return res.status(502).json({ success: false, error: "GAS mengembalikan respons bukan JSON." });
    }

    if (!dueData.success || !dueData.duePosts || dueData.duePosts.length === 0) {
      return res.status(200).json({
        success: true,
        checkedAt: `${dateStr} ${hourPrefix}:00 WIB`,
        dueCount: 0,
        publishedCount: 0,
        published: [],
        failed: [],
        skipped: [],
        message: `No due posts at ${dateStr} ${hourPrefix}:00 WIB`,
        warning: cronCheck.configured ? undefined : "CRON_SECRET belum diset di Vercel — segera set agar endpoint ini tidak bisa dipicu sembarang orang."
      });
    }

    // 1b. Ambil koneksi OAuth SEKALI untuk seluruh run ini (dipakai
    //     dispatcher YouTube). Bila gagal, semua posting YouTube gagal
    //     retryable dengan reason "token_fetch_failed".
    //     PERBAIKAN 4 Des 2026: fetchYouTubeTokens memakai timeout 10 detik
    //     (GAS_TIMEOUT_MS) dan GAS cold start sering melebihinya — percobaan
    //     pertama menghangatkan instance GAS, jadi coba sekali lagi dengan
    //     jeda 2 detik sebelum menyatakan gagal.
    //     MULTI-CHANNEL (8 Des 2026): fetchYouTubeTokens mengembalikan
    //     { byKey, byConnId }; dispatcher memakai post.youtube_conn_id
    //     (kolom CONTENTS baru, lihat GAS-MULTICHANNEL-PATCH.md) bila ada,
    //     fallback ke brand|youtube bila tidak ada. Tanpa kolom itu di
    //     Sheet, cron tetap jalan dengan perilaku lama.
    let tokens = null;
    let tokensFailed = false;
    for (let attempt = 0; attempt < 2 && !tokens; attempt++) {
      try {
        tokens = await fetchYouTubeTokens(GAS_URL, API_SECRET);
      } catch (e) {
        console.error(`cron-publish token fetch gagal (percobaan ${attempt + 1}/2):`, e.message);
        if (attempt === 0) await new Promise(r => setTimeout(r, 2000));
      }
    }
    if (!tokens) tokensFailed = true;
    const ctx = { gasUrl: GAS_URL, apiSecret: API_SECRET, tokensByKey: tokens ? tokens.byKey : null, tokensByConnId: tokens ? tokens.byConnId : null, tokensFailed };

    // 2. Coba publikasikan tiap konten. HANYA yang benar-benar berhasil
    //    yang ditandai Published — dan penandaannya terjadi langsung
    //    per posting via mark_publish_result (lihat bawah), bukan
    //    dikumpulkan di akhir.
    const published = [];
    const failed = [];
    const skipped = [];
    for (const post of dueData.duePosts) {
      const result = await publishPost(post, ctx);
      const isSkip = !result.ok && (result.reason === "already_published" || result.reason === "publish_belum_diimplementasikan" || result.reason === "large_video_queued");
      const retryable = result.ok ? false : (result.retryable === undefined ? isRetryable(result.reason) : !!result.retryable);
      if (result.ok) {
        published.push(post.content_id);
      } else if (isSkip) {
        skipped.push({ content_id: post.content_id, platform: post.platform || null, reason: result.reason });
        console.warn(`cron-publish skipped ${post.content_id}:`, result.reason);
      } else {
        failed.push({ content_id: post.content_id, platform: post.platform || null, reason: result.reason, retryable });
        console.warn(`cron-publish failed ${post.content_id}:`, result.reason, retryable ? "(retryable)" : "(permanent)");
      }

      // 3. Tandai hasil per posting SEGERA setelah percobaan — kecuali
      //    yang dilewati tanpa percobaan (already_published: GAS sudah
      //    punya platform_post_id-nya; belum diimplementasikan: tidak
      //    ada percobaan sama sekali; large_video_queued: video besar
      //    sudah ditandai large_upload=true oleh publishYouTube dan
      //    menjadi urusan worker — mark_publish_result TIDAK dipanggil
      //    supaya status tetap Ready dan publish_attempts tidak naik).
      //    Gagal menandai hanya dicatat ke log oleh markPublishResult;
      //    tidak ada jalur penanda lain.
      if (result.ok || !isSkip) {
        const status = result.ok ? "Published" : (retryable ? "Retry" : "Failed");
        const detail = result.detail ? String(result.detail) : "";
        const publishError = (result.reason + (detail ? ": " + detail : "")).slice(0, 500);
        await markPublishResult(GAS_URL, API_SECRET, {
          content_id: post.content_id,
          status,
          ...(result.ok ? { platform_post_id: result.platformPostId } : {}),
          ...(!result.ok ? { publish_error: publishError } : {}),
          ...(status === "Retry" ? { next_retry_at: new Date(Date.now() + 3600 * 1000).toISOString() } : {})
        });
      }
    }

    return res.status(200).json({
      success: true,
      checkedAt: `${dateStr} ${hourPrefix}:00 WIB`,
      dueCount: dueData.duePosts.length,
      publishedCount: published.length,
      published,
      failed,
      skipped,
      warning: cronCheck.configured ? undefined : "CRON_SECRET belum diset di Vercel — segera set agar endpoint ini tidak bisa dipicu sembarang orang."
    });
  } catch (err) {
    console.error("cron-publish error:", err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
}
