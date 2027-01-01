// ContentPlan — js/core.js
// Dipecah dari public/index.html baris 541-751. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
// LOGIN (Fase 3 migrasi, 2026-12-12): apiGet/apiPost membawa JWT
// Supabase Auth (Authorization: Bearer, lihat auth.js) ke API Worker;
// bootstrap hanya jalan setelah login (gate di DOMContentLoaded).
// Basis API dari js/config.js (apiUrl).
        const ALL_VIEWS = ['calendar', 'feeds', 'swipe', 'composer', 'inbox', 'automation', 'analytics', 'ideas', 'assets', 'brandcontext', 'settings'];
        /* Kalender membuka bulan BERJALAN (waktu lokal) — sebelumnya
         * calYear/calMonth di-hardcode November 2026. */
        const _nowLocal = new Date();
        let state = {
            activeBrand: 'ALL',
            brands: [],
            slots: [],
            contents: [],
            assets: [],
            connections: [],
            inbox: [],
            inboxFilter: 'Unreplied',

            /* Analitik per platform (2026-11-28): metrik Sheet dari bootstrap
             * + platform yang sedang dibuka di sub-page Analitik. */
            accountMetrics: [],
            contentMetrics: [],
            analyticsPlatform: 'ALL',
            feedOrders: {},               // P2: { 'brand|platform': [content_id...] } dari bootstrap
            feedPlatform: 'Instagram',
            liveFeeds: [],
            liveAnalytics: null,
            calYear: _nowLocal.getFullYear(),
            calMonth: _nowLocal.getMonth(),
            selectedPillars: []
        };
        let anChartInstance = null;

        /* Cache data live (feeds/analytics) per brand+platform + TTL 5 menit,
         * supaya bootstrapApp/ganti brand tidak memanggil API platform
         * berkali-kali. Tombol "Tarik" memaksa refresh (showNotif=true). */
        const LIVE_CACHE_TTL_MS = 5 * 60 * 1000;
        let _liveCache = { feeds: {}, analytics: {} };
        let _feedsAbort = null;
        let _analyticsAbort = null;

        function getLiveCache(kind, key) {
            const entry = _liveCache[kind] && _liveCache[kind][key];
            if (!entry) return null;
            if (Date.now() - entry.at > LIVE_CACHE_TTL_MS) { delete _liveCache[kind][key]; return null; }
            return entry.data;
        }

        function setLiveCache(kind, key, data) {
            if (!_liveCache[kind]) _liveCache[kind] = {};
            _liveCache[kind][key] = { data, at: Date.now() };
        }

        async function safeJsonResponse(res) {
            const txt = await res.text();
            try {
                return JSON.parse(txt);
            } catch (e) {
                return { success: false, error: txt.slice(0, 140) };
            }
        }

        /* BUG 5 (2026-11-29): apiGet dulu memanggil fetch() TANPA timeout —
         * kalau GAS cold-start / jaringan macet, promise tidak pernah settle
         * dan indikator "Syncing Sheets..." menggantung selamanya. timeoutMs
         * (opsional) membatalkan fetch lewat AbortController; hasilnya
         * { success:false, error:'timeout' } supaya pemanggil bisa
         * menampilkan status gagal + tombol coba lagi. */
        async function apiGet(endpoint, timeoutMs = 0) {
            const controller = timeoutMs > 0 ? new AbortController() : null;
            const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
            try {
                /* LOGIN: JWT Supabase Auth di setiap panggilan. */
                await ensureFreshSession();
                const url = apiUrl(`/gas-proxy?api=${encodeURIComponent(endpoint)}`);
                const res = await fetch(url, {
                    headers: authHeaders(),
                    signal: controller ? controller.signal : undefined
                });
                return await safeJsonResponse(res);
            } catch (err) {
                if (err && err.name === 'AbortError') return { success: false, error: 'timeout' };
                return { success: false, error: err.message };
            } finally {
                if (timer) clearTimeout(timer);
            }
        }

        async function apiPost(action, bodyObj = {}) {
            try {
                /* LOGIN: JWT Supabase Auth di setiap panggilan. */
                await ensureFreshSession();
                const res = await fetch(apiUrl('/gas-proxy'), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ action, ...bodyObj })
                });
                return await safeJsonResponse(res);
            } catch (err) {
                return { success: false, error: err.message };
            }
        }

        function showToast(msg, isError = false) {
            const toast = document.getElementById('app-toast');
            const icon = document.getElementById('app-toast-icon');
            const text = document.getElementById('app-toast-msg');
            text.innerText = msg;
            icon.className = isError
                ? 'ph-fill ph-warning-circle text-red-400 text-base'
                : 'ph-fill ph-check-circle text-green-400 text-base';
            toast.classList.remove('hidden');
            toast.classList.add('flex');
            setTimeout(() => {
                toast.classList.add('hidden');
                toast.classList.remove('flex');
            }, 3500);
        }

        /* Dialog konfirmasi di dalam app (pengganti confirm() bawaan browser).
         * Alasan: confirm() native di-dismiss otomatis (return false) oleh
         * browser headless/otomasi — tombol Hapus tampak tidak berfungsi dan
         * tidak ada dialog yang terlihat — dan tampilannya juga tidak
         * konsisten dengan UI app. Modal ini elemen DOM biasa: terlihat,
         * bisa diklik, dan bisa diverifikasi live. Mengembalikan Promise
         * boolean; pakai dengan await di semua aksi destruktif. */
        let _confirmResolve = null;
        function confirmDialog(message, okLabel) {
            return new Promise((resolve) => {
                if (_confirmResolve) _confirmResolve(false);
                _confirmResolve = resolve;
                document.getElementById('app-confirm-msg').innerText = message;
                document.getElementById('app-confirm-ok').innerText = okLabel || 'Ya, hapus';
                const modal = document.getElementById('app-confirm-modal');
                modal.classList.remove('hidden');
                modal.classList.add('flex');
            });
        }
        function _closeConfirmDialog(result) {
            const modal = document.getElementById('app-confirm-modal');
            if (modal) { modal.classList.add('hidden'); modal.classList.remove('flex'); }
            if (_confirmResolve) { const r = _confirmResolve; _confirmResolve = null; r(!!result); }
        }
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && _confirmResolve) _closeConfirmDialog(false);
        });

        function cleanTimeStr(val, fallback = '19:00') {
            if (!val) return fallback;
            const s = String(val).trim();
            const match = s.match(/(\d{1,2}:\d{2})/);
            if (match) {
                const parts = match[1].split(':');
                return parts[0].padStart(2, '0') + ':' + parts[1];
            }
            return fallback;
        }

        /* Tanggal lokal YYYY-MM-DD dari Date — BUKAN toISOString() (UTC):
         * sebelum 07:00 WIB, toISOString() masih tanggal kemarin. */
        function localDateStr(d) {
            const p = n => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
        }

        /* Escape HTML untuk SEMUA data dari Sheets/API sebelum disisipkan
         * lewat innerHTML — judul/caption/komentar/nama file bisa berisi
         * <, > atau " yang memecah markup atau menyisipkan HTML/JS. */
        function esc(v) {
            return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        }

        document.addEventListener("DOMContentLoaded", async () => {
            const params = new URLSearchParams(window.location.search);
            if (params.get('code') && params.get('state')) {
                window.location.href = apiUrl(`/oauth?code=${encodeURIComponent(params.get('code'))}&state=${encodeURIComponent(params.get('state'))}`);
                return;
            }
            if (params.get('oauth_success')) {
                const banner = document.getElementById('oauth-banner');
                document.getElementById('oauth-banner-text').innerText = `✓ Akun ${params.get('oauth_success')} berhasil terhubung via OAuth 2.0!`;
                banner.classList.remove('hidden');
                window.history.replaceState({}, document.title, "/dashboard");
            } else if (params.get('oauth_error')) {
                const banner = document.getElementById('oauth-banner');
                banner.className = "bg-red-600 text-white text-xs font-bold px-6 py-2.5 flex justify-between items-center";
                document.getElementById('oauth-banner-text').innerText = `Info OAuth: ${params.get('oauth_error')}`;
                banner.classList.remove('hidden');
                window.history.replaceState({}, document.title, "/dashboard");
            }
            /* LOGIN (Fase 3 migrasi): tautan undangan/reset kata sandi
             * Supabase Auth ditangani dulu (form atur kata sandi baru).
             * Selain itu tidak ada data yang dimuat sebelum login;
             * showApp() memanggil navigate('calendar') + bootstrapApp(),
             * yang me-render semua view lewat refreshAllViews(). */
            if (checkAuthHash()) return;
            const username = await validateSession();
            if (username) { showApp(username); }
            else { showLogin(); }
        });

        /* BUG 5 (2026-11-29): status sinkronisasi Sheets di footer sidebar.
         * Timeout 30 detik — lebih lama dari cold-start GAS yang wajar, tapi
         * tetap berakhir: sukses/gagal/timeout/throw SEMUA keluar dari status
         * "menyinkronkan" (try/finally), tidak ada lagi jalur yang menggantung.
         * Label Bahasa Indonesia; saat gagal, tombol "Coba lagi" muncul. */
        const SYNC_TIMEOUT_MS = 30000;
        let _bootstrapInFlight = false;

        function setSyncStatus(stateName, detailText) {
            const dot = document.getElementById('sync-status-dot');
            const statusText = document.getElementById('sync-status-text');
            const retryBtn = document.getElementById('sync-retry-btn');
            if (stateName === 'syncing') {
                if (dot) dot.className = 'w-2 h-2 rounded-full bg-amber-500 sync-pulse';
                if (statusText) statusText.innerText = 'Menyinkronkan data...';
                if (retryBtn) retryBtn.classList.add('hidden');
            } else if (stateName === 'done') {
                if (dot) dot.className = 'w-2 h-2 rounded-full bg-green-500';
                if (statusText) statusText.innerText = 'Sinkron selesai';
                if (retryBtn) retryBtn.classList.add('hidden');
            } else { /* 'error' */
                if (dot) dot.className = 'w-2 h-2 rounded-full bg-red-500';
                if (statusText) statusText.innerText = detailText || 'Gagal menyinkronkan';
                if (retryBtn) retryBtn.classList.remove('hidden');
            }
        }

        async function bootstrapApp() {
            /* Tombol Sync di header + aksi slot memanggil ini; jangan tumpuk
             * dua bootstrap — panggilan kedua akan me-reset indikator ke
             * "menyinkronkan" padahal yang pertama belum selesai. */
            if (_bootstrapInFlight) return;
            _bootstrapInFlight = true;
            setSyncStatus('syncing');
            try {
                const res = await apiGet('bootstrap', SYNC_TIMEOUT_MS);
                if (!res.success) {
                    setSyncStatus('error', res.error === 'timeout'
                        ? 'Waktu habis — coba lagi'
                        : 'Gagal menyinkronkan — coba lagi');
                    refreshAllViews();
                    return;
                }

                setSyncStatus('done');

            state.brands = res.brands || [];
            state.slots = res.slots || [];
            state.contents = res.contents || [];
            state.assets = res.assets || [];
            state.connections = (res.connections || []).filter(c => {
                const st = String(c.status || '').toLowerCase();
                return st !== 'disconnected' && st !== 'removed';
            });
            state.inbox = res.inbox || [];
            /* Analitik per platform: bootstrap adalah SATU-SATUNYA jalur baca
             * Sheet ke frontend (gas-proxy GET hanya mengizinkan "bootstrap";
             * POST "get_data" tidak ada di allowlist). Repo GAS mengembalikan
             * kunci metrics/accountMetrics; live v11 juga mengembalikan
             * keduanya. Tanpa ini, grafik pertumbuhan & likes/komentar
             * per konten tidak punya data. */
            state.accountMetrics = res.accountMetrics || [];
            state.contentMetrics = res.metrics || res.contentMetrics || [];
            /* P2: urutan feed tersimpan (FEED_LAYOUT) — ordered_ids kini
             * array jsonb asli (dulu string JSON); kunci per brand+platform. */
            state.feedOrders = {};
            (res.feedOrders || []).forEach(r => {
                const ids = asIdArray(r.ordered_ids);
                if (ids.length > 0) state.feedOrders[r.brand_name + '|' + r.platform] = ids;
            });
            if (typeof applyFeedOrder === 'function') applyFeedOrder();

            populateBrandDropdowns();
            populateComposerAssetDropdown();
            refreshAllViews();

            if (state.connections.length > 0) {
                fetchLivePlatformFeeds(false);
                fetchLiveAnalytics(false);
            }
            } catch (e) {
                /* Throw di tengah bootstrap (mis. render/populate) dulu
                 * membiarkan indikator menggantung di "Syncing...". */
                console.error('bootstrap gagal:', e);
                setSyncStatus('error', 'Gagal menyinkronkan — coba lagi');
                try { refreshAllViews(); } catch (e2) { /* abaikan */ }
            } finally {
                _bootstrapInFlight = false;
            }
        }

        function navigate(viewName) {
            /* 2026-11-29 (Grup B): 'swipe' DULU dikecualikan dari hapus/tambah
             * nav-active — ditambah class gelap permanen di nav-swipe pada
             * index.html, menu Swipe selalu tampak aktif di semua halaman.
             * Sekarang semua view diperlakukan sama. */
            ALL_VIEWS.forEach(v => {
                const nav = document.getElementById('nav-' + v);
                if (nav) nav.classList.remove('nav-active');
                const view = document.getElementById('view-' + v);
                if (view) view.classList.add('hidden');
            });
            const activeNav = document.getElementById('nav-' + viewName);
            if (activeNav) activeNav.classList.add('nav-active');
            const targetView = document.getElementById('view-' + viewName);
            if (targetView) targetView.classList.remove('hidden');

            const titles = {
                swipe: 'Swipe (Batch AI)', calendar: 'Kalender', feeds: 'Feeds & Grid', composer: 'Buat Post', inbox: 'Balasan',
                automation: 'Otomasi Komentar', analytics: 'Analitik', ideas: 'Ide & Tren', assets: 'Aset', brandcontext: 'Learning & Brand DNA', settings: 'Pengaturan', projects: 'Projects', aiassistant: 'Planz AI'
            };
            document.getElementById('header-title').innerText = titles[viewName] || viewName;
            /* Pindah view: kembalikan scroll kontainer ke atas. Tanpa ini,
             * posisi scroll view sebelumnya terbawa — view baru terbuka dalam
             * keadaan sudah tergulir ke bawah sehingga bagian atasnya
             * terpotong (paling terasa di HP). */
            const appContainer = document.getElementById('app-container');
            if (appContainer) appContainer.scrollTop = 0;
            /* View di-render saat dibuka (lazy) — supaya refreshAllViews()
             * tidak perlu me-render semua view yang tersembunyi. */
            renderActiveView();
            if (window.innerWidth < 768 && !document.getElementById('sidebar').classList.contains('-translate-x-full')) {
                toggleMenu();
            }
        }

        function toggleMenu() {
            document.getElementById('sidebar').classList.toggle('-translate-x-full');
            document.getElementById('drawer-overlay').classList.toggle('hidden');
        }

        function populateBrandDropdowns() {
            const ids = ['global-brand-switcher', 'swipe-brand', 'slot-brand-filter', 'comp-brand'];
            ids.forEach(id => {
                const el = document.getElementById(id);
                if (!el) return;
                el.innerHTML = id === 'global-brand-switcher' ? '<option value="ALL">🌐 Semua Brand</option>' : '';
                state.brands.forEach(b => {
                    el.innerHTML += `<option value="${esc(b.brand_name)}">${esc(b.brand_name)}</option>`;
                });
            });
            document.getElementById('global-brand-switcher').value = state.activeBrand;
        }

        function switchBrandWorkspace() {
            state.activeBrand = document.getElementById('global-brand-switcher').value;
            document.getElementById('breadcrumb-brand').innerText = state.activeBrand === 'ALL' ? 'Semua Brand' : state.activeBrand;
            if (state.activeBrand !== 'ALL') {
                ['swipe-brand', 'slot-brand-filter', 'comp-brand'].forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.value = state.activeBrand;
                });
            }
            /* P2: ganti brand = ganti urutan tersimpan yang berlaku. */
            if (typeof applyFeedOrder === 'function') applyFeedOrder();
            refreshAllViews();
            if (state.connections.length > 0) {
                fetchLivePlatformFeeds(false);
                fetchLiveAnalytics(false);
            }
        }

        function getFilteredContents() {
            return state.activeBrand === 'ALL' ? state.contents : state.contents.filter(c => c.brand_name === state.activeBrand);
        }

        /* Grup A (2026-11-29) — SATU model post ternormalisasi, dipakai
         * Kalender + Buat Post (antrean) + Feeds & Grid. Sebelumnya tiap
         * view membaca field mentah Sheet dengan fallback berbeda:
         * kalender memakai String(c.scheduled_date).startsWith(...) jadi
         * post tanpa tanggal tidak pernah muncul; antrean menampilkan
         * String(undefined) sebagai tanggal dan tidak menampilkan status
         * sama sekali; Feeds memakai cleanTimeStr(..., '19:00') sehingga
         * post tanpa jam tampak terjadwal jam 19:00, dan status kosong
         * jadi 'Planned'. Akibatnya satu post yang sama terlihat beda
         * di tiap halaman. Aturan model ini:
         * - content_status: hanya nilai yang dikenal; kosong/tak dikenal
         *   -> 'Draft' (sama seperti default GAS getDashboardData).
         * - scheduled_date: hanya YYYY-MM-DD yang valid; kosong/tidak
         *   valid -> '' (TIDAK PERNAH 'undefined', TIDAK PERNAH tanggal
         *   turunan dari slot). isScheduled false bila kosong.
         * - scheduled_time: hanya HH:MM yang ada di Sheet; kosong ->
         *   '' (TIDAK PERNAH default 19:00 — jam itu hanya default
         *   form post BARU, bukan jadwal post yang sudah ada).
         * - isExample: content_description mengandung 'Data contoh dari
         *   setup awal' -> badge 'Contoh', supaya data contoh tidak
         *   tampil sebagai data nyata.
         * - scheduleLabel: 'Belum dijadwalkan' bila belum ada tanggal.
         * state.contents tetap mentah (yang dipakai simpan/edit/hapus);
         * normalisasi hanya untuk TAMPILAN, lewat getNormalizedContents(). */
        const POST_STATUSES = ['Idea', 'Draft', 'Planned', 'Production', 'Needs Approval', 'Ready', 'Published'];
        function isExamplePost(c) {
            const desc = String((c && (c.content_description || c.description)) || '');
            return desc.indexOf('Data contoh dari setup awal') !== -1;
        }
        function normalizePost(c) {
            const raw = c || {};
            const statusRaw = String(raw.content_status || '').trim();
            const content_status = POST_STATUSES.indexOf(statusRaw) !== -1 ? statusRaw : 'Draft';
            let scheduled_date = '';
            const dRaw = String(raw.scheduled_date || '').trim();
            const dMatch = dRaw.match(/^(\d{4})-(\d{2})-(\d{2})/);
            if (dMatch) {
                const dt = new Date(Number(dMatch[1]), Number(dMatch[2]) - 1, Number(dMatch[3]));
                if (dt.getFullYear() === Number(dMatch[1]) && dt.getMonth() === Number(dMatch[2]) - 1 && dt.getDate() === Number(dMatch[3])) {
                    scheduled_date = dMatch[1] + '-' + dMatch[2] + '-' + dMatch[3];
                }
            }
            const scheduled_time = cleanTimeStr(raw.scheduled_time, '');
            const isExample = isExamplePost(raw);
            const n = Object.assign({}, raw, {
                content_status: content_status,
                scheduled_date: scheduled_date,
                scheduled_time: scheduled_time,
                isExample: isExample,
                isScheduled: scheduled_date !== ''
            });
            n.scheduleLabel = n.isScheduled
                ? (scheduled_date + (scheduled_time ? ' ' + scheduled_time : ''))
                : 'Belum dijadwalkan';
            return n;
        }
        function getNormalizedContents() {
            return getFilteredContents().map(normalizePost);
        }

        /* Render per view — dipakai refreshAllViews() + navigate(). */
        const VIEW_RENDERERS = {
            calendar: () => renderCalendar(),
            feeds: () => renderFeedsView(),
            swipe: () => { updateSwipeDNAIndicator(); if (typeof renderSwipeBatchHistory === 'function') renderSwipeBatchHistory(); },
            composer: () => { renderComposerQueue(); updateLivePreview(); },
            inbox: () => renderUnifiedInbox(),
            automation: () => renderAutomationView(),
            analytics: () => renderAnalyticsDashboard(),
            ideas: () => renderIdeasDashboard(),
            assets: () => renderAssetsGallery(),
            brandcontext: () => renderBrandContextCards(),
            settings: () => { renderSlotMatrix(); renderSettingsOAuthCards(); renderActivityLog(); }
        };

        function getActiveView() {
            for (const v of ALL_VIEWS) {
                const el = document.getElementById('view-' + v);
                if (el && !el.classList.contains('hidden')) return v;
            }
            return 'calendar';
        }

        function renderActiveView() {
            const fn = VIEW_RENDERERS[getActiveView()];
            if (!fn) return;
            try { fn(); } catch (e) { console.error('render view gagal:', e); }
        }

        /* Dulu refreshAllViews() me-render SEMUA 9 view di setiap bootstrap
         * dan ganti brand — termasuk 8 view yang sedang hidden. Sekarang
         * hanya view yang sedang tampil + sidebar OAuth + badge inbox;
         * view lain di-render saat dibuka lewat navigate(). */
        function refreshAllViews() {
            renderActiveView();
            try { renderSidebarOAuth(); } catch (e) { console.error('render sidebar gagal:', e); }
            try { updateInboxBadge(); } catch (e) { console.error('update badge gagal:', e); }
        }

