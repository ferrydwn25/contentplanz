/**
 * Fungsi yang dipulihkan verbatim dari GAS v17 (ter-deploy
 * 8 Des 2026 11:12 WIB), dibaca 12 Des 2026 dari histori proyek.
 * Sumber: YouTubePublish.gs v17 + Config.gs v17 (validateSecret).
 * Fungsi-fungsi ini dipanggil router HEAD tapi tidak terdefinisi
 * di salinan editor HEAD mana pun.
 */

/**
 * markPublishResult(payload) — mencatat hasil upload YouTube oleh
 * worker/dispatcher ke CONTENTS. payload: { content_id, success,
 * youtube_video_id, youtube_url, error, attempt, run_id }.
 * Sukses: content_status='Published', published_url, external_post_id,
 * published_at (ISO sekarang), error_message dikosongkan.
 * Gagal: publish_attempts naik 1 (atau dari payload.attempt bila lebih
 * besar); bila attempts >= 5 -> 'Failed', selain itu 'Retry' dengan
 * next_attempt_at = sekarang + backoff (5,15,30,60 menit).
 * Selalu: last_attempt_at, updated_at; worker_last_seen bila run_id ada.
 * (YouTubePublish.gs v17, definisi baris 151-190)
 */
function markPublishResult(payload) {
  var p = payload || {};
  var contentId = String(_pickField_(p, 'contentId', 'content_id') || '');
  if (!contentId) return { success: false, error: 'content_id wajib diisi.' };
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var now = new Date();
  var nowIso = now.toISOString();
  var success = p.success === true || p.success === 'true';
  var updates = { last_attempt_at: nowIso, updated_at: nowIso };
  var runId = String(_pickField_(p, 'runId', 'run_id') || '');
  if (runId) {
    updates.worker_run_id = runId;
    updates.worker_last_seen = nowIso;
  }
  if (success) {
    updates.content_status = 'Published';
    updates.published_at = nowIso;
    updates.published_url = String(_pickField_(p, 'youtubeUrl', 'youtube_url') || row.published_url || '');
    updates.external_post_id = String(_pickField_(p, 'youtubeVideoId', 'youtube_video_id') || row.external_post_id || '');
    updates.error_message = '';
    updates.next_attempt_at = '';
    updates.worker_progress = 100;
    updates.worker_error = '';
  } else {
    var attempts = Math.max(Number(row.publish_attempts || 0) + 1, Number(p.attempt || 0));
    updates.publish_attempts = attempts;
    updates.error_message = String(p.error || 'Upload YouTube gagal.');
    updates.worker_error = updates.error_message;
    if (attempts >= 5) {
      updates.content_status = 'Failed';
      updates.next_attempt_at = '';
    } else {
      var backoffMinutes = [5, 15, 30, 60][Math.min(attempts - 1, 3)];
      updates.content_status = 'Retry';
      updates.next_attempt_at = new Date(now.getTime() + backoffMinutes * 60 * 1000).toISOString();
    }
  }
  var res = DB_update(SHEET_NAMES.contents, contentId, 'content_id', updates);
  if (!res.success) return { success: false, error: res.error || 'Gagal memperbarui konten.' };
  logActivity(success ? 'youtube_published' : 'youtube_publish_failed', contentId);
  return { success: true, content_id: contentId, status: updates.content_status, publish_attempts: updates.publish_attempts || Number(row.publish_attempts || 0) };
}

/**
 * getYouTubeSource(payload) — sumber video untuk worker/dispatcher.
 * payload: { content_id } atau { file_id }.
 * File <= 100 MB: { mode:'base64', base64, mimeType, fileName, fileSize }.
 * File > 100 MB: { mode:'large', fileId, fileName, mimeType, fileSize }
 * (worker mengunduh sendiri dari Drive memakai OAuth user).
 * (YouTubePublish.gs v17, definisi baris 200-222)
 */
function getYouTubeSource(payload) {
  var p = payload || {};
  var fileId = String(_pickField_(p, 'fileId', 'file_id') || '');
  if (!fileId) {
    var contentId = String(_pickField_(p, 'contentId', 'content_id') || '');
    if (!contentId) return { success: false, error: 'content_id atau file_id wajib diisi.' };
    var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
    if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
    fileId = _driveFileIdFromUrl_(row.media_url);
    if (!fileId) return { success: false, error: 'media_url konten bukan tautan Drive.' };
  }
  var file = DriveApp.getFileById(fileId);
  var blob = file.getBlob();
  var size = blob.getBytes().length;
  if (size > 100 * 1024 * 1024) {
    return { success: true, mode: 'large', fileId: fileId, fileName: file.getName(), mimeType: blob.getContentType(), fileSize: size };
  }
  return { success: true, mode: 'base64', base64: Utilities.base64Encode(blob.getBytes()), mimeType: blob.getContentType(), fileName: file.getName(), fileSize: size };
}

/**
 * claimLargeUpload(payload) — worker mengklaim satu baris antrean
 * sebelum mulai mengunggah. payload: { content_id, run_id }.
 * Mengubah content_status ke 'Uploading' + mencatat worker_run_id,
 * worker_claimed_at, worker_last_seen (ISO sekarang). Hanya dari
 * 'Ready'/'Retry', atau dari 'Uploading' yang klaimnya basi
 * (> 60 menit tanpa kabar). Selain itu: {success:false,
 * error:'already_claimed'}.
 * (YouTubePublish.gs v17, definisi baris 290-313)
 */
function claimLargeUpload(payload) {
  var p = payload || {};
  var contentId = String(_pickField_(p, 'contentId', 'content_id') || '');
  var runId = String(_pickField_(p, 'runId', 'run_id') || '');
  if (!contentId) return { success: false, error: 'content_id wajib diisi.' };
  if (!runId) return { success: false, error: 'run_id wajib diisi.' };
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var currentStatus = String(row.content_status || '');
  var allowed = currentStatus === 'Ready' || currentStatus === 'Retry' ||
    (currentStatus === 'Uploading' && _largeUploadIsStale_(row));
  if (!allowed) return { success: false, error: 'already_claimed' };
  var now = new Date().toISOString();
  var res = DB_update(SHEET_NAMES.contents, contentId, 'content_id', {
    content_status: 'Uploading',
    worker_run_id: runId,
    worker_claimed_at: now,
    worker_last_seen: now,
    updated_at: now
  });
  if (!res.success) return { success: false, error: res.error || 'Gagal memperbarui konten.' };
  logActivity('claim_large_upload', contentId + ' <- ' + runId);
  return { success: true, content_id: contentId, status: 'Uploading' };
}

/**
 * markLargeUpload(payload) — dispatcher Vercel menandai video > 100 MB
 * sebagai antrean worker. payload: { content_id }.
 * Hanya mengubah large_upload=true; TIDAK mengubah content_status dan
 * TIDAK menaikkan publish_attempts. Hanya dari 'Ready'/'Retry'.
 * (YouTubePublish.gs v17, definisi baris 321-338)
 */
function markLargeUpload(payload) {
  var p = payload || {};
  var contentId = String(_pickField_(p, 'contentId', 'content_id') || '');
  if (!contentId) return { success: false, error: 'content_id wajib diisi.' };
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var currentStatus = String(row.content_status || '');
  if (currentStatus !== 'Ready' && currentStatus !== 'Retry') {
    return { success: false, error: 'Hanya konten Ready/Retry yang bisa ditandai large_upload.' };
  }
  var res = DB_update(SHEET_NAMES.contents, contentId, 'content_id', {
    large_upload: true,
    updated_at: new Date().toISOString()
  });
  if (!res.success) return { success: false, error: res.error || 'Gagal memperbarui konten.' };
  logActivity('mark_large_upload', contentId);
  return { success: true, content_id: contentId, large_upload: true };
}

/**
 * markUploadProgress(payload) — heartbeat + progres worker.
 * payload: { content_id, run_id, progress, error }.
 * Selalu memperbarui worker_last_seen (ISO sekarang). progress
 * (0-100) disimpan ke worker_progress bila dikirim; error disimpan
 * ke worker_error bila dikirim (string kosong mengosongkan).
 * TIDAK mengubah content_status.
 * (YouTubePublish.gs v17, definisi baris 349-375)
 */
function markUploadProgress(payload) {
  var p = payload || {};
  var contentId = String(_pickField_(p, 'contentId', 'content_id') || '');
  if (!contentId) return { success: false, error: 'content_id wajib diisi.' };
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var now = new Date().toISOString();
  var updates = { worker_last_seen: now, updated_at: now };
  var runId = String(_pickField_(p, 'runId', 'run_id') || '');
  if (runId) updates.worker_run_id = runId;
  if (p.progress !== undefined && p.progress !== null && p.progress !== '') {
    var progress = Number(p.progress);
    if (isNaN(progress)) return { success: false, error: 'progress harus angka 0-100.' };
    updates.worker_progress = Math.max(0, Math.min(100, progress));
  }
  if (p.error !== undefined && p.error !== null) updates.worker_error = String(p.error);
  var res = DB_update(SHEET_NAMES.contents, contentId, 'content_id', updates);
  if (!res.success) return { success: false, error: res.error || 'Gagal memperbarui konten.' };
  return { success: true, content_id: contentId, worker_progress: updates.worker_progress !== undefined ? updates.worker_progress : Number(row.worker_progress || 0) };
}

/* Config.gs v17 baris 136-138 */
function validateSecret(secret) {
  return secretsEqual_(String(secret || ''), getSecret_());
}
