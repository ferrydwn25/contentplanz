// ContentPlan — js/inbox.js
// UNIFIED INBOX ("Balasan") — dikembangkan dari daftar balasan sederhana
// menjadi inbox komentar + DM semua platform terhubung (Skala 3.5, P1).
// Dirombak 4 Des 2026: filter tipe/status/platform/akun, urutan,
// percakapan berurutan (thread), balas, suka, sembunyikan/hapus/laporkan
// (hanya bila API platform mengizinkan), draf balasan AI (jalur Gemini
// Planz AI), tandai dibaca/belum dibaca, badge belum dibaca.
// Script klasik (bukan ES module) supaya fungsi global tetap bisa dipanggil
// inline onclick di index.html.
//
// KOMPATIBILITAS: nama fungsi yang dipakai di luar file ini dipertahankan:
// syncInboxFromApis(), setInboxFilter(status), updateInboxBadge(),
// renderUnifiedInbox(), sendInboxReply(msgId). View memakai id yang sama
// (view-inbox, inbox-list-container, inbox-badge) + id baru di
// public/inbox-view.html. Halaman login TIDAK disentuh.
//
// KEBENARAN PLATFORM (lihat INTEGRATION-SPEC.md — matriks kemampuan):
// - YouTube: baca/balas/suka/sembunyikan/hapus/laporkan BISA; DM TIDAK ADA.
// - Instagram: baca/balas/sembunyikan/hapus/laporkan BISA (bila terhubung —
//   saat ini BELUM ada akun IG terhubung); suka komentar TIDAK ADA endpoint;
//   DM butuh scope instagram_manage_messages (belum diminta) -> belum bisa.
// - Threads: baca/balas/sembunyikan/laporkan BISA; suka TIDAK ADA endpoint;
//   hapus hanya balasan sendiri + butuh scope threads_delete (belum diminta)
//   -> tombol dinonaktifkan; DM TIDAK ADA endpoint di Threads API.
// - TikTok: TIDAK ADA endpoint komentar resmi -> tidak bisa dibaca/dibalas.
// - Facebook: belum ada OAuth/Page sama sekali -> tidak bisa.
// Tombol yang tidak didukung API DINONAKTIFKAN dengan penjelasan, bukan
// pura-pura jalan. DM menampilkan status jujur, bukan daftar kosong palsu.

/* Kemampuan per platform. `reason` = teks yang tampil saat aksi dimatikan. */
var INBOX_CAPS = {
    YouTube: {
        read: true, reply: true, like: true, hide: true, delete: true, report: true, dm: false,
        dmReason: 'YouTube tidak punya DM — komentar saja yang bisa dibaca di sini.'
    },
    Instagram: {
        read: true, reply: true, like: false, hide: true, delete: true, report: true, dm: false,
        likeReason: 'Instagram Graph API tidak menyediakan endpoint menyukai komentar.',
        dmReason: 'DM Instagram butuh scope instagram_manage_messages + Page terhubung (belum diminta).'
    },
    Threads: {
        read: true, reply: true, like: false, hide: true, delete: false, report: true, dm: false,
        likeReason: 'Threads API tidak menyediakan endpoint menyukai balasan.',
        deleteReason: 'Threads hanya bisa menghapus balasan sendiri dan butuh scope threads_delete (belum diminta).',
        dmReason: 'Threads API tidak menyediakan endpoint DM.'
    },
    TikTok: {
        read: false, reply: false, like: false, hide: false, delete: false, report: false, dm: false,
        reason: 'TikTok tidak menyediakan endpoint komentar resmi — komentar TikTok belum bisa dibaca/dibalas.'
    },
    Facebook: {
        read: false, reply: false, like: false, hide: false, delete: false, report: false, dm: false,
        reason: 'Facebook belum terhubung di ContentPlanz (belum ada OAuth/Page).'
    }
};

function inboxCapsFor(platform) {
    return INBOX_CAPS[platform] || { read: false, reply: false, like: false, hide: false, delete: false, report: false, dm: false, reason: 'Platform tidak dikenal.' };
}

/* Status UI inbox (di luar state inti core.js supaya tidak bentrok). */
if (typeof state !== 'undefined' && !state.inboxUi) {
    state.inboxUi = {
        type: 'all',            // all | comments | dm | unread
        status: 'Unreplied',    // All | Unreplied | Replied (sinkron dgn state.inboxFilter)
        platform: 'ALL',
        account: 'ALL',         // "brand|platform"
        sort: 'newest',         // newest | oldest
        search: '',
        selectedId: null,       // msg_id thread yang sedang dibuka
        threadLoaded: {},       // msg_id -> true bila balasan sudah ditarik dari API
        backendReady: null,     // null = belum dicek, true/false hasil probe
        backendProbed: false,
        syncErrors: []          // [{platform, error}] dari sync terakhir
    };
}

function inboxUi() {
    if (!state.inboxUi) {
        state.inboxUi = { type: 'all', status: 'Unreplied', platform: 'ALL', account: 'ALL', sort: 'newest', search: '', selectedId: null, threadLoaded: {}, backendReady: null, backendProbed: false, syncErrors: [] };
    }
    /* Sinkronkan status dengan state.inboxFilter lama (core.js). */
    if (state.inboxFilter && state.inboxUi.status !== state.inboxFilter) state.inboxUi.status = state.inboxFilter;
    return state.inboxUi;
}

/* Satu baris mentah -> baris ternormalisasi (default aman untuk baris lama
 * sebelum kolom baru UNIFIED_INBOX ada; is_read kosong diturunkan dari
 * status supaya badge tetap benar untuk data lama). */
function inboxNormalizeRow(m) {
    var r = m || {};
    var isRead;
    if (r.is_read === true || r.is_read === '1' || r.is_read === 1) isRead = true;
    else if (r.is_read === false || r.is_read === '0' || r.is_read === 0) isRead = false;
    else isRead = String(r.status || '') === 'Replied';
    return {
        msg_id: String(r.msg_id || ''),
        brand_name: String(r.brand_name || ''),
        platform: String(r.platform || ''),
        post_id: String(r.post_id || ''),
        post_title: String(r.post_title || ''),
        sender_username: String(r.sender_username || ''),
        comment_text: String(r.comment_text || ''),
        received_at: String(r.received_at || ''),
        status: String(r.status || 'Unreplied'),
        reply_text: String(r.reply_text || ''),
        msg_type: String(r.msg_type || 'comment'),
        parent_id: String(r.parent_id || ''),
        is_read: isRead,
        like_count: Number(r.like_count || 0) || 0,
        reply_count: Number(r.reply_count || 0) || 0,
        is_hidden: isTruthyDb(r.is_hidden),
        is_deleted: isTruthyDb(r.is_deleted),
        reported: isTruthyDb(r.reported),
        platform_reply_id: String(r.platform_reply_id || '')
    };
}

function inboxAllRows() {
    return (state.inbox || []).map(inboxNormalizeRow).filter(function (m) { return !!m.msg_id; });
}

function inboxFindRow(msgId) {
    var rows = inboxAllRows();
    for (var i = 0; i < rows.length; i++) {
        if (String(rows[i].msg_id) === String(msgId)) return rows[i];
    }
    return null;
}

/* ID aman untuk disisipkan ke handler onclick inline. */
function inboxIdAttr(id) {
    return String(id || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function inboxDateShort(v) {
    if (!v) return '';
    return String(v).split('T')[0];
}

/* ============================ backend probe ============================ */
/* Cek sekali per sesi apakah action GAS Inbox baru sudah live. Bila belum,
 * tampilkan banner kuning (bukan crash); balas via social-sync tetap jalan
 * karena jalurnya sudah lama ada. Hasil probe juga dipakai sebagai fallback
 * data bila bootstrap belum membawa baris inbox. */
async function inboxProbeBackend() {
    var ui = inboxUi();
    if (ui.backendProbed) return ui.backendReady;
    ui.backendProbed = true;
    try {
        var res = await apiPost('inbox_list', { brand: state.activeBrand || '' });
        if (res && res.success && Array.isArray(res.items)) {
            ui.backendReady = true;
            if ((!state.inbox || state.inbox.length === 0) && res.items.length > 0) {
                state.inbox = res.items;
            }
        } else {
            ui.backendReady = false;
        }
    } catch (e) {
        ui.backendReady = false;
    }
    var banner = document.getElementById('inbox-backend-banner');
    if (banner) banner.classList.toggle('hidden', ui.backendReady !== false);
    return ui.backendReady;
}

function inboxNeedBackend() {
    if (inboxUi().backendReady === false) {
        showToast('Fitur inbox baru belum aktif di server — minta deploy GAS Inbox.gs dulu.', true);
        return false;
    }
    return true;
}

/* ============================ sinkronisasi ============================= */

async function syncInboxFromApis() {
    const btn = document.getElementById('btn-sync-inbox');
    if (btn) { btn.innerText = "Menarik Komentar..."; btn.disabled = true; }
    inboxUi().syncErrors = [];

    try {
        await ensureFreshSession();
        const res = await fetch(apiUrl(`/social-sync?mode=sync_inbox&brand=${encodeURIComponent(state.activeBrand)}`), { headers: authHeaders() });
        const json = await safeJsonResponse(res);
        if (json.success) {
            var errs = (json.perPlatform || []).filter(function (p) { return p.error; });
            inboxUi().syncErrors = errs;
            if (errs.length > 0) {
                showToast(`Sinkronisasi selesai (${json.fetchedCount} komentar), tapi ${errs.length} platform gagal: ` + errs.map(function (p) { return p.platform; }).join(', ') + '.', true);
            } else {
                showToast(`Sinkronisasi selesai! ${json.fetchedCount} komentar diperiksa dari API.`);
            }
            await bootstrapApp();
        } else {
            showToast("Gagal sinkronisasi: " + (json.error || "Cek koneksi OAuth"), true);
        }
    } catch (e) {
        showToast("Error API Inbox: " + e.message, true);
    } finally {
        if (btn) { btn.innerHTML = `<i class="ph ph-arrows-clockwise"></i> Sinkronkan Komentar API`; btn.disabled = false; }
    }
}

/* Tarik balasan satu thread dari API platform (malas/lazy — hanya saat
 * thread dibuka dan jumlah balasan di platform melebihi yang tersimpan). */
async function loadInboxThreadReplies(msgId) {
    var item = inboxFindRow(msgId);
    if (!item) return;
    var btn = document.getElementById('btn-load-thread-replies');
    if (btn) { btn.disabled = true; btn.innerText = 'Memuat balasan...'; }
    try {
        await ensureFreshSession();
        var res = await fetch(apiUrl('/social-sync'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ mode: 'fetch_thread', msgId: msgId, platform: item.platform, brand: item.brand_name })
        });
        var json = await safeJsonResponse(res);
        if (json.success) {
            inboxUi().threadLoaded[String(msgId)] = true;
            if (json.added > 0) showToast(json.added + ' balasan baru dimuat dari ' + item.platform + '.');
            else if (json.unsupported) showToast(json.unsupported, true);
            else showToast('Tidak ada balasan baru dari ' + item.platform + '.');
            await bootstrapApp();
        } else {
            showToast('Gagal memuat balasan: ' + (json.error || 'Error'), true);
        }
    } catch (e) {
        showToast('Error memuat balasan: ' + e.message, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = 'Muat balasan dari ' + item.platform; }
    }
}

/* ============================ filter & urutan =========================== */

function setInboxType(type) {
    inboxUi().type = type;
    renderUnifiedInbox();
}

function setInboxFilter(status) {
    /* Kompat: pemanggil lama memakai 'Unreplied'/'Replied'. */
    var s = (status === 'Replied' || status === 'Unreplied') ? status : 'All';
    state.inboxFilter = s;
    inboxUi().status = s;
    renderUnifiedInbox();
}

function setInboxStatusFilter(status) {
    setInboxFilter(status);
}

function setInboxPlatform(v) {
    inboxUi().platform = v || 'ALL';
    renderUnifiedInbox();
}

function setInboxAccount(v) {
    inboxUi().account = v || 'ALL';
    renderUnifiedInbox();
}

function setInboxSort(v) {
    inboxUi().sort = v || 'newest';
    renderUnifiedInbox();
}

function setInboxSearch(v) {
    inboxUi().search = String(v || '').trim().toLowerCase();
    renderUnifiedInbox();
}

function inboxFilteredRows() {
    var ui = inboxUi();
    var rows = inboxAllRows();
    /* Hanya top-level di daftar (balasan tampil di dalam thread). */
    rows = rows.filter(function (m) { return !m.parent_id; });
    if (state.activeBrand !== 'ALL') rows = rows.filter(function (m) { return m.brand_name === state.activeBrand; });
    if (ui.type === 'comments') rows = rows.filter(function (m) { return m.msg_type !== 'dm'; });
    if (ui.type === 'dm') rows = rows.filter(function (m) { return m.msg_type === 'dm'; });
    if (ui.type === 'unread') rows = rows.filter(function (m) { return !m.is_read; });
    if (ui.status === 'Unreplied') rows = rows.filter(function (m) { return m.status === 'Unreplied'; });
    if (ui.status === 'Replied') rows = rows.filter(function (m) { return m.status === 'Replied'; });
    if (ui.platform !== 'ALL') rows = rows.filter(function (m) { return m.platform === ui.platform; });
    if (ui.account !== 'ALL') {
        var parts = String(ui.account).split('|');
        rows = rows.filter(function (m) { return m.brand_name === parts[0] && m.platform === parts[1]; });
    }
    if (ui.search) {
        rows = rows.filter(function (m) {
            return (m.sender_username + ' ' + m.comment_text + ' ' + m.post_title + ' ' + m.brand_name).toLowerCase().indexOf(ui.search) !== -1;
        });
    }
    rows.sort(function (a, b) {
        var d = String(a.received_at || '').localeCompare(String(b.received_at || ''));
        return ui.sort === 'oldest' ? d : -d;
    });
    return rows;
}

/* ============================ badge & render =========================== */

/* Badge = jumlah BELUM DIBACA (bukan lagi jumlah Unreplied — status balas
 * dan status baca kini terpisah). Dipakai refreshAllViews() supaya daftar
 * tidak di-render ulang saat view-nya tersembunyi. */
function updateInboxBadge() {
    const badge = document.getElementById('inbox-badge');
    if (!badge) return;
    var rows = inboxAllRows().filter(function (m) { return !m.parent_id; });
    if (state.activeBrand !== 'ALL') rows = rows.filter(function (m) { return m.brand_name === state.activeBrand; });
    var unreadCount = rows.filter(function (m) { return !m.is_read; }).length;
    if (unreadCount > 0) {
        badge.innerText = unreadCount;
        badge.classList.remove('hidden');
    } else {
        badge.classList.add('hidden');
    }
}

function inboxTabClass(active) {
    return active
        ? 'bg-gray-900 text-white px-4 py-2 rounded-full text-xs font-bold'
        : 'apple-btn-secondary px-4 py-2 rounded-full text-xs font-bold';
}

function inboxStatusChip(m) {
    if (m.is_deleted) return '<span class="text-xs font-bold text-red-600 bg-red-50 px-2 py-0.5 rounded-full">Dihapus</span>';
    if (m.is_hidden) return '<span class="text-xs font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full">Disembunyikan</span>';
    if (m.reported) return '<span class="text-xs font-bold text-red-600 bg-red-50 px-2 py-0.5 rounded-full">Dilaporkan</span>';
    if (m.status === 'Replied') return '<span class="text-xs font-bold text-green-700 bg-green-50 px-2 py-0.5 rounded-full">Sudah dibalas</span>';
    return '<span class="text-xs font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-full">Belum dibalas</span>';
}

function inboxUnreadDot(m) {
    return m.is_read ? '' : '<span class="inline-block w-2 h-2 rounded-full bg-blue-600" title="Belum dibaca"></span>';
}

function renderUnifiedInbox() {
    const container = document.getElementById('inbox-list-container');
    if (!container) return;
    var ui = inboxUi();
    updateInboxBadge();
    inboxProbeBackend();

    /* Perbarui label tab/filter (bila elemennya ada di view baru). */
    var tabMap = { all: 'tab-inbox-all', comments: 'tab-inbox-comments', dm: 'tab-inbox-dm', unread: 'tab-inbox-unread' };
    Object.keys(tabMap).forEach(function (k) {
        var el = document.getElementById(tabMap[k]);
        if (el) el.className = inboxTabClass(ui.type === k);
    });
    var stAll = document.getElementById('tab-inbox-status-all');
    var stUn = document.getElementById('tab-inbox-unreplied');
    var stRe = document.getElementById('tab-inbox-replied');
    if (stAll) stAll.className = inboxTabClass(ui.status === 'All');
    if (stUn) stUn.className = inboxTabClass(ui.status === 'Unreplied');
    if (stRe) stRe.className = inboxTabClass(ui.status === 'Replied');
    var pf = document.getElementById('inbox-filter-platform');
    if (pf) pf.value = ui.platform;
    var ac = document.getElementById('inbox-filter-account');
    if (ac) ac.value = ui.account;
    var so = document.getElementById('inbox-filter-sort');
    if (so) so.value = ui.sort;
    var sr = document.getElementById('inbox-search');
    if (sr && document.activeElement !== sr) sr.value = ui.search;

    /* Status Instagram di kotak status platform (dinamis — jangan biarkan
     * teks "belum terhubung" basi setelah Ferry menghubungkan IG). */
    var igStatus = document.getElementById('inbox-ig-status');
    if (igStatus) {
        var igConn = (state.connections || []).find(function (c) { return c.platform === 'Instagram'; });
        igStatus.innerText = igConn
            ? ('terhubung (@' + (igConn.username || '?') + ')')
            : 'belum terhubung di ContentPlanz';
    }

    /* Isi opsi akun (pasangan brand+platform yang ada di data). */
    if (ac) {
        var pairs = {};
        inboxAllRows().forEach(function (m) {
            if (!m.parent_id) pairs[m.brand_name + '|' + m.platform] = true;
        });
        var opts = '<option value="ALL">Semua akun</option>';
        Object.keys(pairs).sort().forEach(function (k) {
            var p = k.split('|');
            opts += `<option value="${esc(k)}">${esc(p[1])} — ${esc(p[0])}</option>`;
        });
        if (ac.innerHTML !== opts) ac.innerHTML = opts;
        ac.value = ui.account;
    }

    /* Error sinkronisasi per platform (jujur, bukan diam-diam). */
    var errBox = document.getElementById('inbox-sync-errors');
    if (errBox) {
        if (ui.syncErrors.length > 0) {
            errBox.innerHTML = ui.syncErrors.map(function (p) {
                return `<p class="text-xs text-amber-700">Sinkronisasi ${esc(p.platform)} gagal: ${esc(p.error || 'error tidak diketahui')} — data lama tetap ditampilkan.</p>`;
            }).join('');
            errBox.classList.remove('hidden');
        } else {
            errBox.innerHTML = '';
            errBox.classList.add('hidden');
        }
    }

    /* Tab DM: belum ada sumber DM — tampilkan status jujur. */
    if (ui.type === 'dm') {
        container.innerHTML = `
            <div class="apple-card p-6 space-y-2">
                <h4 class="font-bold text-base text-gray-900">DM belum tersedia</h4>
                <p class="text-xs text-gray-500 leading-relaxed">Tidak ada DM yang bisa dibaca lewat API resmi saat ini:</p>
                <ul class="text-xs text-gray-500 leading-relaxed list-disc pl-5 space-y-1">
                    <li><b>Instagram:</b> butuh scope instagram_manage_messages + Page terhubung (belum diminta).</li>
                    <li><b>Threads:</b> Threads API tidak menyediakan endpoint DM.</li>
                    <li><b>YouTube:</b> tidak punya DM.</li>
                    <li><b>TikTok / Facebook:</b> komentar dan DM belum bisa dibaca (lihat kotak status platform di atas).</li>
                </ul>
                <p class="text-xs text-gray-500">Begitu DM Instagram tersambung, pesan DM akan muncul di tab ini tanpa perubahan data.</p>
            </div>
        `;
        renderInboxThread();
        return;
    }

    var list = inboxFilteredRows();
    if (list.length === 0) {
        var emptyTitle = inboxAllRows().length === 0 ? 'Belum ada komentar' : 'Tidak ada pesan yang cocok';
        var emptyDesc = inboxAllRows().length === 0
            ? 'Klik "Sinkronkan Komentar API" untuk menarik komentar terbaru dari akun yang terhubung.'
            : 'Coba ubah filter atau kata kunci pencarian.';
        container.innerHTML = `
            <div class="apple-card p-12 text-center">
                <h4 class="font-bold text-base text-gray-900">${emptyTitle}</h4>
                <p class="text-xs text-gray-500 mt-1">${emptyDesc}</p>
            </div>
        `;
        renderInboxThread();
        return;
    }

    container.innerHTML = list.map(function (m) {
        var caps = inboxCapsFor(m.platform);
        var canRead = caps.read !== false;
        var unreadCls = m.is_read ? '' : 'border-blue-200 bg-blue-50/40';
        return `
            <div class="apple-card p-5 space-y-3 ${unreadCls} ${ui.selectedId === m.msg_id ? 'ring-2 ring-gray-900' : ''}">
                <div class="flex justify-between items-start gap-2 text-xs">
                    <button type="button" onclick="selectInboxThread('${inboxIdAttr(m.msg_id)}')" class="text-left font-bold text-gray-900 hover:underline cursor-pointer">
                        ${inboxUnreadDot(m)} ${esc(m.sender_username)} <span class="text-blue-600 font-semibold">• ${esc(m.platform)}</span> <span class="text-gray-400 font-normal">(${esc(m.brand_name)})</span>
                    </button>
                    <span class="text-gray-400 shrink-0">${inboxDateShort(m.received_at)}</span>
                </div>
                <button type="button" onclick="selectInboxThread('${inboxIdAttr(m.msg_id)}')" class="block w-full text-left cursor-pointer">
                    <p class="text-sm text-gray-800 bg-gray-50 p-3 rounded-xl">"${esc(m.comment_text)}"</p>
                </button>
                <p class="text-[11px] text-gray-400">Di: ${esc(m.post_title || m.post_id || '-')}</p>
                <div class="flex flex-wrap items-center gap-2">
                    ${inboxStatusChip(m)}
                    ${m.like_count > 0 ? `<span class="text-xs text-gray-500">♥ ${m.like_count}</span>` : ''}
                    ${m.reply_count > 0 ? `<span class="text-xs text-gray-500">↩ ${m.reply_count} balasan</span>` : ''}
                    <span class="flex-1"></span>
                    <button type="button" onclick="selectInboxThread('${inboxIdAttr(m.msg_id)}')" class="text-xs font-bold text-blue-600 hover:underline cursor-pointer">Buka percakapan</button>
                    ${m.is_read
                        ? `<button type="button" onclick="inboxMarkUnread('${inboxIdAttr(m.msg_id)}')" class="text-xs font-bold text-gray-500 hover:underline cursor-pointer">Tandai belum dibaca</button>`
                        : `<button type="button" onclick="inboxMarkRead('${inboxIdAttr(m.msg_id)}')" class="text-xs font-bold text-gray-500 hover:underline cursor-pointer">Tandai dibaca</button>`}
                    ${canRead ? '' : `<span class="text-[11px] text-amber-700">${esc(caps.reason || 'Belum bisa dibaca.')}</span>`}
                </div>
            </div>
        `;
    }).join('');

    renderInboxThread();
}

/* ============================ thread ============================== */

function inboxThreadChildren(rootId, selectedId) {
    var rows = inboxAllRows();
    var kids = rows.filter(function (m) {
        return String(m.parent_id) === String(rootId) || String(m.parent_id) === String(selectedId);
    });
    var seen = {};
    kids = kids.filter(function (m) {
        if (seen[m.msg_id] || String(m.msg_id) === String(selectedId)) return false;
        seen[m.msg_id] = true;
        return true;
    });
    kids.sort(function (a, b) { return String(a.received_at || '').localeCompare(String(b.received_at || '')); });
    return kids;
}

function selectInboxThread(msgId) {
    var ui = inboxUi();
    ui.selectedId = String(msgId);
    var item = inboxFindRow(msgId);
    if (item && !item.is_read) {
        /* Tandai dibaca diam-diam saat dibuka (best-effort; gagal = toast
         * hanya bila backend sudah live, supaya tidak berisik sebelum deploy). */
        if (ui.backendReady) {
            apiPost('inbox_mark_read', { msgId: msgId }).then(function (res) {
                if (res && res.success) {
                    var rows = state.inbox || [];
                    rows.forEach(function (r) { if (String(r.msg_id) === String(msgId)) r.is_read = '1'; });
                    updateInboxBadge();
                }
            });
        }
        /* (Status dibaca lokal hanya berubah lewat penulisan state.inbox di
         * atas — item di sini adalah salinan ternormalisasi.) */
    }
    renderUnifiedInbox();
    var wrap = document.getElementById('inbox-thread-container');
    if (wrap) wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function closeInboxThread() {
    inboxUi().selectedId = null;
    renderUnifiedInbox();
}

function inboxActionBtn(msgId, action, label, icon, enabled, reason) {
    if (!enabled) {
        return `<button type="button" disabled title="${esc(reason || 'Tidak didukung API platform ini.')}" class="text-xs font-bold text-gray-300 cursor-not-allowed">${icon} ${label}</button>`;
    }
    return `<button type="button" onclick="inboxModerate('${inboxIdAttr(msgId)}', '${action}')" class="text-xs font-bold text-gray-600 hover:text-gray-900 cursor-pointer">${icon} ${label}</button>`;
}

function renderInboxThread() {
    var wrap = document.getElementById('inbox-thread-container');
    var listWrap = document.getElementById('inbox-list-wrap');
    var ui = inboxUi();
    if (!wrap) return;
    var item = ui.selectedId ? inboxFindRow(ui.selectedId) : null;
    if (!item) {
        wrap.innerHTML = '';
        wrap.classList.add('hidden');
        if (listWrap) listWrap.classList.remove('hidden');
        return;
    }
    wrap.classList.remove('hidden');
    /* Mobile: thread menggantikan daftar; desktop: berdampingan. */
    if (listWrap) listWrap.classList.add('hidden', 'md:block');

    var caps = inboxCapsFor(item.platform);
    var rootId = item.parent_id || item.msg_id;
    var root = inboxFindRow(rootId) || item;
    var kids = inboxThreadChildren(rootId, item.msg_id);
    var ancestors = [];
    if (item.parent_id && String(root.msg_id) !== String(item.msg_id)) {
        ancestors.push(root);
    }
    var needMore = item.reply_count > kids.length && !ui.threadLoaded[String(item.msg_id)];

    var childHtml = kids.map(function (k) {
        var kc = inboxCapsFor(k.platform);
        return `
            <div class="ml-4 pl-3 border-l-2 border-gray-200 space-y-1 py-2">
                <p class="text-xs"><span class="font-bold text-gray-900">${esc(k.sender_username)}</span> <span class="text-gray-400">${inboxDateShort(k.received_at)}</span> ${k.is_hidden ? '<span class="text-amber-700 font-bold">• Disembunyikan</span>' : ''}</p>
                <p class="text-sm text-gray-800">"${esc(k.comment_text)}"</p>
                <div class="flex gap-3">
                    ${inboxActionBtn(k.msg_id, 'like', 'Suka', '♥', kc.like, kc.likeReason || kc.reason)}
                    ${k.is_hidden
                        ? inboxActionBtn(k.msg_id, 'unhide', 'Tampilkan', '👁', kc.hide, kc.reason)
                        : inboxActionBtn(k.msg_id, 'hide', 'Sembunyikan', '👁', kc.hide, kc.reason)}
                </div>
            </div>
        `;
    }).join('');

    var replyBox = '';
    if (caps.reply) {
        replyBox = `
            <div class="space-y-2 pt-2">
                <label class="apple-label">Balasan ke ${esc(item.sender_username)} (${esc(item.platform)})</label>
                <textarea id="inbox-thread-reply-text" rows="3" class="apple-input text-sm" placeholder="Tulis balasan... (terkirim langsung ke ${esc(item.platform)})"></textarea>
                <div id="inbox-ai-draft-note" class="text-[11px] text-gray-400"></div>
                <div class="flex flex-wrap gap-2">
                    <button type="button" onclick="sendInboxReply('${inboxIdAttr(item.msg_id)}')" class="bg-gray-900 text-white px-4 py-2 rounded-xl text-xs font-bold cursor-pointer">Kirim balasan</button>
                    <button type="button" onclick="inboxAiDraft('${inboxIdAttr(item.msg_id)}')" id="btn-inbox-ai-draft" class="apple-btn-secondary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer">✦ Buat draf dengan AI</button>
                    <select id="inbox-ai-tone" class="apple-input text-xs w-auto">
                        <option value="ramah">Nada: ramah</option>
                        <option value="profesional">Nada: profesional</option>
                        <option value="santai">Nada: santai</option>
                    </select>
                </div>
                <p class="text-[11px] text-gray-400">Draf AI memakai kuota Planz AI (60 request / 24 jam, dipakai bersama). Draf bisa diedit sebelum dikirim.</p>
            </div>
        `;
    } else {
        replyBox = `<p class="text-xs text-amber-700 pt-2">${esc(caps.reason || 'Balasan tidak didukung untuk platform ini.')}</p>`;
    }

    wrap.innerHTML = `
        <div class="apple-card p-5 space-y-4">
            <div class="flex justify-between items-center">
                <h4 class="font-bold text-sm text-gray-900">Percakapan</h4>
                <button type="button" onclick="closeInboxThread()" class="text-xs font-bold text-gray-500 hover:underline cursor-pointer">✕ Tutup</button>
            </div>
            ${ancestors.map(function (a) {
                return `<div class="bg-gray-50 p-3 rounded-xl"><p class="text-xs text-gray-500">Komentar induk — <b>${esc(a.sender_username)}</b>:</p><p class="text-sm text-gray-700">"${esc(a.comment_text)}"</p></div>`;
            }).join('')}
            <div class="space-y-2">
                <div class="flex justify-between items-start gap-2 text-xs">
                    <span class="font-bold text-gray-900">${esc(item.sender_username)} <span class="text-blue-600">• ${esc(item.platform)}</span> <span class="text-gray-400 font-normal">(${esc(item.brand_name)})</span></span>
                    <span class="text-gray-400">${inboxDateShort(item.received_at)}</span>
                </div>
                <p class="text-sm text-gray-800 bg-gray-50 p-3 rounded-xl">"${esc(item.comment_text)}"</p>
                <p class="text-[11px] text-gray-400">Di: ${esc(item.post_title || item.post_id || '-')}</p>
                <div class="flex flex-wrap items-center gap-3">
                    ${inboxStatusChip(item)}
                    ${item.like_count > 0 ? `<span class="text-xs text-gray-500">♥ ${item.like_count}</span>` : ''}
                    ${item.reply_count > 0 ? `<span class="text-xs text-gray-500">↩ ${item.reply_count} balasan</span>` : ''}
                    ${item.is_read
                        ? `<button type="button" onclick="inboxMarkUnread('${inboxIdAttr(item.msg_id)}')" class="text-xs font-bold text-gray-500 hover:underline cursor-pointer">Tandai belum dibaca</button>`
                        : `<button type="button" onclick="inboxMarkRead('${inboxIdAttr(item.msg_id)}')" class="text-xs font-bold text-gray-500 hover:underline cursor-pointer">Tandai dibaca</button>`}
                </div>
                <div class="flex flex-wrap gap-3 pt-1">
                    ${inboxActionBtn(item.msg_id, 'like', 'Suka', '♥', caps.like, caps.likeReason || caps.reason)}
                    ${item.is_hidden
                        ? inboxActionBtn(item.msg_id, 'unhide', 'Tampilkan lagi', '👁', caps.hide, caps.reason)
                        : inboxActionBtn(item.msg_id, 'hide', 'Sembunyikan', '👁', caps.hide, caps.reason)}
                    ${inboxActionBtn(item.msg_id, 'delete', 'Hapus', '🗑', caps.delete, caps.deleteReason || caps.reason)}
                    ${inboxActionBtn(item.msg_id, 'report', 'Laporkan', '⚑', caps.report, caps.reason)}
                </div>
                <p class="text-[11px] text-gray-400">Laporkan: menandai komentar di Inbox dan menyembunyikannya bila API platform mengizinkan. Hapus bersifat permanen di platform.</p>
            </div>
            ${item.status === 'Replied' && item.reply_text ? `<div class="bg-green-50 p-3 rounded-xl"><p class="text-xs text-green-700 font-semibold">✓ Balasan kamu: "${esc(item.reply_text)}"</p></div>` : ''}
            ${kids.length > 0 ? `<div><p class="text-xs font-bold text-gray-500 mb-1">Balasan (${kids.length} tersimpan):</p>${childHtml}</div>` : ''}
            ${needMore ? `<button type="button" onclick="loadInboxThreadReplies('${inboxIdAttr(item.msg_id)}')" id="btn-load-thread-replies" class="apple-btn-secondary px-4 py-2 rounded-xl text-xs font-bold cursor-pointer">Muat balasan dari ${esc(item.platform)}</button>` : ''}
            ${replyBox}
        </div>
    `;
}

/* ============================ balas & AI =============================== */

async function sendInboxReply(msgId) {
    var input = document.getElementById('inbox-thread-reply-text')
        || document.getElementById('reply-input-' + msgId);
    if (!input || !input.value.trim()) return;
    var replyText = input.value.trim();
    /* platform/brand diambil dari state, bukan disisipkan ke string
     * onclick — nama brand bisa mengandung ' yang merusak handler. */
    var item = inboxFindRow(msgId) || {};
    var platform = item.platform || '';
    var brandName = item.brand_name || '';
    var caps = inboxCapsFor(platform);
    if (!caps.reply) {
        showToast(caps.reason || 'Balasan tidak didukung untuk platform ini.', true);
        return;
    }
    var btn = input.parentElement ? input.parentElement.querySelector('button') : null;
    if (btn) btn.disabled = true;
    try {
        /* Balas ke thread: YouTube/Instagram menempelkan balasan ke komentar
         * top-level; Threads bisa membalas balasan mana pun (reply_to_id).
         * social-sync yang menyelesaikan target akhirnya. */
        await ensureFreshSession();
        var res = await fetch(apiUrl('/social-sync'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
                mode: 'send_reply',
                msgId: msgId,
                rootId: item.parent_id || msgId,
                platform: platform,
                brand: brandName,
                replyText: replyText
            })
        });
        var json = await safeJsonResponse(res);
        if (json.success) {
            showToast(json.apiSent ? `Balasan terkirim langsung ke ${platform}!` : 'Balasan disimpan di antrean.');
            input.value = '';
            bootstrapApp();
        } else {
            showToast('Gagal membalas: ' + (json.error || 'Error'), true);
        }
    } catch (e) {
        showToast('Error membalas: ' + e.message, true);
    } finally {
        if (btn) btn.disabled = false;
    }
}

/* Draf balasan AI dari konteks percakapan — jalur Gemini Planz AI
 * (GAS inbox_ai_draft, kuota dipakai bersama Planz AI). */
async function inboxAiDraft(msgId) {
    if (!inboxNeedBackend()) return;
    var item = inboxFindRow(msgId);
    if (!item) return;
    var btn = document.getElementById('btn-inbox-ai-draft');
    var note = document.getElementById('inbox-ai-draft-note');
    var toneEl = document.getElementById('inbox-ai-tone');
    if (btn) { btn.disabled = true; btn.innerText = 'Membuat draf...'; }
    if (note) note.innerText = '';
    try {
        var res = await apiPost('inbox_ai_draft', {
            msgId: msgId,
            brand: item.brand_name || '',
            tone: toneEl ? toneEl.value : 'ramah'
        });
        if (res && res.success && res.draft) {
            var ta = document.getElementById('inbox-thread-reply-text');
            if (ta) { ta.value = res.draft; ta.focus(); }
            if (note) {
                note.innerText = res.quota
                    ? 'Draf dibuat oleh Planz AI. Sisa kuota hari ini: ' + res.quota.remaining + '/' + res.quota.limit + '.'
                    : 'Draf dibuat oleh Planz AI. Periksa sebelum dikirim.';
            }
        } else {
            showToast('Gagal membuat draf: ' + ((res && res.error) || 'Error'), true);
        }
    } catch (e) {
        showToast('Error draf AI: ' + e.message, true);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = '✦ Buat draf dengan AI'; }
    }
}

/* ====================== baca / moderasi ================================ */

async function inboxMarkRead(msgId) {
    if (!inboxNeedBackend()) return;
    var res = await apiPost('inbox_mark_read', { msgId: msgId });
    if (res && res.success) {
        (state.inbox || []).forEach(function (r) { if (String(r.msg_id) === String(msgId)) r.is_read = '1'; });
        renderUnifiedInbox();
    } else {
        showToast('Gagal menandai dibaca: ' + ((res && res.error) || 'Error'), true);
    }
}

async function inboxMarkUnread(msgId) {
    if (!inboxNeedBackend()) return;
    var res = await apiPost('inbox_mark_unread', { msgId: msgId });
    if (res && res.success) {
        (state.inbox || []).forEach(function (r) { if (String(r.msg_id) === String(msgId)) r.is_read = '0'; });
        renderUnifiedInbox();
    } else {
        showToast('Gagal menandai belum dibaca: ' + ((res && res.error) || 'Error'), true);
    }
}

async function inboxMarkAllRead() {
    if (!inboxNeedBackend()) return;
    var res = await apiPost('inbox_mark_all_read', { brand: state.activeBrand || '' });
    if (res && res.success) {
        showToast((res.marked || 0) + ' pesan ditandai sudah dibaca.');
        bootstrapApp();
    } else {
        showToast('Gagal menandai semua dibaca: ' + ((res && res.error) || 'Error'), true);
    }
}

/* Moderasi via /api/social-sync (mode inbox_action): API platform dulu,
 * Sheet sesudahnya. Aksi yang tidak didukung API tidak pernah dipanggil —
 * tombolnya sudah nonaktif; pemanggilan langsung tetap ditolak di sini dan
 * di server. Hapus/Laporkan memakai dialog in-app (confirmDialog),
 * bukan confirm() native. */
async function inboxModerate(msgId, action) {
    var item = inboxFindRow(msgId);
    if (!item) return;
    var caps = inboxCapsFor(item.platform);
    var allowed = { like: caps.like, unlike: caps.like, hide: caps.hide, unhide: caps.hide, delete: caps.delete, report: caps.report }[action];
    if (!allowed) {
        var reason = action === 'delete' ? (caps.deleteReason || caps.reason)
            : action === 'like' || action === 'unlike' ? (caps.likeReason || caps.reason)
            : (caps.reason || 'Aksi ini tidak didukung API platform ini.');
        showToast(reason || 'Aksi ini tidak didukung API platform ini.', true);
        return;
    }
    if (action === 'delete') {
        var okDel = (typeof confirmDialog === 'function')
            ? await confirmDialog('Hapus komentar ini dari ' + item.platform + ' secara permanen? Tindakan ini tidak bisa dibatalkan.', 'Ya, hapus')
            : true;
        if (!okDel) return;
    }
    if (action === 'report') {
        var okRep = (typeof confirmDialog === 'function')
            ? await confirmDialog('Laporkan komentar ini? Komentar ditandai di Inbox dan disembunyikan bila API ' + item.platform + ' mengizinkan.', 'Ya, laporkan')
            : true;
        if (!okRep) return;
    }
    try {
        await ensureFreshSession();
        var res = await fetch(apiUrl('/social-sync'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ mode: 'inbox_action', msgId: msgId, platform: item.platform, brand: item.brand_name, action: action })
        });
        var json = await safeJsonResponse(res);
        if (json.success) {
            if (json.apiApplied) showToast(json.message || 'Berhasil.');
            else showToast((json.message || 'Ditandai di Inbox.') + ' (API platform tidak mengubah apa-apa)', false);
            /* Suka: YouTube tidak mengembalikan hitungan baru — naikkan lokal. */
            if ((action === 'like' || action === 'unlike') && json.apiApplied) {
                (state.inbox || []).forEach(function (r) {
                    if (String(r.msg_id) === String(msgId)) {
                        r.like_count = Math.max(0, (Number(r.like_count || 0) || 0) + (action === 'like' ? 1 : -1));
                    }
                });
            }
            bootstrapApp();
        } else if (json.unsupported) {
            showToast(json.unsupported, true);
        } else {
            showToast('Gagal: ' + (json.error || 'Error'), true);
        }
    } catch (e) {
        showToast('Error moderasi: ' + e.message, true);
    }
}
