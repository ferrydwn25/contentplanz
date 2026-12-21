/**
 * Proxy chunk upload resumable Google Drive (21 Des 2026).
 *
 * Masalah: sesi resumable dibuka GAS server-side (UrlFetchApp) tanpa
 * header Origin, sehingga respons PUT chunk dari browser ke
 * googleapis.com tidak membawa CORS yang bisa dibaca browser. Init
 * sukses berulang, chunk putus di tengah tanpa error yang terbaca,
 * finalize tidak pernah terpanggil, file tidak terdaftar (laporan
 * Retra 21 Des 2026 malam; file <=3 MB lewat upload_asset aman).
 *
 * Perbaikan: browser PUT chunk 8 MB ke Worker ini (same-origin),
 * Worker meneruskan body sebagai stream ke session URI Drive dan
 * mengembalikan status + header Range apa adanya (308 = lanjut).
 * File utuh tidak pernah dimuat di memori Worker, jadi video
 * puluhan-ratusan MB jalan; batasnya batas Drive/GAS (5 GB),
 * bukan bucket Supabase Storage (free: 50 MB/file).
 *
 * Keamanan: hanya session URI upload Drive yang diterima
 * (https://www.googleapis.com/upload/drive/v3/files/...), rute ini
 * wajib login (dicek di index.js), session URI sendiri capability
 * sekali pakai untuk sesi itu.
 */
import { fail, jsonResponse } from "../lib/util.js";

export function isDriveUploadSessionUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    return (
      u.protocol === "https:" &&
      u.hostname === "www.googleapis.com" &&
      (u.pathname.startsWith("/upload/drive/v3/files/") ||
        u.pathname === "/upload/youtube/v3/videos")
    );
  } catch {
    return false;
  }
}

export async function driveUploadChunk(ctx, request) {
  const url = new URL(request.url);
  const uploadUrl = url.searchParams.get("uploadUrl") || "";
  if (!isDriveUploadSessionUrl(uploadUrl)) {
    return jsonResponse(
      fail("uploadUrl bukan session URI upload Google yang valid."),
      400
    );
  }
  const contentRange = request.headers.get("content-range") || "";
  if (!/^bytes \d+-\d+\/\d+$/.test(contentRange)) {
    return jsonResponse(fail("Header Content-Range wajib valid."), 400);
  }
  const fetchImpl = ctx.fetchImpl || fetch;
  let upstream;
  try {
    upstream = await fetchImpl(uploadUrl, {
      method: "PUT",
      headers: { "Content-Range": contentRange },
      body: request.body,
      redirect: "manual",
      // Wajib untuk body stream di Workers/undici.
      duplex: "half",
    });
  } catch (err) {
    return jsonResponse(
      fail(
        "Gagal meneruskan chunk ke Google Drive: " +
          (err && err.message ? err.message : String(err))
      ),
      502
    );
  }
  const headers = {};
  const range = upstream.headers.get("range");
  if (range) headers.Range = range;
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers["Content-Type"] = contentType;
  const bodyText = await upstream.text().catch(() => "");
  return new Response(bodyText || null, {
    status: upstream.status,
    headers,
  });
}
