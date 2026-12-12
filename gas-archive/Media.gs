/**
 * ============================================================================
 * Media.gs — DRAFT (bukan kode Apps Script asli Ferry)
 * ============================================================================
 * STATUS: DRAFT. BELUM DIVERIFIKASI LEWAT DEPLOY.
 *
 * File ini disusun HANYA dari ringkasan browser atas proyek Apps Script
 * asli "Contentplan". Saya TIDAK membaca kode asli verbatim, jadi file ini
 * HARUS dibandingkan baris-per-baris dengan Media.gs asli di editor
 * Apps Script SEBELUM ditempel. Bila ada perbedaan, KODE ASLI yang menang.
 *
 * TODO VERIFIKASI KONTRAK (penting):
 * Vercel mengirim GET ?api=bootstrap / oauth_tokens / due_posts, sedangkan
 * aksi doGet asli yang tercatat adalah get_full_vercel_bootstrap_data /
 * get_oauth_connections dst. Ringkasan browser TIDAK mencatat nama
 * parameter yang dipakai doGet asli (api? action?). Code.gs di draft ini
 * menerima KEDUA bentuk sebagai alias. JANGAN ubah kontrak Vercel tanpa
 * verifikasi terhadap doGet asli. Lihat README-DRAFT.md.
 *
 * PERUBAHAN HARDENED DIBANDING ASLI (menurut ringkasan):
 * - uploadAssetToDrive() TIDAK LAGI otomatis ANYONE_WITH_LINK. Default:
 *   file tetap privat (hanya pemilik). Berbagi publik HANYA bila payload
 *   secara eksplisit menyertakan sharePublic === true, dan kejadian itu
 *   dicatat di ACTIVITY_LOG.
 * - Tambah validasi jenis file (allowlist MIME di Config.gs) dan ukuran
 *   maksimal (MAX_MEDIA_BYTES). File yang tidak lolos ditolak dengan
 *   error yang jelas, bukan diunggah diam-diam.
 * - Nama folder aset dipertahankan: ContentPlan_Assets.
 *
 * ADAPTASI SAAT TEMPEL (berdasarkan Media.gs asli + header live Sheets
 * yang dicek 27 Nov 2026):
 * - Kolom live MEDIA_LIBRARY adalah media_id, brand_name, file_name,
 *   file_url, type, uploaded_at. Draf awal memakai file_id / mime_type
 *   sehingga baris yang disisipkan kehilangan id dan jenisnya.
 * - media_id asli adalah UUID baru (bukan ID file Drive), dan file_url
 *   asli memakai format thumbnail Drive agar langsung bisa dirender di
 *   tag <img> HTML. Keduanya dipertahankan di sini.
 * - addMediaLink() dan deleteMediaLink() asli dipertahankan sebagai alias
 *   (nama asli) di samping deleteMediaFile() draf.
 * - uploadAssetToDrive() juga menerima brandName (camelCase dari Vercel)
 *   dan awalan data-URL pada base64Data.
 * ============================================================================
 */

var MEDIA_FOLDER_NAME = 'ContentPlan_Assets';

function _getOrCreateMediaFolder_() {
  var folders = DriveApp.getFoldersByName(MEDIA_FOLDER_NAME);
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder(MEDIA_FOLDER_NAME);
}

function getMediaFiles(brandName) {
  var all = DB_getAll(SHEET_NAMES.mediaLibrary);
  if (brandName && brandName !== 'ALL') {
    return all.filter(function (m) { return String(m.brand_name) === String(brandName); });
  }
  return all;
}

/**
 * Upload aset dari base64.
 * payload: { fileName, mimeType, base64Data, brand_name | brandName, sharePublic }
 * sharePublic HARUS true secara eksplisit untuk berbagi publik; default privat.
 */
function uploadAssetToDrive(payload) {
  try {
    if (!payload || !payload.fileName || !payload.base64Data) {
      return { success: false, error: 'fileName dan base64Data wajib diisi.' };
    }
    var mimeType = String(payload.mimeType || payload.mime_type || 'application/octet-stream');
    if (ALLOWED_MEDIA_MIME_TYPES.indexOf(mimeType) === -1) {
      return { success: false, error: 'Jenis file tidak diizinkan: ' + mimeType + '.' };
    }
    var b64 = String(payload.base64Data);
    if (b64.indexOf(',') !== -1) b64 = b64.split(',').pop();
    var bytes = Utilities.base64Decode(b64);
    if (bytes.length > MAX_MEDIA_BYTES) {
      return {
        success: false,
        error: 'File terlalu besar (' + bytes.length + ' byte). Maksimal ' + MAX_MEDIA_BYTES + ' byte.'
      };
    }
    var folder = _getOrCreateMediaFolder_();
    var blob = Utilities.newBlob(bytes, mimeType, payload.fileName);
    var file = folder.createFile(blob);

    var sharePublic = payload.sharePublic === true;
    if (sharePublic) {
      file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
      logActivity('upload_media_public', 'File dibagikan publik atas permintaan eksplisit: ' + payload.fileName);
    } else {
      /* Default: privat. Jangan panggil setSharing sama sekali. */
      logActivity('upload_media', 'File diunggah (privat): ' + payload.fileName);
    }

    var fileId = file.getId();
    var mediaId = generateUUID();
    var fileUrl = 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w1000';
    var record = {
      media_id: mediaId,
      brand_name: payload.brand_name || payload.brandName || 'General',
      file_name: payload.fileName,
      file_url: fileUrl,
      type: mimeType.indexOf('video') === 0 ? 'Video' : 'Image',
      uploaded_at: new Date().toISOString()
    };
    var ins = DB_insert(SHEET_NAMES.mediaLibrary, record);
    if (!ins.success) return ins;
    return { success: true, file_id: fileId, media_id: mediaId, file_url: fileUrl, media: record };
  } catch (e) {
    console.error('uploadAssetToDrive error: ' + e.message);
    return { success: false, error: e.message };
  }
}

/* Nama asli: tambah tautan media eksternal (tanpa upload ke Drive). */
function addMediaLink(payload) {
  try {
    var record = {
      media_id: generateUUID(),
      brand_name: (payload && (payload.brand_name || payload.brandName)) || 'General',
      file_name: (payload && payload.file_name) || 'External Media',
      file_url: (payload && payload.file_url) || '',
      type: (payload && payload.type) || 'Image',
      uploaded_at: new Date().toISOString()
    };
    var res = DB_insert(SHEET_NAMES.mediaLibrary, record);
    if (!res.success) return res;
    logActivity('add_media_link', 'Added media link: ' + record.file_name);
    return { success: true, media: record };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

function deleteMediaFile(fileId) {
  try {
    if (!fileId) return { success: false, error: 'fileId wajib diisi.' };
    var row = DB_getById(SHEET_NAMES.mediaLibrary, fileId, 'media_id');
    if (!row) return { success: false, error: 'Metadata file tidak ditemukan.' };
    /* media_id adalah UUID baris, bukan ID file Drive; file Drive tidak
     * bisa dicari dari UUID ini, jadi hanya baris metadata yang dihapus
     * (sama seperti deleteMediaLink asli). */
    var res = DB_delete(SHEET_NAMES.mediaLibrary, fileId, 'media_id');
    if (!res.success) return res;
    logActivity('delete_media', 'File dihapus: ' + fileId);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/* Alias nama asli. */
function deleteMediaLink(id) {
  return deleteMediaFile(id);
}

/* ============================================================================
 * Opsi C — upload resumable langsung ke Google Drive (4 Des 2026, DRAFT).
 * Latar: body Vercel Functions maks 4,5 MB (efektif ~3,3 MB file asli)
 * sehingga video > ~3 MB tidak pernah sampai ke GAS; menaikkan
 * MAX_MEDIA_BYTES saja tidak memperbaiki apa pun. Jalur baru ini
 * melewati Vercel: browser PUT chunk langsung ke session URI Drive.
 *
 * Alur: initDriveUpload (buat placeholder + sesi resumable) ->
 * browser PUT chunk 8 MB ke uploadUrl (308 = lanjut) ->
 * finalizeDriveUpload (verifikasi file + tulis MEDIA_LIBRARY).
 * Token OAuth (ScriptApp.getOAuthToken()) HANYA dipakai server-side di
 * init; TIDAK PERNAH dikembalikan ke frontend — browser cukup memegang
 * session URI yang memang dirancang sebagai capability URL sekali pakai
 * untuk sesi itu. File dibuat privat (seperti uploadAssetToDrive):
 * TIDAK ada setSharing di sini.
 *
 * VERIFIKASI LIVE WAJIB sebelum pakai (lihat DEPLOY-NOTES.md):
 * - _getOrCreateMediaFolder_, DB_insert, DB_getAll, logActivity,
 *   SHEET_NAMES.mediaLibrary, ALLOWED_MEDIA_MIME_TYPES, MAX_MEDIA_BYTES
 *   harus sama persis dengan GAS live (draft repo bisa berbeda).
 * - Manifest Apps Script (appsscript.json) live harus memuat scope
 *   Drive (https://www.googleapis.com/auth/drive); tanpa itu
 *   getOAuthToken() menghasilkan token yang ditolak Drive API (403).
 * - Sesi resumable untuk file yang SUDAH ADA dibuka dengan PATCH
 *   (Drive API v3: update file). Bila live mengembalikan 404/405 pada
 *   PATCH, fallback: buat sesi POST baru tanpa fileId (lihat catatan
 *   di initDriveUpload) — JANGAN diam-diam mengubah tanpa uji.
 * ============================================================================ */

/* Ambil nilai field dari payload dengan toleransi camelCase/snake_case,
 * karena frontend mengirim camelCase (fileName) sedangkan GAS lain
 * memakai snake_case (file_name). */
function _pickField_(obj, camel, snake) {
  if (!obj) return '';
  if (obj[camel] !== undefined && obj[camel] !== null && obj[camel] !== '') return obj[camel];
  if (obj[snake] !== undefined && obj[snake] !== null && obj[snake] !== '') return obj[snake];
  return '';
}

/* POST JSON terotentikasi ke Google API dari GAS. Mengembalikan
 * { code, data } dengan data hasil JSON.parse (atau {} bila kosong). */
function _driveApiJson_(url, method, token, bodyObj) {
  var opts = {
    method: method,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json; charset=UTF-8'
    },
    muteHttpExceptions: true
  };
  if (bodyObj !== undefined && bodyObj !== null) opts.payload = JSON.stringify(bodyObj);
  var resp = UrlFetchApp.fetch(url, opts);
  var text = resp.getContentText() || '';
  var data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
  return { code: resp.getResponseCode(), data: data, text: text };
}

/**
 * initDriveUpload(payload) — payload: { fileName, mimeType, fileSize,
 * brandName? } (brandName tidak dipakai di init, hanya diteruskan ke
 * finalize oleh frontend). Mengembalikan:
 * { success: true, uploadUrl, fileId, fileName, fileSize }
 * Langkah: (1) validasi MIME + ukuran (<= MAX_MEDIA_BYTES, 35 MB);
 * (2) buat file placeholder (metadata saja) di folder ContentPlan_Assets
 * via Drive API files.create -> fileId; (3) buka sesi resumable untuk
 * file itu via PATCH /upload/drive/v3/files/{fileId}?uploadType=resumable
 * dengan header X-Upload-Content-Type / X-Upload-Content-Length ->
 * uploadUrl. (4) frontend PUT chunk ke uploadUrl (bukan via GAS).
 * Bila langkah (3) gagal, placeholder TIDAK dihapus otomatis — hapus
 * manual (atau via deleteMediaFile, yang mentrash file Drive) supaya
 * tidak menumpuk file kosong di folder aset.
 */
function initDriveUpload(payload) {
  try {
    var p = payload || {};
    var fileName = String(_pickField_(p, 'fileName', 'file_name') || '');
    var mimeType = String(_pickField_(p, 'mimeType', 'mime_type') || '');
    var fileSize = Number(_pickField_(p, 'fileSize', 'file_size'));
    if (!fileName) return { success: false, error: 'fileName wajib diisi.' };
    if (!mimeType) return { success: false, error: 'mimeType wajib diisi.' };
    if (ALLOWED_MEDIA_MIME_TYPES.indexOf(mimeType) === -1) {
      return { success: false, error: 'Jenis file tidak diizinkan: ' + mimeType + '.' };
    }
    if (!fileSize || !isFinite(fileSize) || fileSize <= 0) {
      return { success: false, error: 'fileSize wajib diisi dan lebih dari 0.' };
    }
    if (fileSize > MAX_MEDIA_BYTES) {
      return {
        success: false,
        error: 'File terlalu besar (' + fileSize + ' byte). Maksimal ' + MAX_MEDIA_BYTES + ' byte.'
      };
    }
    var token = ScriptApp.getOAuthToken();
    var folder = _getOrCreateMediaFolder_();
    /* (2) Placeholder metadata saja (tanpa konten) di folder aset. */
    var created = _driveApiJson_(
      'https://www.googleapis.com/drive/v3/files',
      'post', token,
      { name: fileName, mimeType: mimeType, parents: [folder.getId()] }
    );
    if (created.code !== 200 || !created.data.id) {
      var msg = (created.data && created.data.error && created.data.error.message)
        ? created.data.error.message : ('HTTP ' + created.code);
      return { success: false, error: 'Gagal membuat file placeholder di Drive: ' + msg };
    }
    var fileId = String(created.data.id);
    /* (3) Sesi resumable untuk file yang sudah ada = PATCH. Header
     * X-Upload-* WAJIB ada di permintaan pembuka sesi ini. */
    var sessionResp = UrlFetchApp.fetch(
      'https://www.googleapis.com/upload/drive/v3/files/' + encodeURIComponent(fileId) + '?uploadType=resumable',
      {
        method: 'patch',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(fileSize)
        },
        payload: JSON.stringify({ name: fileName, mimeType: mimeType }),
        muteHttpExceptions: true
      }
    );
    var sessionCode = sessionResp.getResponseCode();
    var headers = sessionResp.getHeaders() || {};
    var uploadUrl = headers.Location || headers.location || '';
    if (sessionCode !== 200 || !uploadUrl) {
      var bodyTxt = sessionResp.getContentText() || '';
      var errMsg = 'HTTP ' + sessionCode;
      try {
        var parsed = JSON.parse(bodyTxt);
        if (parsed && parsed.error && parsed.error.message) errMsg = parsed.error.message;
      } catch (e) { if (bodyTxt) errMsg = bodyTxt.slice(0, 200); }
      return {
        success: false,
        error: 'Gagal membuka sesi resumable Drive: ' + errMsg,
        fileId: fileId,
        note: 'Placeholder kosong ' + fileId + ' sudah dibuat di folder ContentPlan_Assets; hapus manual bila tidak dipakai.'
      };
    }
    logActivity('init_drive_upload', 'Sesi resumable dibuka: ' + fileName + ' (' + fileSize + ' byte, fileId ' + fileId + ')');
    return { success: true, uploadUrl: uploadUrl, fileId: fileId, fileName: fileName, fileSize: fileSize };
  } catch (e) {
    console.error('initDriveUpload error: ' + e.message);
    return { success: false, error: e.message };
  }
}

/**
 * finalizeDriveUpload(payload) — payload: { fileId, fileName?, mimeType?,
 * fileSize?, brandName? / brand_name? }. Mengembalikan:
 * { success: true, file_id, file_name, file_url, file_size, mime_type }
 * Langkah: (1) file harus ada di Drive dan ukurannya > 0 (placeholder
 * yang tidak pernah diisi chunk = gagal, JANGAN tulis baris);
 * (2) bila fileSize diharapkan dikirim, ukuran aktual harus sama —
 * bila beda, upload tidak lengkap; (3) idempotent: bila baris
 * MEDIA_LIBRARY untuk fileId sudah ada, kembalikan sukses tanpa
 * menulis baris kedua; (4) tulis baris MEDIA_LIBRARY memakai nama/
 * mime AKTUAL dari file Drive (bukan klaim frontend).
 */
function finalizeDriveUpload(payload) {
  try {
    var p = payload || {};
    var fileId = String(_pickField_(p, 'fileId', 'file_id') || '');
    if (!fileId) return { success: false, error: 'fileId wajib diisi.' };
    var expectedSize = Number(_pickField_(p, 'fileSize', 'file_size'));
    var brandName = String(_pickField_(p, 'brandName', 'brand_name') || '');
    var file;
    try {
      file = DriveApp.getFileById(fileId);
    } catch (e) {
      return { success: false, error: 'File tidak ditemukan di Drive: ' + fileId + '.' };
    }
    var actualSize = file.getSize();
    if (!actualSize || actualSize <= 0) {
      return { success: false, error: 'File di Drive masih kosong (0 byte) — chunk belum terkirim. fileId: ' + fileId };
    }
    if (expectedSize && isFinite(expectedSize) && expectedSize > 0 && actualSize !== expectedSize) {
      return {
        success: false,
        error: 'Ukuran file di Drive (' + actualSize + ' byte) tidak sama dengan yang diharapkan (' + expectedSize + ' byte) — upload belum lengkap. fileId: ' + fileId
      };
    }
    var existing = DB_getAll(SHEET_NAMES.mediaLibrary).filter(function (m) {
      return String(m.media_id) === String(fileId);
    });
    var fileUrl = 'https://drive.google.com/file/d/' + fileId + '/view';
    if (existing.length > 0) {
      return {
        success: true, file_id: fileId, file_name: file.getName(),
        file_url: fileUrl, file_size: actualSize, mime_type: file.getMimeType(),
        already_recorded: true
      };
    }
    var row = {
      media_id: fileId,
      file_name: file.getName(),
      type: file.getMimeType(),
      file_url: fileUrl,
      brand_name: brandName,
      uploaded_at: new Date().toISOString()
    };
    var ins = DB_insert(SHEET_NAMES.mediaLibrary, row);
    if (!ins.success) return { success: false, error: 'Gagal menulis MEDIA_LIBRARY: ' + (ins.error || '') };
    logActivity('upload_media_resumable', 'File diunggah via resumable (privat): ' + row.file_name + ' (' + actualSize + ' byte)');
    return {
      success: true, file_id: fileId, file_name: row.file_name,
      file_url: fileUrl, file_size: actualSize, mime_type: row.type
    };
  } catch (e) {
    console.error('finalizeDriveUpload error: ' + e.message);
    return { success: false, error: e.message };
  }
}
