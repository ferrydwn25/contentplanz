// ContentPlan — js/projects.js
// Projects Kanban + approval workflow (Skala 3.4, P1).
// Dipecah sebagai modul sendiri; JANGAN digabung ke index.html.
// Script klasik (bukan ES module) supaya fungsi global tetap bisa
// dipanggil inline onclick, mengikuti gaya core.js / inbox.js.
//
// PENDAFTARAN VIEW (self-registering, idempotent):
//  - Menambah 'projects' ke ALL_VIEWS dan VIEW_RENDERERS di core.js
//    (bila belum ditambahkan koordinator di sana), supaya navigate()
//    dan renderActiveView() mengenal view ini tanpa edit core.js.
//  - SATU edit core.js yang tetap diminta koordinator: entri
//    projects: 'Projects' di peta titles di navigate() (tanpa itu judul
//    header tampil 'projects'). Lihat INTEGRATION-SPEC.md di staging.
//  - Nav item + <div id="view-projects"> + modal ada di
//    public/projects-view.html (fragment, ditempel koordinator ke
//    index.html). Tanpa fragment itu, modul ini tidak menampilkan apa pun
//    (renderProjectsBoard keluar diam-diam bila container tidak ada).
//
// BACKEND BELUM TER-DEPLOY:
//  - Semua aksi memanggil gas-proxy (POST allowlist: get_projects,
//    create_task, update_task, move_task, link_post, unlink_post,
//    submit_for_approval, approve_task, request_changes, add_comment,
//    delete_task). Sampai GAS Projects.gs di-deploy live + allowlist
//    diperbarui, get_projects menjawab { success:false } (403 proxy atau
//    'Action tidak dikenal' dari GAS). Modul ini MENANGANI itu: banner
//    in-app "Fitur Projects belum aktif di server" + papan kosong, dan
//    tombol Buat Task menampilkan toast yang sama — TIDAK PERNAH crash
//    dan tidak pernah menampilkan halaman kosong tanpa penjelasan.
//  - Assignee diambil dari tab USERS lewat get_projects (tanpa hardcode
//    nama siapa pun). Bila backend belum aktif, daftar assignee kosong
//    dan form tidak bisa disimpan (toast menjelaskan alasannya).
//  - Penulis komentar default = username login (chip #header-username).
//
// STATUS / APPROVAL (Skala 3.4):
//  - Kolom Kanban: Draft | In Review | Scheduled.
//  - approval_status: none | pending | approved | changes_requested.
//  - Kirim ke approval: Draft/In Review -> In Review + pending.
//  - Approve (hanya bila pending): approved + pindah ke Scheduled.
//  - Request changes (hanya bila pending, komentar WAJIB): kembali ke
//    In Review + changes_requested.
//  - Tautkan postingan terjadwal (linkPost): task OTOMATIS ke Scheduled.
//  - Hapus task HANYA lewat confirmDialog() in-app (core.js) — tidak
//    ada confirm()/alert()/prompt() native di file ini.

const PROJECT_STATUSES = ['Draft', 'In Review', 'Scheduled'];
const PROJECT_STATUS_LABEL = { 'Draft': 'Draft', 'In Review': 'In Review', 'Scheduled': 'Scheduled' };
const PROJECT_APPROVAL_LABEL = {
    none: '', pending: 'Menunggu approval', approved: 'Disetujui', changes_requested: 'Minta revisi'
};

/* State Projects — menempel di state global core.js (state didefinisikan
 * di core.js; modul ini dimuat setelahnya lewat <script defer>). */
try {
    if (typeof state !== 'undefined' && state) {
        state.projects = state.projects || [];
    state.projectComments = state.projectComments || [];
    state.projectUsers = state.projectUsers || [];
    state.projectLinkablePosts = state.projectLinkablePosts || [];
    state.projectsLoaded = state.projectsLoaded || false;
    state.projectsBackendDown = state.projectsBackendDown || false;
    state.projectsLoading = state.projectsLoading || false;
    }
} catch (e) { /* core.js belum siap; state diisi saat bootstrapApp jalan */ }

let _projectDetailId = null;   // task yang sedang dibuka di modal detail
let _projectFormId = null;     // task yang sedang diedit (null = baru)

/* Pendaftaran view ke core.js — aman bila koordinator sudah menambahkannya
 * (guard "belum ada"), aman pula bila core.js belum termuat (guard typeof). */
(function registerProjectsView() {
    try {
        if (typeof ALL_VIEWS !== 'undefined' && ALL_VIEWS.indexOf('projects') === -1) {
            ALL_VIEWS.push('projects');
        }
        if (typeof VIEW_RENDERERS !== 'undefined' && !VIEW_RENDERERS.projects) {
            VIEW_RENDERERS.projects = function () { renderProjectsBoard(); };
        }
    } catch (e) { /* core.js belum siap; render dipicu lewat navigate() nanti */ }
})();

function getCurrentProjectUsername() {
    const chip = document.getElementById('header-username');
    const name = chip ? chip.textContent.trim() : '';
    return name || '';
}

/* ------------------------------ muat data ------------------------------ */

async function loadProjects(force) {
    if (typeof state === 'undefined') return;
    if (state.projectsLoading) return;
    if (state.projectsLoaded && !force) return;
    state.projectsLoading = true;
    try {
        const res = await apiPost('get_projects', { brand: state.activeBrand });
        if (res && res.success) {
            state.projects = res.tasks || [];
            state.projectComments = res.comments || [];
            state.projectUsers = res.users || [];
            state.projectLinkablePosts = res.linkablePosts || [];
            state.projectsLoaded = true;
            state.projectsBackendDown = false;
        } else {
            /* Backend belum ter-deploy (GAS lama / allowlist belum berisi
             * get_projects): tandai, jangan lempar — papan tetap render
             * dengan banner penjelasan. */
            state.projectsLoaded = true;
            state.projectsBackendDown = true;
            state.projects = state.projects || [];
            state.projectComments = state.projectComments || [];
            state.projectUsers = state.projectUsers || [];
            state.projectLinkablePosts = state.projectLinkablePosts || [];
        }
    } catch (e) {
        state.projectsLoaded = true;
        state.projectsBackendDown = true;
    } finally {
        state.projectsLoading = false;
    }
}

function projectsGuardBackend() {
    if (state.projectsBackendDown) {
        showToast('Fitur Projects belum aktif di server — GAS Projects.gs belum di-deploy. Minta admin men-deploy-nya dulu.', true);
        return false;
    }
    return true;
}

function getProjectTasksForBrand() {
    const list = state.projects || [];
    return state.activeBrand === 'ALL' ? list : list.filter(t => String(t.brand_name) === state.activeBrand);
}

function getProjectComments(taskId) {
    return (state.projectComments || []).filter(c => String(c.task_id) === String(taskId));
}

function findProjectTask(taskId) {
    return (state.projects || []).find(t => String(t.task_id) === String(taskId)) || null;
}

/* ------------------------------ render papan ---------------------------- */

function renderProjectsBoard() {
    const container = document.getElementById('projects-board');
    if (!container) return;
    if (!state.projectsLoaded) {
        loadProjects(false).then(function () { renderProjectsBoard(); });
        container.innerHTML = '<div class="apple-card p-12 text-center"><p class="text-sm text-gray-500">Memuat Projects…</p></div>';
        return;
    }
    const banner = document.getElementById('projects-backend-banner');
    if (banner) banner.classList.toggle('hidden', !state.projectsBackendDown);
    const tasks = getProjectTasksForBrand();
    const counts = { 'Draft': 0, 'In Review': 0, 'Scheduled': 0 };
    tasks.forEach(function (t) { if (counts[t.status] !== undefined) counts[t.status]++; });
    ['Draft', 'In Review', 'Scheduled'].forEach(function (status) {
        const el = document.getElementById('projects-count-' + status.replace(/ /g, '-'));
        if (el) el.innerText = counts[status];
    });

    container.innerHTML = '';
    PROJECT_STATUSES.forEach(function (status) {
        const colTasks = tasks.filter(function (t) { return t.status === status; });
        const col = document.createElement('div');
        col.className = 'apple-card p-3 sm:p-4 flex flex-col gap-3 min-h-[180px]';
        col.setAttribute('data-project-status', status);
        col.addEventListener('dragover', onProjectDragOver);
        col.addEventListener('drop', function (ev) { onProjectDrop(ev, status); });
        const headerColor = status === 'Draft' ? 'bg-gray-900' : status === 'In Review' ? 'bg-amber-500' : 'bg-green-600';
        col.innerHTML =
            '<div class="flex items-center justify-between px-1 pt-1">' +
                '<span class="flex items-center gap-2 text-sm font-extrabold text-gray-900"><span class="w-2.5 h-2.5 rounded-full ' + headerColor + '"></span>' + esc(PROJECT_STATUS_LABEL[status]) + '</span>' +
                '<span class="text-xs font-bold text-gray-400">' + colTasks.length + ' task</span>' +
            '</div>' +
            '<div class="flex flex-col gap-3" data-project-column="' + esc(status) + '"></div>';
        const listEl = col.querySelector('[data-project-column]');
        if (colTasks.length === 0) {
            listEl.innerHTML = '<p class="text-xs text-gray-400 text-center py-6">Belum ada task di kolom ini.</p>';
        } else {
            colTasks.forEach(function (t) { listEl.appendChild(projectCardElement(t)); });
        }
        container.appendChild(col);
    });
}

function projectCardElement(t) {
    const card = document.createElement('div');
    card.className = 'bg-white border border-gray-200 rounded-xl p-3 shadow-sm cursor-pointer hover:border-gray-400';
    card.setAttribute('draggable', 'true');
    card.addEventListener('dragstart', function (ev) { onProjectDragStart(ev, t.task_id); });
    card.addEventListener('click', function () { openProjectTaskDetail(t.task_id); });
    const comments = getProjectComments(t.task_id);
    const approval = PROJECT_APPROVAL_LABEL[t.approval_status] || '';
    const approvalBadge = approval
        ? '<span class="text-[10px] font-bold px-2 py-0.5 rounded-full ' +
            (t.approval_status === 'pending' ? 'bg-amber-100 text-amber-700'
                : t.approval_status === 'approved' ? 'bg-green-100 text-green-700'
                : 'bg-red-100 text-red-700') + '">' + esc(approval) + '</span>'
        : '';
    const today = localDateStr(new Date());
    const overdue = t.due_date && t.due_date < today && t.status !== 'Scheduled';
    const dueHtml = t.due_date
        ? '<span class="text-[11px] font-semibold ' + (overdue ? 'text-red-600' : 'text-gray-500') + '">Jatuh tempo: ' + esc(t.due_date) + (overdue ? ' (terlambat)' : '') + '</span>'
        : '';
    const imgHtml = t.image_url
        ? '<img src="' + esc(t.image_url) + '" alt="" class="w-full h-28 object-cover rounded-lg" loading="lazy" onerror="this.remove()">'
        : '';
    card.innerHTML =
        imgHtml +
        '<div class="flex items-start justify-between gap-2 mt-1">' +
            '<h4 class="font-bold text-sm text-gray-900 leading-snug">' + esc(t.title) + '</h4>' +
            approvalBadge +
        '</div>' +
        (t.description ? '<p class="text-xs text-gray-500 mt-1 line-clamp-2">' + esc(t.description) + '</p>' : '') +
        '<div class="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2">' +
            (t.assignee ? '<span class="text-[11px] font-bold text-gray-700">👤 ' + esc(t.assignee) + '</span>' : '<span class="text-[11px] text-gray-400">Tanpa assignee</span>') +
            dueHtml +
        '</div>' +
        '<div class="flex flex-wrap items-center gap-2 mt-2">' +
            '<span class="text-[11px] text-gray-500">' + (t.linked_content_ids ? t.linked_content_ids.length : 0) + ' postingan tertaut</span>' +
            '<span class="text-[11px] text-gray-500">' + comments.length + ' komentar</span>' +
            '<span class="text-[11px] font-semibold text-gray-400">' + esc(t.brand_name || '') + '</span>' +
        '</div>' +
        '<div class="flex items-center gap-2 mt-2" onclick="event.stopPropagation()">' +
            '<label class="text-[11px] text-gray-400 font-semibold" for="move-' + esc(t.task_id) + '">Pindah:</label>' +
            '<select id="move-' + esc(t.task_id) + '" onchange="moveProjectTask(\'' + esc(t.task_id) + '\', this.value)" class="text-xs font-bold border border-gray-200 rounded-lg px-2 py-1 bg-gray-50 cursor-pointer">' +
                PROJECT_STATUSES.map(function (s) {
                    return '<option value="' + esc(s) + '"' + (s === t.status ? ' selected' : '') + '>' + esc(PROJECT_STATUS_LABEL[s]) + '</option>';
                }).join('') +
            '</select>' +
        '</div>';
    return card;
}

/* --------------------------- drag & drop -------------------------------- */

function onProjectDragStart(ev, taskId) {
    ev.dataTransfer.setData('text/plain', taskId);
    ev.dataTransfer.effectAllowed = 'move';
}

function onProjectDragOver(ev) {
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'move';
}

async function onProjectDrop(ev, status) {
    ev.preventDefault();
    const taskId = ev.dataTransfer.getData('text/plain');
    if (!taskId) return;
    await moveProjectTask(taskId, status);
}

async function moveProjectTask(taskId, status) {
    const task = findProjectTask(taskId);
    if (!task || task.status === status) return;
    if (!projectsGuardBackend()) { renderProjectsBoard(); return; }
    const prev = task.status;
    task.status = status;
    renderProjectsBoard();
    const res = await apiPost('move_task', { taskId, status });
    if (res && res.success && res.task) {
        Object.assign(task, res.task);
        showToast('Task dipindah ke ' + PROJECT_STATUS_LABEL[status] + '.');
    } else {
        task.status = prev;
        showToast('Gagal memindah task: ' + ((res && res.error) || 'Error'), true);
    }
    renderProjectsBoard();
}

/* --------------------------- modal form (buat/edit) --------------------- */

function openProjectTaskForm(taskId) {
    if (!projectsGuardBackend()) return;
    const modal = document.getElementById('projects-task-modal');
    if (!modal) return;
    _projectFormId = taskId || null;
    const task = taskId ? findProjectTask(taskId) : null;
    document.getElementById('projects-form-title').innerText = task ? 'Edit Task' : 'Task Baru';
    document.getElementById('projects-form-task-id').value = task ? task.task_id : '';
    document.getElementById('projects-form-title-input').value = task ? task.title : '';
    document.getElementById('projects-form-desc').value = task ? task.description : '';
    document.getElementById('projects-form-image').value = task ? task.image_url : '';
    document.getElementById('projects-form-due').value = task ? (task.due_date || '') : '';
    const brandSel = document.getElementById('projects-form-brand');
    brandSel.innerHTML = '';
    (state.brands || []).forEach(function (b) {
        brandSel.innerHTML += '<option value="' + esc(b.brand_name) + '">' + esc(b.brand_name) + '</option>';
    });
    brandSel.value = task ? task.brand_name : (state.activeBrand !== 'ALL' ? state.activeBrand : (state.brands[0] ? state.brands[0].brand_name : ''));
    const assigneeSel = document.getElementById('projects-form-assignee');
    assigneeSel.innerHTML = '<option value="">— Tanpa assignee —</option>';
    (state.projectUsers || []).forEach(function (u) {
        assigneeSel.innerHTML += '<option value="' + esc(u.username) + '">' + esc(u.username) + (u.role ? ' (' + esc(u.role) + ')' : '') + '</option>';
    });
    assigneeSel.value = task ? (task.assignee || '') : '';
    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

function closeProjectTaskForm() {
    const modal = document.getElementById('projects-task-modal');
    if (modal) { modal.classList.add('hidden'); modal.classList.remove('flex'); }
    _projectFormId = null;
}

async function saveProjectTask() {
    if (!projectsGuardBackend()) return;
    const title = document.getElementById('projects-form-title-input').value.trim();
    if (!title) { showToast('Judul task wajib diisi.', true); return; }
    const payload = {
        title: title,
        description: document.getElementById('projects-form-desc').value.trim(),
        image_url: document.getElementById('projects-form-image').value.trim(),
        assignee: document.getElementById('projects-form-assignee').value,
        due_date: document.getElementById('projects-form-due').value,
        brand_name: document.getElementById('projects-form-brand').value,
        created_by: getCurrentProjectUsername()
    };
    const taskId = document.getElementById('projects-form-task-id').value;
    const res = taskId
        ? await apiPost('update_task', { taskId: taskId, payload: payload })
        : await apiPost('create_task', { payload: payload });
    if (res && res.success && res.task) {
        if (taskId) {
            const existing = findProjectTask(taskId);
            if (existing) Object.assign(existing, res.task);
        } else {
            state.projects.unshift(res.task);
        }
        closeProjectTaskForm();
        showToast(taskId ? 'Task diperbarui.' : 'Task baru dibuat.');
        renderProjectsBoard();
        if (_projectDetailId) openProjectTaskDetail(_projectDetailId);
    } else {
        showToast('Gagal menyimpan task: ' + ((res && res.error) || 'Error'), true);
    }
}

/* --------------------------- modal detail ------------------------------- */

function openProjectTaskDetail(taskId) {
    const task = findProjectTask(taskId);
    if (!task) return;
    _projectDetailId = taskId;
    const modal = document.getElementById('projects-detail-modal');
    if (!modal) return;
    document.getElementById('projects-detail-title').innerText = task.title;
    document.getElementById('projects-detail-meta').innerHTML =
        '<span class="text-xs font-bold text-gray-700">' + esc(PROJECT_STATUS_LABEL[task.status] || task.status) + '</span>' +
        (PROJECT_APPROVAL_LABEL[task.approval_status] ? ' <span class="text-xs font-bold text-amber-700">• ' + esc(PROJECT_APPROVAL_LABEL[task.approval_status]) + '</span>' : '') +
        ' <span class="text-xs text-gray-400">• ' + esc(task.brand_name || '') + '</span>';
    document.getElementById('projects-detail-desc').innerText = task.description || 'Tidak ada deskripsi.';
    const img = document.getElementById('projects-detail-image');
    if (task.image_url) { img.src = task.image_url; img.classList.remove('hidden'); }
    else { img.removeAttribute('src'); img.classList.add('hidden'); }
    document.getElementById('projects-detail-assignee').innerText = task.assignee ? 'Assignee: ' + task.assignee : 'Tanpa assignee';
    document.getElementById('projects-detail-due').innerText = task.due_date ? 'Jatuh tempo: ' + task.due_date : 'Tanpa jatuh tempo';
    renderProjectDetailLinks(task);
    renderProjectDetailComments(task);
    const pending = task.approval_status === 'pending';
    document.getElementById('projects-btn-submit-approval').classList.toggle('hidden', task.status === 'Scheduled' || pending);
    document.getElementById('projects-approval-actions').classList.toggle('hidden', !pending);
    modal.classList.remove('hidden');
    modal.classList.add('flex');
}

function closeProjectTaskDetail() {
    const modal = document.getElementById('projects-detail-modal');
    if (modal) { modal.classList.add('hidden'); modal.classList.remove('flex'); }
    _projectDetailId = null;
}

function renderProjectDetailLinks(task) {
    const box = document.getElementById('projects-detail-links');
    if (!box) return;
    const links = task.linked_content_ids || [];
    let html = '';
    if (links.length === 0) {
        html = '<p class="text-xs text-gray-400">Belum ada postingan tertaut.</p>';
    } else {
        links.forEach(function (id) {
            const post = (state.contents || []).find(function (c) { return String(c.content_id) === String(id); });
            const label = post ? (post.content_title || '(tanpa judul)') + ' — ' + (post.scheduled_date || 'belum dijadwalkan') : id;
            html += '<div class="flex items-center justify-between gap-2 bg-gray-50 rounded-lg px-3 py-2">' +
                '<span class="text-xs text-gray-700">' + esc(label) + '</span>' +
                '<button type="button" onclick="unlinkProjectPost(\'' + esc(task.task_id) + '\', \'' + esc(id) + '\')" class="text-[11px] font-bold text-red-600 hover:underline cursor-pointer">Lepas</button>' +
                '</div>';
        });
    }
    const linkable = (state.projectLinkablePosts || []).filter(function (p) { return links.indexOf(String(p.content_id)) === -1; });
    html += '<div class="flex gap-2 mt-2">' +
        '<select id="projects-link-select" class="apple-input text-xs flex-1">' +
            '<option value="">— Pilih postingan terjadwal untuk ditautkan —</option>' +
            linkable.map(function (p) {
                return '<option value="' + esc(p.content_id) + '">' + esc(p.content_title || '(tanpa judul)') + ' — ' + esc(p.scheduled_date || '') + ' ' + esc(p.scheduled_time || '') + '</option>';
            }).join('') +
        '</select>' +
        '<button type="button" onclick="linkProjectPost(\'' + esc(task.task_id) + '\')" class="apple-btn px-3 py-2 text-xs whitespace-nowrap">Tautkan</button>' +
        '</div>' +
        '<p class="text-[11px] text-gray-400 mt-1">Menautkan postingan yang sudah terjadwal akan memindahkan task ini otomatis ke kolom Scheduled.</p>';
    box.innerHTML = html;
}

function renderProjectDetailComments(task) {
    const box = document.getElementById('projects-detail-comments');
    if (!box) return;
    const comments = getProjectComments(task.task_id);
    if (comments.length === 0) {
        box.innerHTML = '<p class="text-xs text-gray-400">Belum ada komentar.</p>';
        return;
    }
    box.innerHTML = comments.map(function (c) {
        return '<div class="bg-gray-50 rounded-lg px-3 py-2">' +
            '<div class="flex justify-between text-[11px]"><span class="font-bold text-gray-700">' + esc(c.author || 'Anonim') + '</span>' +
            '<span class="text-gray-400">' + esc(String(c.created_at || '').split('T')[0]) + (c.comment_type === 'review' ? ' • review' : '') + '</span></div>' +
            '<p class="text-xs text-gray-700 mt-0.5">' + esc(c.comment_text) + '</p>' +
            '</div>';
    }).join('');
}

async function addProjectComment() {
    if (!_projectDetailId) return;
    if (!projectsGuardBackend()) return;
    const input = document.getElementById('projects-comment-input');
    const text = input.value.trim();
    if (!text) { showToast('Komentar tidak boleh kosong.', true); return; }
    const res = await apiPost('add_comment', {
        taskId: _projectDetailId,
        author: getCurrentProjectUsername(),
        commentText: text,
        commentType: 'comment'
    });
    if (res && res.success) {
        if (res.comments) {
            state.projectComments = state.projectComments.filter(function (c) { return String(c.task_id) !== String(_projectDetailId); });
            state.projectComments = state.projectComments.concat(res.comments);
        }
        input.value = '';
        const task = findProjectTask(_projectDetailId);
        if (task) renderProjectDetailComments(task);
        renderProjectsBoard();
        showToast('Komentar ditambahkan.');
    } else {
        showToast('Gagal menambah komentar: ' + ((res && res.error) || 'Error'), true);
    }
}

/* --------------------------- approval ----------------------------------- */

async function submitProjectForApproval() {
    if (!_projectDetailId) return;
    if (!projectsGuardBackend()) return;
    const res = await apiPost('submit_for_approval', { taskId: _projectDetailId });
    if (res && res.success && res.task) {
        Object.assign(findProjectTask(_projectDetailId), res.task);
        showToast('Task dikirim ke approval (In Review).');
        openProjectTaskDetail(_projectDetailId);
        renderProjectsBoard();
    } else {
        showToast('Gagal mengirim ke approval: ' + ((res && res.error) || 'Error'), true);
    }
}

async function approveProjectTask() {
    if (!_projectDetailId) return;
    if (!projectsGuardBackend()) return;
    const comment = document.getElementById('projects-review-comment').value.trim();
    const res = await apiPost('approve_task', {
        taskId: _projectDetailId,
        comment: comment,
        reviewer: getCurrentProjectUsername()
    });
    if (res && res.success && res.task) {
        Object.assign(findProjectTask(_projectDetailId), res.task);
        await loadProjects(true);
        showToast('Task disetujui dan masuk Scheduled.');
        openProjectTaskDetail(_projectDetailId);
        renderProjectsBoard();
    } else {
        showToast('Gagal approve: ' + ((res && res.error) || 'Error'), true);
    }
}

async function requestProjectChanges() {
    if (!_projectDetailId) return;
    if (!projectsGuardBackend()) return;
    const comment = document.getElementById('projects-review-comment').value.trim();
    if (!comment) { showToast('Komentar wajib diisi saat meminta revisi.', true); return; }
    const res = await apiPost('request_changes', {
        taskId: _projectDetailId,
        comment: comment,
        reviewer: getCurrentProjectUsername()
    });
    if (res && res.success && res.task) {
        Object.assign(findProjectTask(_projectDetailId), res.task);
        await loadProjects(true);
        showToast('Revisi diminta — task kembali ke In Review.');
        openProjectTaskDetail(_projectDetailId);
        renderProjectsBoard();
    } else {
        showToast('Gagal meminta revisi: ' + ((res && res.error) || 'Error'), true);
    }
}

/* --------------------------- tautan postingan --------------------------- */

async function linkProjectPost(taskId) {
    const sel = document.getElementById('projects-link-select');
    if (!sel || !sel.value) { showToast('Pilih dulu postingan terjadwal yang mau ditautkan.', true); return; }
    if (!projectsGuardBackend()) return;
    const res = await apiPost('link_post', { taskId: taskId, contentId: sel.value });
    if (res && res.success && res.task) {
        Object.assign(findProjectTask(taskId), res.task);
        showToast(res.autoScheduled ? 'Postingan ditautkan — task otomatis masuk Scheduled.' : 'Postingan ditautkan.');
        openProjectTaskDetail(taskId);
        renderProjectsBoard();
    } else {
        showToast('Gagal menautkan: ' + ((res && res.error) || 'Error'), true);
    }
}

async function unlinkProjectPost(taskId, contentId) {
    if (!projectsGuardBackend()) return;
    const res = await apiPost('unlink_post', { taskId: taskId, contentId: contentId });
    if (res && res.success && res.task) {
        Object.assign(findProjectTask(taskId), res.task);
        showToast('Tautan postingan dilepas.');
        openProjectTaskDetail(taskId);
        renderProjectsBoard();
    } else {
        showToast('Gagal melepas tautan: ' + ((res && res.error) || 'Error'), true);
    }
}

/* --------------------------- hapus (in-app dialog) ---------------------- */

async function deleteProjectTask(taskId) {
    const task = findProjectTask(taskId);
    if (!task) return;
    /* Dialog in-app (confirmDialog core.js) — BUKAN confirm() native. */
    const ok = await confirmDialog('Hapus task "' + task.title + '" beserta semua komentarnya? Tindakan ini tidak bisa dibatalkan.', 'Ya, hapus task');
    if (!ok) return;
    if (!projectsGuardBackend()) return;
    const res = await apiPost('delete_task', { taskId: taskId });
    if (res && res.success) {
        state.projects = state.projects.filter(function (t) { return String(t.task_id) !== String(taskId); });
        state.projectComments = state.projectComments.filter(function (c) { return String(c.task_id) !== String(taskId); });
        closeProjectTaskDetail();
        showToast('Task dihapus.');
        renderProjectsBoard();
    } else {
        showToast('Gagal menghapus task: ' + ((res && res.error) || 'Error'), true);
    }
}

/* Muat ulang manual (tombol "Muat ulang" di view) — berguna setelah GAS
 * di-deploy, tanpa harus refresh halaman. */
async function reloadProjects() {
    await loadProjects(true);
    renderProjectsBoard();
    if (!state.projectsBackendDown) showToast('Projects dimuat ulang.');
}
