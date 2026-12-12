/**
 * YouTubePublish.gs — Publikasi video YouTube dari Contentplan.
 *
 * Fitur:
 * - Upload video ke YouTube (resumable, chunked) untuk file > 25MB
 *   via Drive (tanpa melewati Vercel).
 * - Antrian upload besar (large upload queue) dengan status
 *   large_ready / large_pending / large_uploading / large_completed.
 * - Status publikasi YouTube per konten (published / failed / dll).
 *
 * Kolom CONTENTS yang dipakai:
 * - youtube_status, youtube_video_id, youtube_video_url,
 *   youtube_published_at, youtube_error
 * - youtube_conn_id (opsional — pilih channel YouTube tertentu)
 * - large_status, large_upload_session_uri, large_part_size_mb,
 *   large_uploaded_bytes, large_chunk_index, large_total_chunks,
 *   large_queue_position, large_error
 */
var YOUTUBE_PUBLISH_COLUMNS = [
  'youtube_status',
  'youtube_video_id',
  'youtube_video_url',
  'youtube_published_at',
  'youtube_error',
  'youtube_conn_id'
];

var LARGE_UPLOAD_COLUMNS = [
  'large_status',
  'large_upload_session_uri',
  'large_part_size_mb',
  'large_uploaded_bytes',
  'large_chunk_index',
  'large_total_chunks',
  'large_queue_position',
  'large_error'
];

/**
 * getYouTubePublishStatus(contentId) — status publikasi YouTube
 * sebuah konten. Mengembalikan { youtube_status, youtube_video_id,
 * youtube_video_url, youtube_published_at, youtube_error }.
 */
function getYouTubePublishStatus(contentId) {
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  return {
    success: true,
    youtube_status: row.youtube_status || '',
    youtube_video_id: row.youtube_video_id || '',
    youtube_video_url: row.youtube_video_url || '',
    youtube_published_at: row.youtube_published_at || '',
    youtube_error: row.youtube_error || ''
  };
}

/** markYouTubeAsPublished(contentId, videoId, videoUrl) — tandai konten sudah terbit di YouTube. */
function markYouTubeAsPublished(contentId, videoId, videoUrl) {
  var updates = {
    youtube_status: 'published',
    youtube_video_id: videoId || '',
    youtube_video_url: videoUrl || '',
    youtube_published_at: new Date(),
    youtube_error: ''
  };
  var ok = DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates);
  if (!ok) return { success: false, error: 'Konten tidak ditemukan.' };
  return { success: true };
}

/** markYouTubePublishFailed(contentId, errorMsg) — tandai publikasi YouTube gagal. */
function markYouTubePublishFailed(contentId, errorMsg) {
  var updates = {
    youtube_status: 'failed',
    youtube_error: String(errorMsg || 'Gagal mempublikasikan ke YouTube.')
  };
  var ok = DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates);
  if (!ok) return { success: false, error: 'Konten tidak ditemukan.' };
  return { success: true };
}

/**
 * publishToYouTube(contentId, opts) — upload + publish video ke YouTube.
 * opts: { title, description, privacyStatus, categoryId, publishAt,
 *         youtube_conn_id, fileId, mimeType }.
 * Alur: ambil baris CONTENTS → ambil token via getYouTubeAccessToken →
 * mulai resumable session → upload chunk 8MB → tandai published.
 * Retry 3x per chunk (delay 2s/4s). Mengembalikan
 * { success, video_id, video_url } atau { success: false, error }.
 */
function publishToYouTube(contentId, opts) {
  opts = opts || {};
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brandName = row.brand || '';
  var tokRes = getYouTubeAccessToken(brandName, contentId, opts.youtube_conn_id || row.youtube_conn_id || '');
  if (!tokRes.success) return tokRes;
  var accessToken = tokRes.access_token;
  var fileId = opts.fileId || row.drive_file_id || row.file_id || '';
  if (!fileId) return { success: false, error: 'File video tidak ditemukan (drive_file_id kosong).' };
  var file = DriveApp.getFileById(fileId);
  var blob = file.getBlob();
  var fileSize = blob.getBytes().length;
  var mimeType = opts.mimeType || blob.getContentType() || 'video/mp4';
  var title = opts.title || row.title || 'Untitled';
  var description = opts.description || row.caption || '';
  var privacyStatus = opts.privacyStatus || row.youtube_privacy || 'public';
  var categoryId = opts.categoryId || '22';
  var publishAt = opts.publishAt || row.youtube_publish_at || '';
  if (privacyStatus === 'private' && publishAt) privacyStatus = 'private';
  var metadata = {
    snippet: {
      title: title,
      description: description,
      categoryId: categoryId
    },
    status: {
      privacyStatus: privacyStatus
    }
  };
  if (publishAt) metadata.status.publishAt = publishAt;
  var initResp = UrlFetchApp.fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + accessToken, 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(fileSize) },
    payload: JSON.stringify(metadata),
    muteHttpExceptions: true
  });
  if (initResp.getResponseCode() !== 200) {
    var errText = initResp.getContentText();
    markYouTubePublishFailed(contentId, 'Gagal memulai upload YouTube: ' + errText);
    return { success: false, error: 'Gagal memulai upload YouTube: ' + errText };
  }
  var sessionUri = initResp.getHeaders()['Location'] || initResp.getHeaders()['location'] || '';
  if (!sessionUri) {
    markYouTubePublishFailed(contentId, 'YouTube tidak mengembalikan session upload.');
    return { success: false, error: 'YouTube tidak mengembalikan session upload.' };
  }
  var chunkSize = 8 * 1024 * 1024;
  var offset = 0;
  var videoId = '';
  while (offset < fileSize) {
    var end = Math.min(offset + chunkSize, fileSize);
    var chunk = blob.getBytes().slice(offset, end);
    var okChunk = false;
    for (var attempt = 0; attempt < 3; attempt++) {
      var putResp = UrlFetchApp.fetch(sessionUri, {
        method: 'put',
        contentType: mimeType,
        headers: { Authorization: 'Bearer ' + accessToken, 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + fileSize },
        payload: chunk,
        muteHttpExceptions: true
      });
      var code = putResp.getResponseCode();
      if (code === 200 || code === 201) {
        var done = JSON.parse(putResp.getContentText());
        videoId = done.id || '';
        okChunk = true;
        break;
      } else if (code === 308) {
        okChunk = true;
        break;
      } else {
        Utilities.sleep(attempt === 0 ? 2000 : 4000);
      }
    }
    if (!okChunk) {
      markYouTubePublishFailed(contentId, 'Upload chunk gagal pada offset ' + offset + '.');
      return { success: false, error: 'Upload chunk gagal pada offset ' + offset + '.' };
    }
    offset = end;
  }
  if (!videoId) {
    markYouTubePublishFailed(contentId, 'YouTube tidak mengembalikan video id.');
    return { success: false, error: 'YouTube tidak mengembalikan video id.' };
  }
  var videoUrl = 'https://www.youtube.com/watch?v=' + videoId;
  markYouTubeAsPublished(contentId, videoId, videoUrl);
  return { success: true, video_id: videoId, video_url: videoUrl };
}

/** publishToYouTubeSimple(contentId, opts) — wrapper publishToYouTube; tandai published/failed. */
function publishToYouTubeSimple(contentId, opts) {
  var res = publishToYouTube(contentId, opts || {});
  if (res.success) return { success: true, video_id: res.video_id, video_url: res.video_url };
  return { success: false, error: res.error || 'Gagal mempublikasikan ke YouTube.' };
}

/**
 * queueLargeYouTubeUpload(contentId) — antrekan upload video besar (> 25 MB).
 * Validasi ukuran, mulai resumable session, simpan session URI + kolom
 * large_* ke CONTENTS. Mengembalikan { success, session_uri } atau
 * { success: false, error }.
 */
function queueLargeYouTubeUpload(contentId) {
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brandName = row.brand || '';
  var tokRes = getYouTubeAccessToken(brandName, contentId, row.youtube_conn_id || '');
  if (!tokRes.success) return tokRes;
  var accessToken = tokRes.access_token;
  var fileId = row.drive_file_id || row.file_id || '';
  if (!fileId) return { success: false, error: 'File video tidak ditemukan (drive_file_id kosong).' };
  var file = DriveApp.getFileById(fileId);
  var blob = file.getBlob();
  var fileSize = blob.getBytes().length;
  var sizeMb = fileSize / (1024 * 1024);
  if (sizeMb <= 25) {
    return { success: false, error: 'File hanya ' + sizeMb.toFixed(1) + ' MB — gunakan publishToYouTube biasa.' };
  }
  var mimeType = blob.getContentType() || 'video/mp4';
  var title = row.title || 'Untitled';
  var description = row.caption || '';
  var privacyStatus = row.youtube_privacy || 'public';
  var categoryId = '22';
  var metadata = {
    snippet: { title: title, description: description, categoryId: categoryId },
    status: { privacyStatus: privacyStatus }
  };
  var initResp = UrlFetchApp.fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + accessToken, 'X-Upload-Content-Type': mimeType, 'X-Upload-Content-Length': String(fileSize) },
    payload: JSON.stringify(metadata),
    muteHttpExceptions: true
  });
  if (initResp.getResponseCode() !== 200) {
    return { success: false, error: 'Gagal memulai upload YouTube: ' + initResp.getContentText() };
  }
  var sessionUri = initResp.getHeaders()['Location'] || initResp.getHeaders()['location'] || '';
  if (!sessionUri) return { success: false, error: 'YouTube tidak mengembalikan session upload.' };
  var updates = {
    large_status: 'large_ready',
    large_upload_session_uri: sessionUri,
    large_part_size_mb: 8,
    large_uploaded_bytes: 0,
    large_chunk_index: 0,
    large_total_chunks: Math.ceil(fileSize / (8 * 1024 * 1024)),
    large_queue_position: 0,
    large_error: ''
  };
  var ok = DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates);
  if (!ok) return { success: false, error: 'Konten tidak ditemukan.' };
  return { success: true, session_uri: sessionUri };
}

/**
 * getLargeUploadQueue(brand, limit) — antrean upload besar.
 * Mengembalikan item { content_id, brand, title, file_name,
 * drive_file_id, file_size_mb, large_status, large_upload_session_uri,
 * large_part_size_mb, large_uploaded_bytes, large_chunk_index,
 * large_total_chunks, large_queue_position }.
 */
function getLargeUploadQueue(brand, limit) {
  limit = limit || 10;
  var rows = DB_getAll(SHEET_NAMES.contents) || [];
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var st = String(r.large_status || '');
    if (st !== 'large_ready' && st !== 'large_pending') continue;
    if (brand && String(r.brand || '') !== String(brand)) continue;
    out.push({
      content_id: r.content_id || '',
      brand: r.brand || '',
      title: r.title || '',
      file_name: r.file_name || '',
      drive_file_id: r.drive_file_id || '',
      file_size_mb: r.file_size_mb || '',
      large_status: st,
      large_upload_session_uri: r.large_upload_session_uri || '',
      large_part_size_mb: r.large_part_size_mb || '',
      large_uploaded_bytes: r.large_uploaded_bytes || '',
      large_chunk_index: r.large_chunk_index || '',
      large_total_chunks: r.large_total_chunks || '',
      large_queue_position: r.large_queue_position || ''
    });
  }
  out.sort(function (a, b) {
    var pa = (a.large_queue_position === '' ? 999999 : Number(a.large_queue_position));
    var pb = (b.large_queue_position === '' ? 999999 : Number(b.large_queue_position));
    return pa - pb;
  });
  return { success: true, queue: out.slice(0, limit) };
}

/**
 * uploadYouTubeVideoChunked(contentId, chunkIndex) — upload satu chunk
 * video besar ke YouTube (8 MB per chunk). Mengembalikan
 * { success, uploaded_bytes, next_chunk_index, done } atau
 * { success: false, error }.
 */
function uploadYouTubeVideoChunked(contentId, chunkIndex) {
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  var brandName = row.brand || '';
  var tokRes = getYouTubeAccessToken(brandName, contentId, row.youtube_conn_id || '');
  if (!tokRes.success) return tokRes;
  var accessToken = tokRes.access_token;
  var fileId = row.drive_file_id || row.file_id || '';
  if (!fileId) return { success: false, error: 'File video tidak ditemukan (drive_file_id kosong).' };
  var sessionUri = row.large_upload_session_uri || '';
  if (!sessionUri) return { success: false, error: 'Session upload besar belum dibuat — jalankan queueLargeYouTubeUpload dulu.' };
  var file = DriveApp.getFileById(fileId);
  var blob = file.getBlob();
  var bytes = blob.getBytes();
  var fileSize = bytes.length;
  var partSize = (Number(row.large_part_size_mb) || 8) * 1024 * 1024;
  var idx = (chunkIndex === undefined || chunkIndex === null) ? (Number(row.large_chunk_index) || 0) : Number(chunkIndex);
  var offset = idx * partSize;
  if (offset >= fileSize) return { success: false, error: 'Chunk index di luar ukuran file.' };
  var end = Math.min(offset + partSize, fileSize);
  var chunk = bytes.slice(offset, end);
  var mimeType = blob.getContentType() || 'video/mp4';
  var putResp = UrlFetchApp.fetch(sessionUri, {
    method: 'put',
    contentType: mimeType,
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + fileSize },
    payload: chunk,
    muteHttpExceptions: true
  });
  var code = putResp.getResponseCode();
  if (code === 200 || code === 201) {
    var done = JSON.parse(putResp.getContentText());
    var videoId = done.id || '';
    var videoUrl = videoId ? ('https://www.youtube.com/watch?v=' + videoId) : '';
    var updates = {
      large_status: 'large_completed',
      large_uploaded_bytes: end,
      large_chunk_index: idx + 1,
      large_error: ''
    };
    DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates);
    if (videoId) markYouTubeAsPublished(contentId, videoId, videoUrl);
    return { success: true, uploaded_bytes: end, next_chunk_index: idx + 1, done: true, video_id: videoId, video_url: videoUrl };
  } else if (code === 308) {
    var updates2 = {
      large_status: 'large_uploading',
      large_uploaded_bytes: end,
      large_chunk_index: idx + 1,
      large_error: ''
    };
    DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates2);
    return { success: true, uploaded_bytes: end, next_chunk_index: idx + 1, done: false };
  } else {
    var updates3 = {
      large_status: 'large_pending',
      large_error: 'Chunk gagal: HTTP ' + code + ' ' + putResp.getContentText()
    };
    DB_updateById(SHEET_NAMES.contents, contentId, 'content_id', updates3);
    return { success: false, error: 'Chunk gagal: HTTP ' + code + ' ' + putResp.getContentText() };
  }
}

/**
 * processLargeUploadQueue(limit) — proses antrean upload besar.
 * Ambil hingga `limit` item (default 3), lanjutkan upload chunk
 * berikutnya untuk tiap item; bila chunk gagal, tandai large_pending
 * dan lanjut ke item berikut. Mengembalikan { success, processed }.
 */
function processLargeUploadQueue(limit) {
  limit = limit || 3;
  var q = getLargeUploadQueue('', limit);
  if (!q.success) return q;
  var processed = 0;
  for (var i = 0; i < q.queue.length; i++) {
    var item = q.queue[i];
    var res = uploadYouTubeVideoChunked(item.content_id);
    if (res.success) {
      processed++;
    } else {
      var updates = {
        large_status: 'large_pending',
        large_error: String(res.error || 'Gagal memproses antrean upload besar.')
      };
      DB_updateById(SHEET_NAMES.contents, item.content_id, 'content_id', updates);
    }
  }
  return { success: true, processed: processed };
}

/** getLargeUploadStatus(contentId) — status upload besar sebuah konten. */
function getLargeUploadStatus(contentId) {
  var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!row) return { success: false, error: 'Konten tidak ditemukan.' };
  return {
    success: true,
    large_status: row.large_status || '',
    large_upload_session_uri: row.large_upload_session_uri || '',
    large_part_size_mb: row.large_part_size_mb || '',
    large_uploaded_bytes: row.large_uploaded_bytes || '',
    large_chunk_index: row.large_chunk_index || '',
    large_total_chunks: row.large_total_chunks || '',
    large_queue_position: row.large_queue_position || '',
    large_error: row.large_error || ''
  };
}

/**
 * getYouTubeAccessToken(brandName, contentId, youtubeConnId) — ambil
 * access_token YouTube untuk sebuah brand.
 * Resolusi channel:
 *  1) youtubeConnId eksplisit (dari opts / kolom CONTENTS);
 *  2) contentId → baris CONTENTS → kolom youtube_conn_id;
 *  3) tanpa connId → token legacy _readToken_(brand, 'youtube', '').
 * Bila connId diminta tetapi tidak dikenal, GAGAL — tidak ada
 * fallback ke token channel lain.
 */
function getYouTubeAccessToken(brandName, contentId, youtubeConnId) {
  var connId = youtubeConnId || '';
  if (!connId && contentId) {
    var row = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
    if (row) connId = row.youtube_conn_id || '';
  }
  var platformUserId = '';
  if (connId) {
    var conn = DB_getById(SHEET_NAMES.oauthConnections, connId, 'conn_id');
    if (!conn) return { success: false, error: 'youtube_conn_id tidak dikenal: ' + connId };
    platformUserId = conn.platform_user_id || '';
  }
  var tok = _readToken_(brandName, 'youtube', platformUserId) || {};
  if (!tok.access_token) {
    return { success: false, error: 'Token YouTube tidak ditemukan untuk brand ' + brandName + '.' };
  }
  return {
    success: true,
    access_token: tok.access_token || '',
    expires_at: tok.expires_at || '',
    platform_user_id: tok.platform_user_id || ''
  };
}

/**
 * setupYouTubePublishColumns() — jalankan SEKALI di editor Apps Script
 * setelah deploy. Menambahkan kolom YouTubePublish DAN kolom large-video
 * worker yang belum ada ke baris header CONTENTS (baris 1); tidak pernah
 * mengubah urutan kolom yang sudah ada; aman diulang. Mengembalikan
 * {success:true, added:[...], already_present:[...]}.
 */
function setupYouTubePublishColumns() {
  var sh = getSheet(SHEET_NAMES.contents);
  if (!sh) return { success: false, error: 'Tab CONTENTS tidak ditemukan.' };
  var lastCol = sh.getLastColumn();
  if (lastCol === 0) {
    return { success: false, error: 'Tab CONTENTS masih kosong — jalankan setupContentPlan() dulu.' };
  }
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h).trim();
  });
  var added = [];
  var alreadyPresent = [];
  YOUTUBE_PUBLISH_COLUMNS.concat(LARGE_UPLOAD_COLUMNS).forEach(function (col) {
    if (headers.indexOf(col) !== -1) alreadyPresent.push(col);
    else added.push(col);
  });
  if (added.length > 0) {
    sh.getRange(1, lastCol + 1, 1, added.length).setValues([added]);
  }
  return { success: true, added: added, already_present: alreadyPresent };
}

