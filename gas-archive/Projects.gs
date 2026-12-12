/**
 * ============================================================================
 * Projects.gs — Projects Kanban + approval workflow (Skala 3.4, P1)
 * ContentPlanz — DRAFT REPO, belum di-deploy ke Apps Script live.
 * JANGAN tempel file ini apa adanya tanpa membaca live Code.gs / Config.gs /
 * Database.gs verbatim dulu (lihat skill gas_live_deploy_verification):
 * - File ini HANYA memakai helper live yang sudah ada di draft repo:
 *   DB_getAll / DB_insert / DB_update / DB_delete / DB_getById (Database.gs),
 *   generateUUID (Database.gs), getSheet / ensureSheetExists (Config.gs),
 *   SHEET_NAMES (Config.gs, dengan fallback nama tab harfiah).
 * - Nama tab baru PROJECT_TASKS dan PROJECT_COMMENTS tidak bentrok dengan
 *   17 tab yang dibuat setupContentPlan() (SETTINGS, ACCOUNTS, CONTENTS,
 *   CONTENT_METRICS, ACCOUNT_METRICS, CAMPAIGNS, MEDIA_LIBRARY, IMPORT_LOG,
 *   ACTIVITY_LOG, NOTIFICATIONS, SCHEDULE_SLOTS, BRAND_CONTEXT,
 *   OAUTH_CONNECTIONS, UNIFIED_INBOX, USERS, SESSIONS, FEED_LAYOUT)
 *   maupun Sheet1. Header didefinisikan di file ini sendiri supaya tidak
 *   bergantung pada SHEET_HEADERS live.
 * - TIDAK ADA token/secret/password di file ini. Daftar user yang
 *   dikembalikan getProjects HANYA username + role (tanpa password_hash
 *   dan salt dari tab USERS).
 *
 * MODEL DATA
 * PROJECT_TASKS:
 *   task_id, brand_name, title, description, image_url, assignee,
 *   status (Draft | In Review | Scheduled),
 *   approval_status (none | pending | approved | changes_requested),
 *   due_date (YYYY-MM-DD), linked_content_ids (JSON array content_id),
 *   created_by, created_at, updated_at
 * PROJECT_COMMENTS:
 *   comment_id, task_id, author, comment_text,
 *   comment_type (comment | review), created_at
 *
 * ATURAN ALUR (Skala 3.4):
 * - submitForApproval: Draft/In Review -> In Review + approval pending.
 * - approveTask: hanya bila approval pending -> approved + Scheduled.
 * - requestChanges: hanya bila approval pending + komentar wajib ->
 *   changes_requested + kembali ke In Review.
 * - linkPost: menautkan content_id dari CONTENTS; bila posting itu
 *   sudah terjadwal (scheduled_date terisi), task OTOMATIS pindah ke
 *   kolom Scheduled (postingan terjadwal otomatis masuk Scheduled).
 *
 * ROUTE Code.gs doPost (CATATAN DEPLOY — tempel ke routePostAction_ live,
 * setelah membaca live routePostAction_ verbatim; JANGAN edit Code.gs repo
 * di sini karena repo Code.gs sendiri masih DRAFT vs live):
 *
 *   case 'get_projects': return getProjects(body.brand || body.brand_name || '');
 *   case 'create_task': return createTask(body.payload || body);
 *   case 'update_task': return updateTask(body.taskId || body.task_id || '', body.payload || body.updates || {});
 *   case 'move_task': return moveTask(body.taskId || body.task_id || '', body.status || '');
 *   case 'link_post': return linkPost(body.taskId || body.task_id || '', body.contentId || body.content_id || '');
 *   case 'unlink_post': return unlinkPost(body.taskId || body.task_id || '', body.contentId || body.content_id || '');
 *   case 'submit_for_approval': return submitForApproval(body.taskId || body.task_id || '');
 *   case 'approve_task': return approveTask(body.taskId || body.task_id || '', body.comment || '', body.reviewer || '');
 *   case 'request_changes': return requestChanges(body.taskId || body.task_id || '', body.comment || '', body.reviewer || '');
 *   case 'add_comment': return addComment(body.taskId || body.task_id || '', body.author || '', body.commentText || body.comment_text || '', body.commentType || body.comment_type || 'comment');
 *   case 'delete_task': return deleteTask(body.taskId || body.task_id || '');
 *
 * SETUP SEKALI (jalankan sekali di editor Apps Script setelah file ini
 * ditambahkan ke proyek live): setupProjectsTabs()
 * ============================================================================
 */

/* ------------------------------ nama tab & header ------------------------------ */

var PROJECT_TASKS_SHEET = 'PROJECT_TASKS';
var PROJECT_COMMENTS_SHEET = 'PROJECT_COMMENTS';

var PROJECT_TASK_HEADERS = [
  'task_id', 'brand_name', 'title', 'description', 'image_url', 'assignee',
  'status', 'approval_status', 'due_date', 'linked_content_ids',
  'created_by', 'created_at', 'updated_at'
];

var PROJECT_COMMENT_HEADERS = [
  'comment_id', 'task_id', 'author', 'comment_text', 'comment_type', 'created_at'
];

var PROJECT_STATUSES = [ 'Draft', 'In Review', 'Scheduled' ];
var PROJECT_APPROVAL_STATUSES = [ 'none', 'pending', 'approved', 'changes_requested' ];

/* ------------------------------ setup ------------------------------ */

/* Idempotent: membuat kedua tab bila belum ada, menulis header hanya bila
 * tab masih kosong. TIDAK pernah menimpa data yang sudah ada. */
function setupProjectsTabs() {
  var tasks = _projectEnsureSheet_(PROJECT_TASKS_SHEET, PROJECT_TASK_HEADERS);
  var comments = _projectEnsureSheet_(PROJECT_COMMENTS_SHEET, PROJECT_COMMENT_HEADERS);
  /* Daftarkan header ke SHEET_HEADERS live bila ada, supaya
   * getSheetHeaders_() mengenal kedua tab ini juga. */
  try {
    if (typeof SHEET_HEADERS !== 'undefined' && SHEET_HEADERS) {
      SHEET_HEADERS[PROJECT_TASKS_SHEET] = PROJECT_TASK_HEADERS;
      SHEET_HEADERS[PROJECT_COMMENTS_SHEET] = PROJECT_COMMENT_HEADERS;
    }
  } catch (ignore) { /* bukan kegagalan setup */ }
  return {
    success: true,
    message: 'Tab Projects siap.',
    tasks: !!tasks,
    comments: !!comments
  };
}

function _projectEnsureSheet_(name, headers) {
  try {
    if (typeof ensureSheetExists === 'function') return ensureSheetExists(name, headers);
  } catch (ignore) { /* jatuh ke jalur manual di bawah */ }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
  }
  return sh;
}

/* ------------------------------ helper internal ------------------------------ */

function _projectContentsSheet_() {
  try {
    if (typeof SHEET_NAMES !== 'undefined' && SHEET_NAMES && SHEET_NAMES.contents) return SHEET_NAMES.contents;
  } catch (ignore) { /* pakai fallback */ }
  return 'CONTENTS';
}

function _projectUsersSheet_() {
  try {
    if (typeof SHEET_NAMES !== 'undefined' && SHEET_NAMES && SHEET_NAMES.users) return SHEET_NAMES.users;
  } catch (ignore) { /* pakai fallback */ }
  return 'USERS';
}

function _projectNow_() {
  return new Date().toISOString();
}

function _projectParseLinks_(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    var parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch (e) {
    return String(raw).split(',').map(function (s) { return s.trim(); }).filter(function (s) { return !!s; });
  }
}

function _projectTaskToApi_(row) {
  if (!row) return null;
  return {
    task_id: String(row.task_id || ''),
    brand_name: String(row.brand_name || ''),
    title: String(row.title || ''),
    description: String(row.description || ''),
    image_url: String(row.image_url || ''),
    assignee: String(row.assignee || ''),
    status: PROJECT_STATUSES.indexOf(String(row.status || '')) !== -1 ? String(row.status) : 'Draft',
    approval_status: PROJECT_APPROVAL_STATUSES.indexOf(String(row.approval_status || '')) !== -1
      ? String(row.approval_status) : 'none',
    due_date: String(row.due_date || '').slice(0, 10),
    linked_content_ids: _projectParseLinks_(row.linked_content_ids),
    created_by: String(row.created_by || ''),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || '')
  };
}

function _projectCommentToApi_(row) {
  if (!row) return null;
  return {
    comment_id: String(row.comment_id || ''),
    task_id: String(row.task_id || ''),
    author: String(row.author || ''),
    comment_text: String(row.comment_text || ''),
    comment_type: String(row.comment_type || 'comment'),
    created_at: String(row.created_at || '')
  };
}

function _projectAddComment_(taskId, author, text, type) {
  var res = DB_insert(PROJECT_COMMENTS_SHEET, {
    comment_id: generateUUID(),
    task_id: taskId,
    author: author || '',
    comment_text: text || '',
    comment_type: type === 'review' ? 'review' : 'comment',
    created_at: _projectNow_()
  });
  return res;
}

/* ------------------------------ baca ------------------------------ */

/* Satu panggilan untuk frontend: tasks (+ komentar) + daftar user
 * (assignee; username + role saja, tanpa hash/salt) + daftar postingan
 * terjadwal yang bisa ditautkan (ringkas: id, judul, tanggal, jam). */
function getProjects(brand) {
  var tasks = DB_getAll(PROJECT_TASKS_SHEET).map(_projectTaskToApi_).filter(function (t) { return !!t; });
  if (brand && brand !== 'ALL') {
    tasks = tasks.filter(function (t) { return String(t.brand_name) === String(brand); });
  }
  tasks.sort(function (a, b) { return String(b.created_at).localeCompare(String(a.created_at)); });
  var comments = DB_getAll(PROJECT_COMMENTS_SHEET).map(_projectCommentToApi_).filter(function (c) { return !!c; });
  comments.sort(function (a, b) { return String(a.created_at).localeCompare(String(b.created_at)); });
  var users = [];
  try {
    users = DB_getAll(_projectUsersSheet_()).map(function (u) {
      return { username: String(u.username || ''), role: String(u.role || '') };
    }).filter(function (u) { return !!u.username; });
  } catch (e) {
    users = [];
  }
  var linkablePosts = [];
  try {
    linkablePosts = DB_getAll(_projectContentsSheet_())
      .filter(function (c) { return String(c.scheduled_date || '') !== ''; })
      .map(function (c) {
        return {
          content_id: String(c.content_id || ''),
          brand_name: String(c.brand_name || ''),
          content_title: String(c.content_title || ''),
          platform: String(c.platform || ''),
          scheduled_date: String(c.scheduled_date || '').slice(0, 10),
          scheduled_time: String(c.scheduled_time || ''),
          content_status: String(c.content_status || '')
        };
      });
    if (brand && brand !== 'ALL') {
      linkablePosts = linkablePosts.filter(function (c) { return String(c.brand_name) === String(brand); });
    }
  } catch (e) {
    linkablePosts = [];
  }
  return { success: true, tasks: tasks, comments: comments, users: users, linkablePosts: linkablePosts };
}

/* ----------------------------- tulis task ------------------------------- */

function createTask(payload) {
  var p = payload || {};
  var title = String(p.title || '').trim();
  if (!title) return { success: false, error: 'Judul task wajib diisi.' };
  var status = String(p.status || 'Draft');
  if (PROJECT_STATUSES.indexOf(status) === -1) status = 'Draft';
  var now = _projectNow_();
  var task = {
    task_id: generateUUID(),
    brand_name: String(p.brand_name || p.brand || ''),
    title: title,
    description: String(p.description || ''),
    image_url: String(p.image_url || ''),
    assignee: String(p.assignee || ''),
    status: status,
    approval_status: 'none',
    due_date: String(p.due_date || '').slice(0, 10),
    linked_content_ids: JSON.stringify(_projectParseLinks_(p.linked_content_ids || p.linkedContentIds || [])),
    created_by: String(p.created_by || p.createdBy || ''),
    created_at: now,
    updated_at: now
  };
  var res = DB_insert(PROJECT_TASKS_SHEET, task);
  if (!res.success) return res;
  return { success: true, task: _projectTaskToApi_(task) };
}

var PROJECT_TASK_EDITABLE_FIELDS = [
  'brand_name', 'title', 'description', 'image_url', 'assignee', 'due_date'
];

function updateTask(taskId, updates) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  var existing = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!existing) return { success: false, error: 'Task tidak ditemukan.' };
  var patch = { updated_at: _projectNow_() };
  PROJECT_TASK_EDITABLE_FIELDS.forEach(function (f) {
    if (updates && updates[f] !== undefined) patch[f] = updates[f];
  });
  if (patch.title !== undefined && !String(patch.title).trim()) {
    return { success: false, error: 'Judul task tidak boleh kosong.' };
  }
  if (patch.due_date !== undefined) patch.due_date = String(patch.due_date || '').slice(0, 10);
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', patch);
  if (!res.success) return res;
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

function moveTask(taskId, status) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  if (PROJECT_STATUSES.indexOf(status) === -1) {
    return { success: false, error: 'Status tidak dikenal: ' + status };
  }
  var existing = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!existing) return { success: false, error: 'Task tidak ditemukan.' };
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', {
    status: status, updated_at: _projectNow_()
  });
  if (!res.success) return res;
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

/* ------------------------------ tautan postingan ------------------------------ */

/* Menautkan postingan ke task. Bila postingan sudah terjadwal
 * (scheduled_date terisi), task OTOMATIS pindah ke kolom Scheduled. */
function linkPost(taskId, contentId) {
  if (!taskId || !contentId) return { success: false, error: 'taskId dan contentId wajib diisi.' };
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  var post = null;
  try { post = DB_getById(_projectContentsSheet_(), contentId, 'content_id'); } catch (e) { post = null; }
  if (!post) return { success: false, error: 'Postingan tidak ditemukan di CONTENTS.' };
  var links = _projectParseLinks_(task.linked_content_ids);
  if (links.indexOf(String(contentId)) === -1) links.push(String(contentId));
  var patch = { linked_content_ids: JSON.stringify(links), updated_at: _projectNow_() };
  if (String(post.scheduled_date || '') !== '') patch.status = 'Scheduled';
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', patch);
  if (!res.success) return res;
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh), autoScheduled: !!patch.status };
}

function unlinkPost(taskId, contentId) {
  if (!taskId || !contentId) return { success: false, error: 'taskId dan contentId wajib diisi.' };
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  var links = _projectParseLinks_(task.linked_content_ids)
    .filter(function (id) { return id !== String(contentId); });
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', {
    linked_content_ids: JSON.stringify(links), updated_at: _projectNow_()
  });
  if (!res.success) return res;
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

/* ------------------------------ approval ------------------------------ */

function submitForApproval(taskId) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  if (String(task.status) === 'Scheduled') {
    return { success: false, error: 'Task sudah di kolom Scheduled.' };
  }
  if (String(task.approval_status) === 'pending') {
    return { success: false, error: 'Task sudah menunggu approval.' };
  }
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', {
    status: 'In Review', approval_status: 'pending', updated_at: _projectNow_()
  });
  if (!res.success) return res;
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

function approveTask(taskId, comment, reviewer) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  if (String(task.approval_status) !== 'pending') {
    return { success: false, error: 'Task ini tidak sedang menunggu approval.' };
  }
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', {
    status: 'Scheduled', approval_status: 'approved', updated_at: _projectNow_()
  });
  if (!res.success) return res;
  if (comment && String(comment).trim()) {
    _projectAddComment_(taskId, reviewer || '', String(comment).trim(), 'review');
  }
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

function requestChanges(taskId, comment, reviewer) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  if (!comment || !String(comment).trim()) {
    return { success: false, error: 'Komentar wajib diisi saat meminta revisi.' };
  }
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  if (String(task.approval_status) !== 'pending') {
    return { success: false, error: 'Task ini tidak sedang menunggu approval.' };
  }
  var res = DB_update(PROJECT_TASKS_SHEET, taskId, 'task_id', {
    status: 'In Review', approval_status: 'changes_requested', updated_at: _projectNow_()
  });
  if (!res.success) return res;
  _projectAddComment_(taskId, reviewer || '', String(comment).trim(), 'review');
  var fresh = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  return { success: true, task: _projectTaskToApi_(fresh) };
}

/* ------------------------------ komentar ------------------------------ */

function addComment(taskId, author, commentText, commentType) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  if (!commentText || !String(commentText).trim()) {
    return { success: false, error: 'Komentar tidak boleh kosong.' };
  }
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  var res = _projectAddComment_(taskId, author || '', String(commentText).trim(), commentType || 'comment');
  if (!res.success) return res;
  var comments = DB_getAll(PROJECT_COMMENTS_SHEET)
    .filter(function (c) { return String(c.task_id) === String(taskId); })
    .map(_projectCommentToApi_);
  return { success: true, comments: comments };
}

/* ------------------------------ hapus ------------------------------ */

/* Hapus task + semua komentarnya. Dipanggil frontend HANYA setelah dialog
 * konfirmasi in-app (confirmDialog di core.js), bukan confirm() native. */
function deleteTask(taskId) {
  if (!taskId) return { success: false, error: 'taskId wajib diisi.' };
  var task = DB_getById(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!task) return { success: false, error: 'Task tidak ditemukan.' };
  var comments = DB_getAll(PROJECT_COMMENTS_SHEET)
    .filter(function (c) { return String(c.task_id) === String(taskId); });
  comments.forEach(function (c) {
    try { DB_delete(PROJECT_COMMENTS_SHEET, c.comment_id, 'comment_id'); } catch (ignore) { /* lanjut */ }
  });
  var res = DB_delete(PROJECT_TASKS_SHEET, taskId, 'task_id');
  if (!res.success) return res;
  return { success: true, deleted_task_id: taskId };
}

