/**
 * Action projects ContentPlanz (Fase 2 migrasi) — port Projects.gs
 * (Kanban + approval) ke tabel project_tasks/project_comments Supabase.
 * linked_content_ids kini jsonb array (bukan string JSON seperti sheet).
 * Daftar user untuk assignee diambil dari profiles (username + role
 * saja, pengganti tab USERS tanpa hash/salt).
 *
 * Aturan alur (sama seperti GAS):
 * - submit_for_approval: Draft/In Review -> In Review + pending.
 * - approve_task: hanya bila pending -> approved + Scheduled.
 * - request_changes: hanya bila pending + komentar wajib ->
 *   changes_requested + kembali In Review.
 * - link_post: postingan terjadwal menautkan task otomatis ke Scheduled.
 */
import { fail, newId, pick } from "../lib/util.js";
import { eq } from "../lib/supabase.js";

const STATUSES = ["Draft", "In Review", "Scheduled"];
const APPROVAL_STATUSES = ["none", "pending", "approved", "changes_requested"];
const EDITABLE_FIELDS = [
  "brand_name", "title", "description", "image_url", "assignee", "due_date",
];

function parseLinks(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return String(raw)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
}

function taskToApi(row) {
  if (!row) return null;
  return {
    task_id: String(row.task_id || ""),
    brand_name: String(row.brand_name || ""),
    title: String(row.title || ""),
    description: String(row.description || ""),
    image_url: String(row.image_url || ""),
    assignee: String(row.assignee || ""),
    status: STATUSES.includes(String(row.status || ""))
      ? String(row.status)
      : "Draft",
    approval_status: APPROVAL_STATUSES.includes(
      String(row.approval_status || "")
    )
      ? String(row.approval_status)
      : "none",
    due_date: String(row.due_date || "").slice(0, 10),
    linked_content_ids: parseLinks(row.linked_content_ids),
    created_by: String(row.created_by || ""),
    created_at: String(row.created_at || ""),
    updated_at: String(row.updated_at || ""),
  };
}

function commentToApi(row) {
  if (!row) return null;
  return {
    comment_id: String(row.comment_id || ""),
    task_id: String(row.task_id || ""),
    author: String(row.author || ""),
    comment_text: String(row.comment_text || ""),
    comment_type: String(row.comment_type || "comment"),
    created_at: String(row.created_at || ""),
  };
}

function taskIdOf(body) {
  const id = pick(body, "taskId", "task_id", "id");
  return id === undefined ? "" : String(id);
}

async function getTaskRow(ctx, taskId) {
  return ctx.db.selectOne("project_tasks", `task_id=${eq(taskId)}`);
}

async function addCommentRow(ctx, taskId, author, text, type) {
  const row = {
    comment_id: newId(),
    task_id: taskId,
    author: author || null,
    comment_text: text || null,
    comment_type: type === "review" ? "review" : "comment",
    created_at: new Date().toISOString(),
  };
  await ctx.db.insert("project_comments", [row]);
  return row;
}

async function patchTask(ctx, taskId, patch) {
  const updated = await ctx.db.update(
    "project_tasks",
    `task_id=${eq(taskId)}`,
    { ...patch, updated_at: new Date().toISOString() }
  );
  if (!Array.isArray(updated) || updated.length === 0) return null;
  return updated[0];
}

/* ------------------------------ baca ------------------------------ */

async function getProjects(ctx, body) {
  const brand = String(pick(body, "brand", "brand_name", "brandName") || "").trim();
  const taskQs =
    (brand && brand !== "ALL" ? `brand_name=${eq(brand)}&` : "") +
    "order=created_at.desc";
  const [taskRows, commentRows, profileRows, contentRows] =
    await Promise.all([
      ctx.db.select("project_tasks", taskQs),
      ctx.db.select("project_comments", "order=created_at.asc"),
      ctx.db
        .select("profiles", "select=username,role&order=created_at.asc")
        .catch(() => []),
      ctx.db
        .select(
          "contents",
          "scheduled_date=not.is.null&select=content_id,brand_name," +
            "content_title,platform,scheduled_date,scheduled_time,content_status" +
            "&order=scheduled_date.asc"
        )
        .catch(() => []),
    ]);
  const tasks = (Array.isArray(taskRows) ? taskRows : [])
    .map(taskToApi)
    .filter(Boolean);
  const comments = (Array.isArray(commentRows) ? commentRows : [])
    .map(commentToApi)
    .filter(Boolean);
  const users = (Array.isArray(profileRows) ? profileRows : [])
    .map((u) => ({
      username: String(u.username || ""),
      role: String(u.role || ""),
    }))
    .filter((u) => u.username);
  let linkablePosts = (Array.isArray(contentRows) ? contentRows : []).map(
    (c) => ({
      content_id: String(c.content_id || ""),
      brand_name: String(c.brand_name || ""),
      content_title: String(c.content_title || ""),
      platform: String(c.platform || ""),
      scheduled_date: String(c.scheduled_date || "").slice(0, 10),
      scheduled_time: String(c.scheduled_time || ""),
      content_status: String(c.content_status || ""),
    })
  );
  if (brand && brand !== "ALL") {
    linkablePosts = linkablePosts.filter((c) => c.brand_name === brand);
  }
  return { success: true, tasks, comments, users, linkablePosts };
}

/* ----------------------------- tulis task ----------------------------- */

async function createTask(ctx, body) {
  const p = body.payload || body;
  const title = String(p.title || "").trim();
  if (!title) return fail("Judul task wajib diisi.");
  let status = String(p.status || "Draft");
  if (!STATUSES.includes(status)) status = "Draft";
  const now = new Date().toISOString();
  const dueDate = String(p.due_date || "").slice(0, 10);
  const task = {
    task_id: newId(),
    brand_name: String(p.brand_name || p.brand || "") || null,
    title,
    description: String(p.description || "") || null,
    image_url: String(p.image_url || "") || null,
    assignee: String(p.assignee || "") || null,
    status,
    approval_status: "none",
    due_date: /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null,
    linked_content_ids: parseLinks(
      p.linked_content_ids || p.linkedContentIds || []
    ),
    created_by: String(p.created_by || p.createdBy || "") || null,
    created_at: now,
    updated_at: now,
  };
  try {
    const inserted = await ctx.db.insert("project_tasks", [task]);
    const row =
      Array.isArray(inserted) && inserted.length ? inserted[0] : task;
    return { success: true, task: taskToApi(row) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function updateTask(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const existing = await getTaskRow(ctx, taskId);
  if (!existing) return fail("Task tidak ditemukan.");
  const updates = body.payload || body.updates || body;
  const patch = {};
  for (const field of EDITABLE_FIELDS) {
    if (updates[field] !== undefined) patch[field] = updates[field];
  }
  if (patch.brand_name === undefined && updates.brand !== undefined) {
    patch.brand_name = updates.brand;
  }
  if (patch.title !== undefined && !String(patch.title).trim()) {
    return fail("Judul task tidak boleh kosong.");
  }
  if (patch.due_date !== undefined) {
    const d = String(patch.due_date || "").slice(0, 10);
    patch.due_date = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
  }
  for (const field of ["brand_name", "description", "image_url", "assignee"]) {
    if (patch[field] === "") patch[field] = null;
  }
  try {
    const fresh = await patchTask(ctx, taskId, patch);
    if (!fresh) return fail("Task tidak ditemukan.");
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function moveTask(ctx, body) {
  const taskId = taskIdOf(body);
  const status = String(body.status || "");
  if (!taskId) return fail("taskId wajib diisi.");
  if (!STATUSES.includes(status)) {
    return fail(`Status tidak dikenal: ${status}`);
  }
  const existing = await getTaskRow(ctx, taskId);
  if (!existing) return fail("Task tidak ditemukan.");
  try {
    const fresh = await patchTask(ctx, taskId, { status });
    if (!fresh) return fail("Task tidak ditemukan.");
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* --------------------------- tautan postingan --------------------------- */

async function linkPost(ctx, body) {
  const taskId = taskIdOf(body);
  const contentId = pick(body, "contentId", "content_id");
  if (!taskId || !contentId) {
    return fail("taskId dan contentId wajib diisi.");
  }
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  const post = await ctx.db.selectOne(
    "contents",
    `content_id=${eq(contentId)}&select=content_id,scheduled_date`
  );
  if (!post) return fail("Postingan tidak ditemukan di CONTENTS.");
  const links = parseLinks(task.linked_content_ids);
  if (!links.includes(String(contentId))) links.push(String(contentId));
  const patch = { linked_content_ids: links };
  if (post.scheduled_date) patch.status = "Scheduled";
  try {
    const fresh = await patchTask(ctx, taskId, patch);
    if (!fresh) return fail("Task tidak ditemukan.");
    return {
      success: true,
      task: taskToApi(fresh),
      autoScheduled: Boolean(patch.status),
    };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function unlinkPost(ctx, body) {
  const taskId = taskIdOf(body);
  const contentId = pick(body, "contentId", "content_id");
  if (!taskId || !contentId) {
    return fail("taskId dan contentId wajib diisi.");
  }
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  const links = parseLinks(task.linked_content_ids).filter(
    (id) => id !== String(contentId)
  );
  try {
    const fresh = await patchTask(ctx, taskId, {
      linked_content_ids: links,
    });
    if (!fresh) return fail("Task tidak ditemukan.");
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------ approval ------------------------------ */

async function submitForApproval(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  if (String(task.status) === "Scheduled") {
    return fail("Task sudah di kolom Scheduled.");
  }
  if (String(task.approval_status) === "pending") {
    return fail("Task sudah menunggu approval.");
  }
  try {
    const fresh = await patchTask(ctx, taskId, {
      status: "In Review",
      approval_status: "pending",
    });
    if (!fresh) return fail("Task tidak ditemukan.");
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function approveTask(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  if (String(task.approval_status) !== "pending") {
    return fail("Task ini tidak sedang menunggu approval.");
  }
  try {
    const fresh = await patchTask(ctx, taskId, {
      status: "Scheduled",
      approval_status: "approved",
    });
    if (!fresh) return fail("Task tidak ditemukan.");
    const comment = String(body.comment || "").trim();
    if (comment) {
      await addCommentRow(
        ctx, taskId, body.reviewer || "", comment, "review");
    }
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

async function requestChanges(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const comment = String(body.comment || "").trim();
  if (!comment) {
    return fail("Komentar wajib diisi saat meminta revisi.");
  }
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  if (String(task.approval_status) !== "pending") {
    return fail("Task ini tidak sedang menunggu approval.");
  }
  try {
    const fresh = await patchTask(ctx, taskId, {
      status: "In Review",
      approval_status: "changes_requested",
    });
    if (!fresh) return fail("Task tidak ditemukan.");
    await addCommentRow(ctx, taskId, body.reviewer || "", comment, "review");
    return { success: true, task: taskToApi(fresh) };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------ komentar ------------------------------ */

async function addComment(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const commentText = String(
    pick(body, "commentText", "comment_text", "comment") || ""
  ).trim();
  if (!commentText) return fail("Komentar tidak boleh kosong.");
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  try {
    await addCommentRow(
      ctx,
      taskId,
      body.author || "",
      commentText,
      pick(body, "commentType", "comment_type") || "comment"
    );
    const rows = await ctx.db.select(
      "project_comments",
      `task_id=${eq(taskId)}&order=created_at.asc`
    );
    return {
      success: true,
      comments: (Array.isArray(rows) ? rows : []).map(commentToApi),
    };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

/* ------------------------------- hapus -------------------------------- */

/* Hapus task; komentarnya ikut terhapus lewat FK on delete cascade. */
async function deleteTask(ctx, body) {
  const taskId = taskIdOf(body);
  if (!taskId) return fail("taskId wajib diisi.");
  const task = await getTaskRow(ctx, taskId);
  if (!task) return fail("Task tidak ditemukan.");
  try {
    const deleted = await ctx.db.delete(
      "project_tasks", `task_id=${eq(taskId)}`);
    if (!Array.isArray(deleted) || deleted.length === 0) {
      return fail("Task tidak ditemukan.");
    }
    return { success: true, deleted_task_id: taskId };
  } catch (err) {
    return fail(err.message || String(err));
  }
}

export const actions = {
  get_projects: getProjects,
  create_task: createTask,
  update_task: updateTask,
  move_task: moveTask,
  link_post: linkPost,
  unlink_post: unlinkPost,
  submit_for_approval: submitForApproval,
  approve_task: approveTask,
  request_changes: requestChanges,
  add_comment: addComment,
  delete_task: deleteTask,
};
