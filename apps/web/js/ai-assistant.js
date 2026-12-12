// ContentPlan — js/ai-assistant.js
// Planz AI: asisten chat AI di dalam aplikasi (ala Kala di Skala).
// Dipecah dari pola public/js/*.js lain: script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
//
// ARSITEKTUR (lihat gas/AiAgent.gs):
// - Satu panggilan Gemini per pesan, di GAS (action 'ai_chat'), dengan
//   konteks Brand DNA + rencana + analitik yang dihitung server-side.
// - Tool "find_reference": Gemini hanya mengembalikan query; pencarian
//   Apify dijalankan DI SINI lewat wiring Ideas & Trends yang sudah ada
//   (isi #ideas-query lalu searchIdeas()).
// - Tool "draft_post": draf dikembalikan terstruktur; tombol di bubble
//   chat menyimpan via action 'save_composer_post' yang sudah ada, atau
//   membuka composer dengan field terisi.
// - Kuota 60 request / 24 jam (server-side, per username dari sesi).
//   Sisa kuota ditampilkan di header chat dan diperbarui tiap respons.
// - Hapus percakapan memakai confirmDialog() in-app (core.js), BUKAN
//   confirm() native.
// - Bila GAS belum di-deploy / proxy belum mengizinkan action AI, view
//   menampilkan banner kuning (bukan crash) — pola yang sama dengan
//   halaman Projects (Kanban).

let aiState = {
    conversations: [],
    activeId: null,
    activeTitle: '',
    messages: [],
    quota: null,
    sending: false,
    backendOk: null, // null = belum dicek, true/false = hasil cek
    loaded: false
};

const AI_SUGGESTIONS = [
    { label: 'Buatkan draf post', prompt: 'Buatkan draf postingan untuk brand ini.' },
    { label: 'Cari ide konten', prompt: 'Carikan saya 7 ide konten untuk minggu ini.' },
    { label: 'Tulis caption', prompt: 'Tuliskan caption yang menarik untuk postingan terbaru saya.' },
    { label: 'Tulis skrip', prompt: 'Tuliskan skrip video pendek (30-60 detik) untuk brand ini.' },
    { label: 'Cari referensi', prompt: 'Carikan referensi konten yang sedang tren untuk niche brand ini.' },
    { label: 'Jelaskan analitik saya', prompt: 'Jelaskan performa analitik brand ini dan beri saran.' },
    { label: 'Content plan 7 hari', prompt: 'Buatkan content plan 7 hari ke depan untuk brand ini.' }
];

/* Self-register ke core.js (idempotent, pola yang sama dengan
 * registerProjectsView() di projects.js): tanpa ini navigate('aiassistant')
 * tidak menemukan renderer dan ALL_VIEWS tidak mengenal view ini.
 * Judul header 'Planz AI' tetap butuh entri di peta titles core.js
 * (lihat INTEGRATION-SPEC.md) — fallback-nya menampilkan 'aiassistant'. */
function registerAiAssistantView() {
    try {
        if (typeof ALL_VIEWS !== 'undefined' && ALL_VIEWS.indexOf('aiassistant') < 0) ALL_VIEWS.push('aiassistant');
        if (typeof VIEW_RENDERERS !== 'undefined' && !VIEW_RENDERERS.aiassistant) {
            VIEW_RENDERERS.aiassistant = () => { renderAiAssistant(); };
        }
    } catch (e) { /* core.js belum dimuat — navigate akan gagal halus */ }
}
registerAiAssistantView();

function aiQuotaText() {
    if (!aiState.quota) return 'Kuota: –/60';
    return 'Sisa kuota: ' + aiState.quota.remaining + '/' + aiState.quota.limit + ' per 24 jam';
}

function aiSetBackendBanner(show) {
    const el = document.getElementById('ai-backend-banner');
    if (el) el.classList.toggle('hidden', !show);
}

function aiSetQuotaBadge() {
    const el = document.getElementById('ai-quota-badge');
    if (el) el.innerText = aiQuotaText();
}

async function renderAiAssistant() {
    aiSetQuotaBadge();
    renderAiSuggestions();
    if (!aiState.loaded) {
        aiState.loaded = true;
        await aiLoadConversations();
    }
    renderAiConversationList();
    renderAiMessages();
}

/* Daftar percakapan di sidebar view. */
function renderAiConversationList() {
    const list = document.getElementById('ai-conv-list');
    if (!list) return;
    if (aiState.backendOk === false) {
        list.innerHTML = '<p class="text-xs text-gray-500 px-1">Riwayat belum bisa dimuat — Planz AI belum aktif di server.</p>';
        return;
    }
    if (aiState.conversations.length === 0) {
        list.innerHTML = '<p class="text-xs text-gray-500 px-1">Belum ada percakapan. Mulai chat baru di bawah.</p>';
        return;
    }
    list.innerHTML = aiState.conversations.map(c => {
        const active = String(c.conversationId) === String(aiState.activeId);
        return '<div class="flex items-center gap-1 ' + (active ? 'bg-indigo-50 border-indigo-200' : 'bg-white border-gray-100') + ' border rounded-xl px-2.5 py-2">'
            + '<button type="button" onclick="aiOpenConversation(\'' + esc(String(c.conversationId)) + '\')" class="flex-1 min-w-0 text-left">'
            + '<span class="block text-xs font-bold text-gray-800 truncate">' + esc(c.title || '(tanpa judul)') + '</span>'
            + '<span class="block text-[10px] text-gray-400">' + esc(c.brand || '') + (c.updatedAt ? ' • ' + esc(String(c.updatedAt).slice(0, 10)) : '') + '</span>'
            + '</button>'
            + '<button type="button" onclick="aiDeleteConversation(\'' + esc(String(c.conversationId)) + '\', \'' + esc((c.title || '').replace(/'/g, '')) + '\')" title="Hapus percakapan" class="text-gray-400 hover:text-red-600 px-1 text-sm leading-none"><i class="ph ph-trash"></i></button>'
            + '</div>';
    }).join('');
}

/* Chip saran di atas kolom chat. */
function renderAiSuggestions() {
    const wrap = document.getElementById('ai-suggestions');
    if (!wrap || wrap.childElementCount > 0) return;
    wrap.innerHTML = AI_SUGGESTIONS.map(s =>
        '<button type="button" onclick="aiSendSuggestion(this)" data-prompt="' + esc(s.prompt) + '" class="text-xs font-bold bg-white border border-gray-200 hover:border-indigo-300 hover:text-indigo-700 text-gray-700 px-3 py-1.5 rounded-full cursor-pointer whitespace-nowrap">' + esc(s.label) + '</button>'
    ).join('');
}

function aiSendSuggestion(btn) {
    const input = document.getElementById('ai-input');
    if (input) input.value = btn.getAttribute('data-prompt') || '';
    sendAiMessage();
}

function aiNewConversation() {
    aiState.activeId = null;
    aiState.activeTitle = '';
    aiState.messages = [];
    renderAiConversationList();
    renderAiMessages();
    const input = document.getElementById('ai-input');
    if (input) input.focus();
}

async function aiLoadConversations() {
    const res = await apiPost('ai_list_conversations', {});
    if (res && res.success) {
        aiState.backendOk = true;
        aiState.conversations = res.conversations || [];
        if (res.quota) aiState.quota = res.quota;
        aiSetBackendBanner(false);
    } else {
        /* Action belum dikenal (GAS belum deploy) atau proxy 403: tampilkan
         * banner, jangan crash. Pesan error mentah tidak ditampilkan ke
         * user — banner sudah menjelaskan langkahnya. */
        aiState.backendOk = false;
        aiState.conversations = [];
        aiSetBackendBanner(true);
    }
    aiSetQuotaBadge();
    renderAiConversationList();
}

async function aiOpenConversation(conversationId) {
    const res = await apiPost('ai_get_conversation', { conversationId });
    if (res && res.success) {
        aiState.activeId = conversationId;
        aiState.activeTitle = res.title || '';
        aiState.messages = (res.messages || []).map(m => ({
            role: m.role, content: m.content, tool: m.tool || '', toolData: m.toolData || null
        }));
        if (res.quota) { aiState.quota = res.quota; aiSetQuotaBadge(); }
        renderAiConversationList();
        renderAiMessages();
    } else {
        showToast('Gagal membuka percakapan: ' + ((res && res.error) || 'Error'), true);
    }
}

/* Hapus percakapan — dialog in-app (confirmDialog core.js), bukan confirm native. */
async function aiDeleteConversation(conversationId, title) {
    const ok = await confirmDialog('Hapus percakapan "' + (title || 'ini') + '" beserta semua pesannya? Tindakan ini tidak bisa dibatalkan.', 'Ya, hapus');
    if (!ok) return;
    const res = await apiPost('ai_delete_conversation', { conversationId });
    if (res && res.success) {
        aiState.conversations = aiState.conversations.filter(c => String(c.conversationId) !== String(conversationId));
        if (String(aiState.activeId) === String(conversationId)) aiNewConversation();
        renderAiConversationList();
        showToast('Percakapan dihapus.');
    } else {
        showToast('Gagal menghapus: ' + ((res && res.error) || 'Error'), true);
    }
}

/* ------------------------------ render chat ------------------------------- */

function aiBubbleHtml(msg) {
    const isUser = msg.role === 'user';
    const wrapCls = isUser ? 'justify-end' : 'justify-start';
    const bubbleCls = isUser
        ? 'bg-gray-900 text-white rounded-2xl rounded-br-md'
        : 'bg-white border border-gray-200 text-gray-800 rounded-2xl rounded-bl-md';
    let inner = '<p class="text-sm whitespace-pre-wrap leading-relaxed">' + esc(msg.content || '') + '</p>';
    if (!isUser && msg.tool) inner += aiToolCardHtml(msg);
    return '<div class="flex ' + wrapCls + '"><div class="max-w-[85%] px-3.5 py-2.5 ' + bubbleCls + '">' + inner + '</div></div>';
}

/* Kartu aksi di bawah balasan asisten, sesuai tool yang dipakai Gemini. */
function aiToolCardHtml(msg) {
    const td = msg.toolData || {};
    if (msg.tool === 'draft_post' && td.draft) {
        const d = td.draft;
        const idx = aiState.messages.indexOf(msg);
        return '<div class="mt-2 bg-indigo-50/70 border border-indigo-100 rounded-xl p-3 text-gray-800">'
            + '<p class="text-[11px] font-bold text-indigo-700 mb-1">DRAF POST — ' + esc(d.platform || '') + (d.pillar ? ' • ' + esc(d.pillar) : '') + '</p>'
            + '<p class="text-sm font-bold">' + esc(d.title || '') + '</p>'
            + '<p class="text-xs mt-1 whitespace-pre-wrap">' + esc(d.caption || '') + '</p>'
            + '<div class="flex flex-wrap gap-2 mt-2.5">'
            + '<button type="button" onclick="aiSaveDraft(' + idx + ')" class="bg-gray-900 text-white px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer">Simpan sebagai draf</button>'
            + '<button type="button" onclick="aiOpenDraftInComposer(' + idx + ')" class="bg-white border border-gray-300 px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer">Buka di Buat Post</button>'
            + '</div></div>';
    }
    if (msg.tool === 'content_ideas' && Array.isArray(td.ideas)) {
        return '<div class="mt-2 text-gray-800"><ol class="list-decimal ml-4 space-y-1 text-sm">'
            + td.ideas.map(i => '<li>' + esc(String(i)) + '</li>').join('') + '</ol></div>';
    }
    if (msg.tool === 'content_plan' && Array.isArray(td.plan)) {
        return '<div class="mt-2 text-gray-800 space-y-1.5">'
            + td.plan.map(p => '<p class="text-sm"><span class="font-bold">' + esc(String(p.day || '')) + ' • ' + esc(String(p.platform || '')) + ':</span> ' + esc(String(p.title || '')) + (p.caption_hint ? '<span class="text-gray-500"> — ' + esc(String(p.caption_hint)) + '</span>' : '') + '</p>').join('') + '</div>';
    }
    if (msg.tool === 'find_reference' && td.query) {
        const idx = aiState.messages.indexOf(msg);
        return '<div class="mt-2"><button type="button" onclick="aiFindReference(' + idx + ')" class="bg-indigo-600 text-white px-3 py-1.5 rounded-lg text-xs font-bold cursor-pointer">Cari referensi "' + esc(String(td.query)) + '" di Ide &amp; Tren</button></div>';
    }
    return '';
}

function renderAiMessages() {
    const box = document.getElementById('ai-messages');
    if (!box) return;
    if (aiState.messages.length === 0) {
        box.innerHTML = '<div class="text-center py-10 px-4">'
            + '<p class="text-2xl mb-2"><i class="ph-fill ph-sparkle text-indigo-500"></i></p>'
            + '<p class="font-bold text-sm text-gray-800">Halo, saya Planz AI.</p>'
            + '<p class="text-xs text-gray-500 mt-1 leading-relaxed">Saya bisa buatkan draf post, cari ide konten, tulis caption &amp; skrip, cari referensi tren, menjelaskan analitik, dan menyusun content plan — dari data brand kamu sendiri.</p>'
            + '</div>';
        return;
    }
    box.innerHTML = aiState.messages.map(aiBubbleHtml).join('');
    box.scrollTop = box.scrollHeight;
}

function aiTypingHtml() {
    return '<div class="flex justify-start" id="ai-typing"><div class="bg-white border border-gray-200 rounded-2xl rounded-bl-md px-3.5 py-2.5"><p class="text-sm text-gray-500">Planz AI sedang menulis…</p></div></div>';
}

/* ------------------------------- kirim ------------------------------------ */

async function sendAiMessage() {
    const input = document.getElementById('ai-input');
    if (!input || aiState.sending) return;
    const text = input.value.trim();
    if (!text) return;
    if (aiState.backendOk === false) {
        showToast('Planz AI belum aktif di server — perlu deploy GAS AiAgent.gs.', true);
        return;
    }
    aiState.sending = true;
    input.value = '';
    aiState.messages.push({ role: 'user', content: text, tool: '', toolData: null });
    renderAiMessages();
    const box = document.getElementById('ai-messages');
    if (box) { box.insertAdjacentHTML('beforeend', aiTypingHtml()); box.scrollTop = box.scrollHeight; }

    const res = await apiPost('ai_chat', {
        conversationId: aiState.activeId || '',
        message: text,
        brand: (state.activeBrand && state.activeBrand !== 'ALL') ? state.activeBrand : ''
    });

    const typing = document.getElementById('ai-typing');
    if (typing) typing.remove();
    aiState.sending = false;

    if (res && res.success) {
        if (res.conversationId && !aiState.activeId) {
            aiState.activeId = res.conversationId;
            /* Judul percakapan baru: ambil dari daftar saat refresh. */
            aiLoadConversations();
        }
        if (res.quota) { aiState.quota = res.quota; aiSetQuotaBadge(); }
        const toolData = {};
        if (res.draft) toolData.draft = res.draft;
        if (res.ideas) toolData.ideas = res.ideas;
        if (res.query) toolData.query = res.query;
        if (res.plan) toolData.plan = res.plan;
        aiState.messages.push({ role: 'assistant', content: res.reply || '', tool: res.tool || '', toolData });
        renderAiMessages();
    } else {
        /* Pesan pengguna tetap tampil (sudah tersimpan di GAS sebelum
         * Gemini dipanggil); balasan gagal ditampilkan sebagai toast +
         * bubble error ringan supaya konteks tidak hilang. */
        if (res && res.quota) { aiState.quota = res.quota; aiSetQuotaBadge(); }
        showToast((res && res.error) || 'Planz AI gagal menjawab.', true);
        aiState.messages.push({ role: 'assistant', content: 'Maaf, saya gagal menjawab barusan (' + ((res && res.error) || 'error tidak diketahui') + '). Coba kirim ulang pesannya.', tool: '', toolData: null });
        renderAiMessages();
    }
}

/* Enter = kirim, Shift+Enter = baris baru. */
function aiInputKeydown(e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAiMessage(); }
}

/* ------------------------- aksi tool dari bubble -------------------------- */

/* Simpan draf dari chat langsung ke CONTENTS (status Draft). */
async function aiSaveDraft(msgIdx) {
    const msg = aiState.messages[msgIdx];
    if (!msg || !msg.toolData || !msg.toolData.draft) return;
    const d = msg.toolData.draft;
    const brand = (state.activeBrand && state.activeBrand !== 'ALL') ? state.activeBrand : (state.brands[0] && state.brands[0].brand_name) || '';
    if (!brand) return showToast('Pilih atau buat brand dulu!', true);
    const today = localDateStr(new Date());
    const res = await apiPost('save_composer_post', {
        payload: {
            content_id: '',
            brand_name: brand,
            platform: d.platform || 'Instagram',
            content_pillar: d.pillar || '',
            content_status: 'Draft',
            content_title: d.title || '',
            caption: d.caption || '',
            thumbnail_url: '',
            scheduled_date: today,
            scheduled_time: '19:00'
        },
        autoQueue: false
    });
    if (res && res.success) {
        showToast('Draf tersimpan — lihat di Kalender.');
        await bootstrapApp();
    } else {
        showToast('Gagal menyimpan draf: ' + ((res && res.error) || 'Error'), true);
    }
}

/* Buka draf di composer supaya bisa diedit + dijadwalkan manual. */
function aiOpenDraftInComposer(msgIdx) {
    const msg = aiState.messages[msgIdx];
    if (!msg || !msg.toolData || !msg.toolData.draft) return;
    const d = msg.toolData.draft;
    openNewComposerPost();
    if (d.title) document.getElementById('comp-title').value = d.title;
    if (d.caption) document.getElementById('comp-caption').value = d.caption;
    if (d.platform) {
        const sel = document.getElementById('comp-platform');
        if (sel) {
            const wanted = String(d.platform);
            for (let i = 0; i < sel.options.length; i++) {
                if (sel.options[i].value.toLowerCase() === wanted.toLowerCase()) { sel.value = sel.options[i].value; break; }
            }
        }
    }
    if (d.pillar) {
        const pil = document.getElementById('comp-pillar');
        if (pil) pil.value = d.pillar;
    }
    updateLivePreview();
    navigate('composer');
}

/* find_reference: jalankan pencarian Ide & Tren yang sudah ada. */
function aiFindReference(msgIdx) {
    const msg = aiState.messages[msgIdx];
    const query = msg && msg.toolData && msg.toolData.query;
    if (!query) return;
    const input = document.getElementById('ideas-query');
    if (input) input.value = query;
    navigate('ideas');
    /* renderIdeasDashboard sudah menjaga nilai input (ideasCurrentQuery
     * membaca input dulu); panggil searchIdeas setelah view tampil. */
    setTimeout(() => { try { searchIdeas(); } catch (e) { showToast('Buka Ide & Tren lalu tekan Cari.', true); } }, 60);
}

/* --------------------- Improve writing (Compose) -------------------------- */
/* Dipanggil tombol di bawah #comp-caption (lihat INTEGRATION-SPEC.md).
 * Memakai action 'ai_improve' — jalur Gemini yang sama dengan caption AI,
 * dan memakan kuota Planz AI yang sama. Hasil MENGGANTIKAN isi caption. */

async function improveComposerWriting(mode, customInstruction) {
    const captionEl = document.getElementById('comp-caption');
    if (!captionEl) return;
    const text = captionEl.value.trim();
    if (!text) return showToast('Caption masih kosong — tulis dulu, baru diperbaiki.', true);
    if (mode === 'custom' && !(customInstruction || '').trim()) {
        const customInput = document.getElementById('comp-improve-custom');
        customInstruction = customInput ? customInput.value.trim() : '';
        if (!customInstruction) return showToast('Tulis dulu instruksinya, mis. "buat lebih lucu".', true);
    }
    const res = await apiPost('ai_improve', {
        text,
        mode,
        customInstruction: customInstruction || '',
        brand: document.getElementById('comp-brand') ? document.getElementById('comp-brand').value : ''
    });
    if (res && res.success) {
        if (res.quota) { aiState.quota = res.quota; aiSetQuotaBadge(); }
        captionEl.value = res.text || '';
        updateLivePreview();
        showToast('Caption diperbaiki oleh Planz AI.');
    } else {
        if (res && res.quota) { aiState.quota = res.quota; aiSetQuotaBadge(); }
        showToast('Gagal memperbaiki: ' + ((res && res.error) || 'Error'), true);
    }
}
