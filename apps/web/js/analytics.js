// ContentPlan — js/analytics.js
// Dipecah dari public/index.html baris 1123-1242, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
//
// SUB-PAGE ANALITIK PER PLATFORM (2026-11-28):
// - Pemilih platform (Semua + TikTok + Instagram + YouTube + Threads) di dalam
//   #view-analytics. "Semua" = ringkasan gabungan seperti sebelumnya;
//   satu platform = sub-page detail platform itu (renderPlatformDetail).
// - SUMBER DATA — HANYA API resmi yang sudah terhubung + GAS/Sheets, BUKAN Apify.
//   Apify hanya untuk tren/referensi publik di page Ide & Tren (subagent lain)
//   dan TIDAK PERNAH dipanggil atau dirujuk dari file ini.
//   * Ringkasan akun + konten teratas: /api/social-sync?mode=analytics
//     (YouTube Data API v3, Instagram Graph API, TikTok Open API,
//     Threads Graph API — lewat token OAuth di GAS, per brand aktif).
//   * Pertumbuhan followers + likes/komentar per konten: tab Sheet
//     ACCOUNT_METRICS / CONTENT_METRICS lewat bootstrap (state.accountMetrics
//     / state.contentMetrics — dipetakan di core.js bootstrapApp()).
//   * Demografi: kartu DIHILANGKAN kecuali data demografi nyata dari API
//     resmi benar-benar ada (keputusan Ferry 15 Des 2026). Audit scope:
//     TikTok & Threads tidak menyediakan API demografi pemilik akun;
//     YouTube butuh scope youtubeAnalytics.readonly (belum diminta);
//     Instagram butuh instagram_manage_insights (belum diminta).
// - Semua konten dari Sheets/API di-escape dengan esc() sebelum innerHTML.
// - Retensi di social-sync adalah ESTIMASI dari engagement rate, bukan data
//   retensi asli platform — label "(estimasi)" selalu ditampilkan.
        // =========================================================================
        // ANALYTICS & RETENTION INSIGHTS
        // =========================================================================

        /* Platform yang punya sub-page detail. Urutan tab mengikuti urutan
         * kartu platform di ringkasan (YouTube, Instagram, TikTok, Threads). */
        const AN_PLATFORMS = ['YouTube', 'Instagram', 'TikTok', 'Threads'];
        const AN_ALL = 'ALL';

        /* Nama field tanggal yang mungkin dipakai baris ACCOUNT_METRICS.
         * Header pasti tab ini TIDAK tercatat di repo (getSheetHeaders_ tidak
         * ada di gas/ repo) — jadi dideteksi dari baris yang ada; bila tidak
         * ada satu pun, grafik pertumbuhan menampilkan empty state. */
        const AN_DATE_FIELDS = ['metric_date', 'date', 'recorded_date', 'recorded_at', 'created_at', 'updated_at'];

        function anNum(v) {
            const n = Number(v);
            return Number.isFinite(n) ? n : 0;
        }

        function anFmt(v) {
            return anNum(v).toLocaleString();
        }

        function anPct(numer, denom) {
            return denom > 0 ? ((numer / denom) * 100).toFixed(2) : '0.00';
        }

        /* Platform aktif di sub-page Analitik. Disimpan di state supaya
         * survive ganti brand / refreshAllViews; default 'ALL'. */
        function anGetPlatform() {
            if (!state.analyticsPlatform || (state.analyticsPlatform !== AN_ALL && AN_PLATFORMS.indexOf(state.analyticsPlatform) === -1)) {
                state.analyticsPlatform = AN_ALL;
            }
            return state.analyticsPlatform;
        }

        /* Dipanggil onclick dari tab platform di #view-analytics. */
        function setAnalyticsPlatform(p) {
            state.analyticsPlatform = (p === AN_ALL || AN_PLATFORMS.indexOf(p) !== -1) ? p : AN_ALL;
            renderAnalyticsDashboard();
        }

        /* =====================================================================
         * FILTER AKUN (Ferry 27 Des 2026): satu brand bisa punya >1 akun per
         * platform (Babol: 2 akun YouTube) dan angka total semua akun tidak
         * bisa dibaca per akun. Default 'ALL' = semua akun (perilaku lama);
         * memilih satu akun menyaring KPI, kartu platform, grafik, insight,
         * Top/Bottom 10, tabel, dan grafik followers — di ringkasan maupun
         * sub-page platform. Kunci akun = platform|brand|username ternormalisasi,
         * sama di byPlatform.accounts, topPosts, koneksi, dan snapshot
         * accountMetrics (username hasil join bootstrap). Baris tanpa
         * username tidak lolos saat filter aktif (ketat, seperti anSheetRows).
         * ===================================================================== */
        function anNormUser(u) { return String(u || '').replace(/^@/, '').trim().toLowerCase(); }
        function anAccountKey(platform, brand, username) {
            return [platform, brand, anNormUser(username)].map(x => String(x || '').trim().toLowerCase()).join('|');
        }
        function anRowAccountKey(r) {
            return anAccountKey(r.platform, r.brand || r.brand_name, r.username);
        }
        /* Semua akun dalam cakupan brand aktif (+ platform bila sub-page):
         * dari liveAnalytics.byPlatform[p].accounts, fallback koneksi. */
        function anAccountsInScope(s, platform) {
            const plats = platform && platform !== AN_ALL ? [platform] : AN_PLATFORMS;
            const out = [];
            const seen = {};
            plats.forEach(p => {
                const info = (s && s.byPlatform && s.byPlatform[p]) || {};
                let list = (info.accounts && info.accounts.length) ? info.accounts : null;
                if (!list) {
                    list = anConnectionsFor(p).map(c => ({
                        username: c.username, brand_name: c.brand_name, conn_id: c.conn_id,
                        connected: anConnIsConnected(c), followers: null, views: 0, engagement: 0, posts: 0
                    }));
                }
                list.forEach(a => {
                    if (!a.username) return;
                    const key = anAccountKey(p, a.brand_name, a.username);
                    if (seen[key]) return;
                    seen[key] = true;
                    out.push(Object.assign({}, a, { platform: p, key: key }));
                });
            });
            return out;
        }
        /* Akun terpilih yang valid untuk cakupan sekarang; pilihan yang
         * sudah di luar cakupan (ganti platform/brand) kembali ke Semua. */
        function anSelectedAccount(s, platform) {
            const key = state.analyticsAccount;
            if (!key || key === AN_ALL) return null;
            return anAccountsInScope(s, platform).find(a => a.key === key) || null;
        }
        function setAnalyticsAccount(key) {
            state.analyticsAccount = key || AN_ALL;
            renderAnalyticsDashboard();
        }
        /* Isi dropdown filter + validasi pilihan terhadap cakupan. */
        function anRenderAccountFilter(s, platform) {
            const sel = document.getElementById('an-account-filter');
            const accounts = anAccountsInScope(s, platform);
            const selected = anSelectedAccount(s, platform);
            if (!selected) state.analyticsAccount = AN_ALL;
            if (sel) {
                const label = a => (platform === AN_ALL ? a.platform + ' · ' : '') + '@' + String(a.username).replace(/^@/, '')
                    + (state.activeBrand === 'ALL' || !state.activeBrand ? ' · ' + (a.brand_name || '') : '');
                sel.innerHTML = `<option value="ALL">Semua akun (${accounts.length})</option>`
                    + accounts.map(a => `<option value="${esc(a.key)}">${esc(label(a))}</option>`).join('');
                sel.value = selected ? selected.key : AN_ALL;
                sel.disabled = accounts.length < 2;
            }
            const note = document.getElementById('an-account-filter-note');
            if (note) {
                note.innerText = selected
                    ? 'Menampilkan @' + String(selected.username).replace(/^@/, '') + ' saja — KPI, grafik, Top/Bottom 10 & tabel tersaring akun ini.'
                    : accounts.length > 1
                    ? 'Angka di bawah total ' + accounts.length + ' akun — pilih satu akun untuk melihatnya sendiri.'
                    : '';
            }
            return selected;
        }
        function anFilterPosts(posts, selected) {
            if (!selected) return posts || [];
            return (posts || []).filter(r => anRowAccountKey(r) === selected.key);
        }
        /* Retensi satu akun: dari acct backend bila ada, selain itu rata-rata
         * retensi konten akun itu di pool topPosts (label estimasi mengikuti
         * barisnya). Null bila memang tidak ada datanya. */
        function anAccountRetention(acct, posts) {
            if (acct && acct.retention) return { value: acct.retention, estimated: acct.retentionEstimated !== false };
            const vals = (posts || []).map(r => parseFloat(r.retention)).filter(v => Number.isFinite(v) && v > 0);
            if (!vals.length) return null;
            return {
                value: Math.round(vals.reduce((a, b) => a + b, 0) / vals.length),
                estimated: (posts || []).some(r => r.retentionEstimated !== false)
            };
        }

        /* SEMUA koneksi platform ini dalam cakupan brand aktif.
         * Mode Semua Brand = semua akun terhubung, bukan satu. */
        function anConnectionsFor(platform) {
            let conns = (state.connections || []).filter(c => String(c.platform) === platform);
            if (state.activeBrand && state.activeBrand !== 'ALL') {
                conns = conns.filter(c => String(c.brand_name) === String(state.activeBrand));
            }
            /* Status terbaik per akun: buang duplikat disconnected
             * bila akun yang sama punya row Connected. */
            const best = {};
            conns.forEach(c => {
                const key = String(c.username || c.conn_id || '').toLowerCase();
                const cur = best[key];
                if (!cur || (anConnIsConnected(c) && !anConnIsConnected(cur))) best[key] = c;
            });
            return Object.values(best);
        }

        function anConnectionFor(platform) {
            const conns = (state.connections || []).filter(c => String(c.platform) === platform);
            const best = list => list.find(c => String(c.status || '').toLowerCase() === 'connected') || list[0] || null;
            if (state.activeBrand && state.activeBrand !== 'ALL') {
                const scoped = conns.filter(c => String(c.brand_name) === String(state.activeBrand));
                if (scoped.length > 0) return best(scoped);
            }
            return best(conns);
        }

        /* Koneksi berstatus Connected = akun terhubung, titik. Status
         * analitik tidak boleh "Offline token kedaluwarsa" hanya karena
         * metriknya tidak bisa ditarik (mis. token TikTok lama belum
         * membawa scope user.info.stats & video.list) — itu soal ketersediaan
         * data, bukan soal token. */
        function anConnIsConnected(conn) {
            return !!conn && String(conn.status || '').toLowerCase() === 'connected';
        }

        /* Baris metrik Sheet untuk satu platform (+ brand aktif bila ada).
         * Field yang TERBUKTI dipakai getStats() di gas/BleamFeatures.gs:
         * ACCOUNT_METRICS: brand_name, followers, views.
         * CONTENT_METRICS: brand_name, views, likes, comments, shares.
         * Field lain (tanggal, content_id, judul) dibaca defensif — bila
         * header-nya tidak ada di Sheet, nilainya undefined dan pemakai
         * fungsi ini menampilkan empty state / '-' (bukan angka karangan). */
        function anSheetRows(sheetRows, platform, selected) {
            /* Ketat: baris tanpa platform/brand TIDAK lolos filter.
               Dulu baris kosong dianggap cocok semua, sehingga snapshot
               account_metrics (yang tidak membawa brand/platform)
               tercampur antar akun di semua brand/platform.
               Filter akun aktif: baris harus username akun itu (snapshot
               accountMetrics membawa username hasil join bootstrap;
               account_id oauth_<conn_id> juga diterima). Baris tanpa
               username (mis. content_metrics lama) tidak lolos. */
            return (sheetRows || []).filter(r => {
                if (platform && String(r.platform || '') !== platform) return false;
                if (state.activeBrand && state.activeBrand !== 'ALL' && String(r.brand_name || '') !== String(state.activeBrand)) return false;
                if (selected) {
                    const byUser = r.username && anAccountKey(r.platform || platform, r.brand_name, r.username) === selected.key;
                    const byConn = selected.conn_id && String(r.account_id || '') === 'oauth_' + selected.conn_id;
                    if (!byUser && !byConn) return false;
                }
                return true;
            });
        }

        function anDateFieldOf(rows) {
            if (!rows || rows.length === 0) return null;
            for (const f of AN_DATE_FIELDS) {
                if (rows.some(r => r[f] !== undefined && r[f] !== null && String(r[f]).trim() !== '')) return f;
            }
            return null;
        }

        /* Deret followers per tanggal dari ACCOUNT_METRICS (snapshot yang
         * pernah tersimpan). Tanpa field tanggal -> null (empty state).
         * Mengembalikan [{ label, followers }] terurut tanggal, max 14 titik. */
        function anFollowerSeries(platform, selected) {
            const rows = anSheetRows(state.accountMetrics, platform, selected).filter(r => anNum(r.followers) > 0 || r.followers === 0);
            const dateField = anDateFieldOf(rows);
            if (!dateField || rows.length === 0) return { series: [], dateField: dateField };
            /* Jumlah SEMUA akun per tanggal (mode Semua Brand):
             * snapshot terbesar per akun per hari, lalu dijumlahkan
             * antar-akun — bukan maks global yang menyisakan 1 akun. */
            /* Per akun per hari (snapshot terakhir hari itu), lalu
               carry-forward: akun yang tidak snapshot di suatu tanggal
               memakai nilai terakhirnya, supaya total tidak anjlok
               hanya karena hari itu akun lain yang tersimpan. */
            const perAccount = {};
            rows.forEach(r => {
                const day = String(r[dateField]).slice(0, 10);
                const acc = String(r.account_id || r.username || r.account_name || r.brand_name || '');
                if (!perAccount[acc]) perAccount[acc] = {};
                perAccount[acc][day] = anNum(r.followers);
            });
            const days = [...new Set(rows.map(r => String(r[dateField]).slice(0, 10)))].sort();
            const series = days.map(day => {
                let total = 0;
                Object.values(perAccount).forEach(byDay => {
                    const known = Object.keys(byDay).filter(d => d <= day).sort();
                    if (known.length) total += byDay[known[known.length - 1]];
                });
                return { label: day, followers: total };
            });
            return { series: series.slice(-14), dateField: dateField };
        }

        /* Konten teratas satu platform, digabung dari dua sumber resmi:
         * 1) LIVE API (social-sync topPosts): judul, views, interaksi, ER,
         *    est. retensi — selalu segar, tapi TANPA likes/komentar terpisah.
         * 2) CONTENT_METRICS + CONTENTS (Sheet): likes, comments, shares
         *    per konten — dicocokkan lewat content_id, lalu lewat judul.
         * Bila tidak ada data di kedua sumber -> array kosong (empty state).
         * Kolom likes/komentar menampilkan '-' bila sumbernya tidak punya. */
        function anPlatformTopRows(platform, selected) {
            const s = state.liveAnalytics || {};
            const live = anFilterPosts((s.topPosts || []).filter(r => String(r.platform) === platform), selected);
            const byId = {};
            const byTitle = {};
            const sheetMetrics = anSheetRows(state.contentMetrics, platform, selected);
            const contents = anSheetRows(state.contents, platform, selected);
            const contentById = {};
            contents.forEach(c => { if (c.content_id) contentById[String(c.content_id)] = c; });
            sheetMetrics.forEach(m => {
                const key = m.content_id ? String(m.content_id) : '';
                const content = key ? contentById[key] : null;
                const title = content ? String(content.content_title || '') : String(m.content_title || m.title || '');
                const rec = {
                    title: title,
                    views: anNum(m.views),
                    likes: m.likes !== undefined && m.likes !== null && m.likes !== '' ? anNum(m.likes) : null,
                    comments: m.comments !== undefined && m.comments !== null && m.comments !== '' ? anNum(m.comments) : null,
                    shares: m.shares !== undefined && m.shares !== null && m.shares !== '' ? anNum(m.shares) : null,
                    source: 'sheet'
                };
                if (key) byId[key] = rec;
                if (title) byTitle[title.trim().toLowerCase()] = rec;
            });

            const rows = live.map(r => {
                const match = byTitle[String(r.title || '').trim().toLowerCase()] || null;
                /* Likes/komentar live dari social-sync didahulukan (sudah
                 * per akun); Sheet hanya cadangan. */
                const likes = r.likes !== null && r.likes !== undefined ? anNum(r.likes)
                    : match && match.likes !== null ? match.likes : null;
                const comments = r.comments !== null && r.comments !== undefined ? anNum(r.comments)
                    : match && match.comments !== null ? match.comments : null;
                const engagement = anNum(r.engagement);
                return {
                    title: (r.username ? '@' + String(r.username).replace(/^@/, '') + ' · ' : '') + (r.title || ''),
                    views: anNum(r.views),
                    likes: likes,
                    comments: comments,
                    engagement: engagement,
                    er: r.er || (anPct(engagement, anNum(r.views)) + '%'),
                    retention: r.retention || '-',
                    source: match ? 'live+sheet' : 'live'
                };
            });

            /* Bila API live kosong (akun belum terhubung / fetch gagal), pakai
             * Sheet saja — tetap data Ferry sendiri, bukan data publik. */
            if (rows.length === 0) {
                const sheetOnly = Object.values(byTitle)
                    .map(rec => ({
                        title: rec.title,
                        views: rec.views,
                        likes: rec.likes,
                        comments: rec.comments,
                        engagement: (rec.likes || 0) + (rec.comments || 0) + (rec.shares || 0),
                        er: anPct((rec.likes || 0) + (rec.comments || 0) + (rec.shares || 0), rec.views) + '%',
                        retention: '-',
                        source: 'sheet'
                    }))
                    .sort((a, b) => b.views - a.views);
                return sheetOnly.slice(0, 10);
            }
            rows.sort((a, b) => b.views - a.views);
            return rows.slice(0, 10);
        }

        /* Demografi — BENTUK data yang diterima bila suatu saat tersedia.
         * Sumber yang sah HANYA Insights resmi platform (mis. Instagram
         * follower_demographics, YouTube Analytics demographics) yang
         * diteruskan social-sync sebagai byPlatform[p].demographics, atau
         * kolom demografi di ACCOUNT_METRICS. HARI INI KEDUANYA TIDAK ADA,
         * jadi fungsi ini mengembalikan null dan kartu demografi
         * disembunyikan seluruhnya. JANGAN pernah mengisi angka contoh. */
        function anDemographicsFor(platform) {
            const s = state.liveAnalytics || {};
            const fromApi = s.byPlatform && s.byPlatform[platform] && s.byPlatform[platform].demographics;
            if (fromApi && (fromApi.age || fromApi.gender || fromApi.location)) return fromApi;
            const rows = anSheetRows(state.accountMetrics, platform);
            const demoRow = rows.find(r => r.age_groups || r.gender_split || r.top_locations || r.demographics_json);
            if (!demoRow) return null;
            if (demoRow.demographics_json) {
                const demo = asJsonObject(demoRow.demographics_json);
                if (Object.keys(demo).length > 0) return demo;
            }
            return null;
        }

        async function fetchLiveAnalytics(showNotif = true) {
            const btn = document.getElementById('btn-sync-analytics');
            const cacheKey = `${state.activeBrand}`;
            /* Cache 5 menit + abort fetch sebelumnya — sama seperti feeds. */
            if (!showNotif) {
                const cached = getLiveCache('analytics', cacheKey);
                /* BUG 4: pemeriksaan live selesai (dari cache) -> sidebar &
                 * Pengaturan harus ikut memakai status live yang baru. */
                if (cached) { state.liveAnalytics = cached; renderAnalyticsDashboard(); if (typeof refreshOAuthStatusViews === 'function') refreshOAuthStatusViews(); return; }
            }
            if (_analyticsAbort) _analyticsAbort.abort();
            _analyticsAbort = new AbortController();
            if (btn) { btn.innerText = "Menarik Data API..."; btn.disabled = true; }

            try {
                await ensureFreshSession();
                const res = await fetch(apiUrl(`/social-sync?mode=analytics&brand=${encodeURIComponent(state.activeBrand)}`), { headers: authHeaders(), signal: _analyticsAbort.signal });
                const json = await safeJsonResponse(res);
                if (json.success) {
                    state.liveAnalytics = json.summary;
                    setLiveCache('analytics', cacheKey, state.liveAnalytics);
                    renderAnalyticsDashboard();
                    /* BUG 4: pemeriksaan live selesai -> sidebar & Pengaturan
                     * di-render ulang dari byPlatform.connected yang sama
                     * dengan kartu Analitik (bukan dari status Sheet). */
                    if (typeof refreshOAuthStatusViews === 'function') refreshOAuthStatusViews();
                    if (showNotif) showToast("Data analitik & retensi berhasil diperbarui dari API!");
                } else if (showNotif) {
                    showToast("Gagal menarik analitik: " + (json.error || "Error"), true);
                }
            } catch (e) {
                if (e && e.name === 'AbortError') return; /* digantikan fetch baru */
                if (showNotif) showToast("Error API Analitik: " + e.message, true);
            } finally {
                if (btn) { btn.innerHTML = `<i class="ph ph-chart-line-up"></i> Tarik Data API Terbaru`; btn.disabled = false; }
            }
        }

        function renderAnalyticsDashboard() {
            const s = state.liveAnalytics || {
                totalFollowers: 0, totalViews: 0, totalLikes: 0, totalComments: 0, totalShares: 0,
                avgEngagementRate: "0.00", avgRetentionScore: 0,
                byPlatform: {
                    YouTube: { followers: 0, views: 0, engagement: 0, retention: 0, posts: 0, connected: false },
                    Instagram: { followers: 0, views: 0, engagement: 0, retention: 0, posts: 0, connected: false },
                    TikTok: { followers: 0, views: 0, engagement: 0, retention: 0, posts: 0, connected: false },
                    Threads: { followers: 0, views: 0, engagement: 0, retention: 0, posts: 0, connected: false }
                },
                topPosts: [],
                insights: ["Klik 'Tarik Data API Terbaru' untuk memuat metrik aktual dari akun yang sudah dihubungkan."]
            };

            /* --- Tab platform: tandai yang aktif --- */
            [AN_ALL].concat(AN_PLATFORMS).forEach(p => {
                const tab = document.getElementById('an-tab-' + p);
                if (tab) tab.classList.toggle('an-tab-active', anGetPlatform() === p);
            });

            const overview = document.getElementById('an-overview');
            const detail = document.getElementById('an-platform-detail');
            const platform = anGetPlatform();
            if (overview) overview.classList.toggle('hidden', platform !== AN_ALL);
            if (detail) detail.classList.toggle('hidden', platform === AN_ALL);
            const selected = anRenderAccountFilter(s, platform);
            if (platform !== AN_ALL) {
                renderPlatformDetail(platform, s, selected);
                return; /* sub-page detail menggantikan ringkasan */
            }

            const filteredPosts = anFilterPosts(s.topPosts || [], selected);
            if (selected) {
                /* KPI satu akun dari byPlatform.accounts + pool kontennya. */
                const ret = anAccountRetention(selected, filteredPosts);
                document.getElementById('an-followers').innerText = selected.followers === null || selected.followers === undefined ? '—' : anFmt(selected.followers);
                document.getElementById('an-views').innerText = anFmt(selected.views);
                document.getElementById('an-eng').innerText = anFmt(selected.engagement);
                document.getElementById('an-er').innerText = anPct(selected.engagement, selected.views) + '%';
                document.getElementById('an-retention').innerText = ret ? ret.value + '%' : '-';
            } else {
                const totalEng = (s.totalLikes || 0) + (s.totalComments || 0) + (s.totalShares || 0);
                document.getElementById('an-followers').innerText = (s.totalFollowers || 0).toLocaleString();
                document.getElementById('an-views').innerText = (s.totalViews || 0).toLocaleString();
                document.getElementById('an-eng').innerText = totalEng.toLocaleString();
                document.getElementById('an-er').innerText = `${s.avgEngagementRate}%`;
                document.getElementById('an-retention').innerText = `${s.avgRetentionScore}%`;
            }

            const pContainer = document.getElementById('an-platform-cards');
            if (pContainer) {
                pContainer.innerHTML = '';
                ['YouTube', 'Instagram', 'TikTok', 'Threads'].forEach(p => {
                    const info = s.byPlatform[p] || {};
                    const accCount = (info.accounts && info.accounts.length) || anConnectionsFor(p).length;
                    const connOk = anConnIsConnected(anConnectionFor(p));
                    const live = info.connected || connOk;
                    /* Filter akun: kartu platform akun terpilih menampilkan
                     * angka akun itu; platform lain di luar filter ("—"). */
                    const inFilter = !selected || selected.platform === p;
                    const src = selected && inFilter ? selected : info;
                    const ret = selected && inFilter ? anAccountRetention(selected, filteredPosts) : null;
                    const retentionTxt = selected
                        ? (inFilter && ret ? ret.value + '%' : '-')
                        : (info.retention ? info.retention + '%' : '-');
                    /* Metrik yang scope-nya belum disetujui tampil "—",
                     * bukan 0 seolah data asli. */
                    const follTxt = !inFilter || info.followersAvailable === false || src.followers === null || src.followers === undefined ? '—' : anFmt(src.followers);
                    const viewsTxt = !inFilter || info.viewsAvailable === false ? '—' : anFmt(src.views);
                    const engTxt = !inFilter || info.viewsAvailable === false ? '—' : anFmt(src.engagement);
                    pContainer.innerHTML += `
                        <div class="apple-card p-5 space-y-2" ${selected && !inFilter ? 'style="opacity:.55"' : ''}>
                            <div class="flex justify-between items-center">
                                <span class="font-extrabold text-sm text-gray-900">${p}${selected && inFilter ? ` <span class="text-[10px] font-bold text-gray-400">@${esc(String(selected.username).replace(/^@/, ''))}</span>` : accCount > 1 ? ` <span class="text-[10px] font-bold text-gray-400">${accCount} akun · total</span>` : ''}</span>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${live ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}">
                                    ${info.connected ? 'API Live' : connOk ? 'Terhubung' : 'Offline'}
                                </span>
                            </div>
                            <div class="grid grid-cols-2 gap-2 pt-2 text-xs">
                                <div><span class="text-gray-400 block text-[10px]">Followers</span><strong>${follTxt}</strong></div>
                                <div><span class="text-gray-400 block text-[10px]">Views/Reach</span><strong>${viewsTxt}</strong></div>
                                <div><span class="text-gray-400 block text-[10px]">Interaksi</span><strong>${engTxt}</strong></div>
                                <div><span class="text-gray-400 block text-[10px]">Retensi</span><strong class="text-indigo-600">${retentionTxt}</strong></div>
                            </div>
                            ${selected && !inFilter ? '<p class="text-[10px] text-gray-400 leading-relaxed pt-1">Di luar filter akun.</p>' : info.metricsNote ? `<p class="text-[10px] text-gray-400 leading-relaxed pt-1">${esc(info.metricsNote)}</p>` : ''}
                        </div>
                    `;
                });
            }

            const insContainer = document.getElementById('an-insights-list');
            if (insContainer) {
                let insights = s.insights || [];
                if (selected) {
                    /* Insight akun terpilih: peringatan yang menyebut akun
                     * itu + konten tertinggi akun itu dari pool tersaring. */
                    const uname = String(selected.username || '');
                    insights = insights.filter(txt => uname && txt.indexOf(uname) !== -1);
                    const top = filteredPosts.slice().sort((a, b) => anNum(b.views) - anNum(a.views))[0];
                    if (top) insights.push(`Konten performa tertinggi @${uname.replace(/^@/, '')}: "${top.title}" di ${top.platform} (${anFmt(top.views)} views, ER ${top.er}).`);
                    if (!insights.length) insights = ['Belum ada insight khusus @' + uname.replace(/^@/, '') + ' — klik Tarik Data API Terbaru.'];
                }
                insContainer.innerHTML = insights.map(txt => `
                    <div class="p-3 rounded-xl bg-gray-50 border border-gray-100 leading-relaxed">${esc(txt)}</div>
                `).join('');
            }

            const tbody = document.getElementById('an-top-posts-body');
            if (tbody) {
                const tableRows = filteredPosts.slice().sort((a, b) => anNum(b.views) - anNum(a.views)).slice(0, 10);
                tbody.innerHTML = tableRows.length === 0
                    ? `<tr><td colspan="6" class="p-6 text-center text-gray-400">${selected ? 'Belum ada data performa konten akun ini dari API.' : 'Belum ada data performa konten dari API.'}</td></tr>`
                    : tableRows.map(row => `
                        <tr class="hover:bg-gray-50">
                            <td class="p-4 font-bold">${esc(row.platform)}</td>
                            <td class="p-4 font-medium text-gray-900 max-w-xs truncate">${esc(row.title)}</td>
                            <td class="p-4 font-bold">${row.views.toLocaleString()}</td>
                            <td class="p-4">${row.engagement.toLocaleString()}</td>
                            <td class="p-4 text-green-600 font-bold">${esc(row.er)}</td>
                            <td class="p-4 text-indigo-600 font-bold">${esc(row.retention)}</td>
                        </tr>
                    `).join('');
            }

            renderTopBottom('an-topbottom', filteredPosts);

            const ctx = document.getElementById('anPlatformChart');
            if (ctx && typeof Chart !== 'undefined') {
                if (anChartInstance) anChartInstance.destroy();
                const labels = ['YouTube', 'Instagram', 'TikTok', 'Threads'];
                anChartInstance = new Chart(ctx, {
                    type: 'bar',
                    data: {
                        labels,
                        datasets: [
                            {
                                label: 'Views / Reach',
                                data: labels.map(l => selected ? (selected.platform === l ? anNum(selected.views) : 0) : (s.byPlatform[l]?.views || 0)),
                                backgroundColor: '#007AFF',
                                borderRadius: 6
                            },
                            {
                                label: 'Interaksi',
                                data: labels.map(l => selected ? (selected.platform === l ? anNum(selected.engagement) : 0) : (s.byPlatform[l]?.engagement || 0)),
                                backgroundColor: '#10B981',
                                borderRadius: 6
                            }
                        ]
                    },
                    options: { responsive: true, maintainAspectRatio: false }
                });
            }
        }

        /* =====================================================================
         * SUB-PAGE DETAIL PER PLATFORM
         * Semua angka di sini berasal dari akun Ferry sendiri lewat API resmi
         * yang sudah terhubung (social-sync) atau tab Sheet-nya sendiri
         * (ACCOUNT_METRICS / CONTENT_METRICS). Bila akun belum terhubung,
         * tiap seksi menampilkan empty state — bukan nol yang menyesatkan
         * dan bukan angka contoh.
         * ===================================================================== */
        function renderPlatformDetail(platform, s, selected) {
            const info = (s.byPlatform && s.byPlatform[platform]) || { followers: 0, views: 0, engagement: 0, retention: 0, posts: 0, connected: false };
            const conns = anConnectionsFor(platform);
            const conn = anConnectionFor(platform);
            const username = conn ? (conn.username || conn.account_name || '') : '';
            const accounts = anAccountsInScope(s, platform);
            const multi = accounts.length > 1;
            const filteredPosts = anFilterPosts((s.topPosts || []).filter(r => String(r.platform) === platform), selected);

            const titleEl = document.getElementById('an-detail-title');
            if (titleEl) titleEl.innerText = platform;
            const accEl = document.getElementById('an-detail-account');
            if (accEl) {
                accEl.innerText = selected
                    ? '@' + String(selected.username).replace(/^@/, '') + ' · ' + (selected.brand_name || '') + ' — filter akun aktif, angka di bawah akun ini saja'
                    : multi
                    ? accounts.length + ' akun terhubung' + (state.activeBrand === 'ALL' || !state.activeBrand ? ' · Semua Brand' : ' · ' + state.activeBrand) + ' — angka di bawah total semua akun, pilih akun di filter untuk melihatnya sendiri'
                    : conn
                    ? (username ? '@' + username.replace(/^@/, '') + ' · ' : '') + (conn.brand_name || '')
                    : 'Akun belum terhubung';
            }
            const badgeEl = document.getElementById('an-detail-badge');
            const connOk = selected ? !!selected.connected : anConnIsConnected(conn);
            if (badgeEl) {
                /* Status dari koneksi, bukan ketersediaan metrik: akun
                 * Connected yang metriknya tidak bisa ditarik (scope
                 * belum disetujui) tetap "Terhubung", bukan Offline.
                 * "Token kedaluwarsa" hanya bila koneksinya memang
                 * tidak berstatus Connected. */
                badgeEl.innerText = info.connected ? 'API Live — data dari akun terhubung'
                    : connOk ? 'Terhubung — data metrik terbatas'
                    : (conn ? 'Offline — token kedaluwarsa, perlu hubungkan ulang' : 'Offline — akun belum terhubung');
                badgeEl.className = 'text-[10px] font-bold px-2 py-1 rounded-full ' + ((info.connected || connOk) ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500');
            }
            const noteEl = document.getElementById('an-detail-metrics-note');
            if (noteEl) {
                noteEl.innerText = info.metricsNote || '';
                noteEl.classList.toggle('hidden', !info.metricsNote);
            }

            /* (1) Ringkasan akun. ER dihitung dari angka live yang sama;
             * retensi diberi label estimasi karena social-sync memang hanya
             * mengestimasi retensi dari ER (lihat api/social-sync.js). */
            /* Angka yang tidak bisa ditarik karena scope belum
             * disetujui tampil "—" + catatan di atas, bukan 0. */
            const follNA = info.followersAvailable === false;
            const viewsNA = info.viewsAvailable === false;
            const src = selected || info;
            const tot = multi && !selected ? 'Total ' : '';
            const ret = selected ? anAccountRetention(selected, filteredPosts) : null;
            const retEstimated = selected ? (!ret || ret.estimated) : info.retentionEstimated !== false;
            const retValue = selected ? (ret ? ret.value : 0) : info.retention;
            const kpis = [
                { label: tot + 'Followers', value: follNA || src.followers === null || src.followers === undefined ? '—' : anFmt(src.followers), cls: '' },
                { label: tot + 'Views / Reach', value: viewsNA ? '—' : anFmt(src.views), cls: 'text-blue-600' },
                { label: tot + 'Interaksi', value: viewsNA ? '—' : anFmt(src.engagement), cls: 'text-purple-600' },
                { label: 'Engagement Rate', value: viewsNA ? '—' : anPct(src.engagement, src.views) + '%', cls: 'text-green-600' },
                { label: platform === 'YouTube' && !retEstimated ? 'Retensi asli (avg % ditonton)' : 'Est. Retensi', value: retValue ? retValue + '%' : '-', cls: 'text-indigo-600' },
                { label: 'Konten terhitung', value: viewsNA ? '—' : anFmt(src.posts), cls: '' }
            ];
            const kpiEl = document.getElementById('an-detail-kpis');
            if (kpiEl) {
                kpiEl.innerHTML = kpis.map(k => `
                    <div class="apple-card p-5">
                        <p class="text-[11px] font-bold text-gray-400 uppercase">${esc(k.label)}</p>
                        <h3 class="text-2xl md:text-3xl font-extrabold mt-2 ${esc(k.cls)}">${esc(k.value)}</h3>
                    </div>
                `).join('');
            }

            /* (1b) Daftar semua akun + metrik per akun. */
            const accListEl = document.getElementById('an-detail-accounts');
            if (accListEl) {
                accListEl.innerHTML = accounts.length === 0 ? '' : `
                    <h4 class="font-bold text-base text-gray-900 mb-3">Akun Terhubung (${accounts.length})${accounts.length > 1 ? ' <span class="text-[11px] font-bold text-gray-400">klik kartu untuk filter akun ini</span>' : ''}</h4>
                    <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    ${accounts.map(a => `
                        <div class="apple-card p-4 space-y-2" onclick="setAnalyticsAccount('${esc(selected && selected.key === a.key ? 'ALL' : a.key)}')" title="${selected && selected.key === a.key ? 'Klik untuk kembali ke semua akun' : 'Filter akun ini'}" style="cursor:pointer;${selected && selected.key === a.key ? 'outline:2px solid #007AFF;outline-offset:-2px' : selected ? 'opacity:.6' : ''}">
                            <div class="flex justify-between items-center gap-2">
                                <span class="font-extrabold text-sm text-gray-900 truncate">@${esc(String(a.username || '').replace(/^@/, ''))}</span>
                                <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${a.connected ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-500'}">${a.connected ? 'Terhubung' : 'Offline'}</span>
                            </div>
                            <p class="text-[11px] text-gray-400">${esc(a.brand_name || '')}</p>
                            <div class="grid grid-cols-3 gap-2 text-xs pt-1">
                                <div><span class="text-gray-400 block text-[10px]">Followers</span><strong>${a.followers === null || a.followers === undefined ? '—' : esc(anFmt(a.followers))}</strong></div>
                                <div><span class="text-gray-400 block text-[10px]">Views</span><strong>${viewsNA ? '—' : esc(anFmt(a.views))}</strong></div>
                                <div><span class="text-gray-400 block text-[10px]">Interaksi</span><strong>${viewsNA ? '—' : esc(anFmt(a.engagement))}</strong></div>
                            </div>
                        </div>`).join('')}
                    </div>`;
            }

            /* (2) Pertumbuhan followers — grafik batang div/CSS dari
             * ACCOUNT_METRICS. Satu-satunya sumber deret waktu yang ada. */
            renderFollowerGrowth(platform, selected);

            /* (3) Top/Bottom + tabel konten teratas platform itu. */
            renderTopBottom('an-detail-topbottom', filteredPosts);
            renderPlatformTopTable(platform, selected);

            /* (4) Demografi — kartu hanya tampil bila datanya nyata ada. */
            renderPlatformDemographics(platform);
        }

        function renderFollowerGrowth(platform, selected) {
            const wrap = document.getElementById('an-growth-chart');
            const note = document.getElementById('an-growth-note');
            if (!wrap) return;
            const hasSheet = (state.accountMetrics || []).length > 0;
            const { series } = anFollowerSeries(platform, selected);
            if (series.length < 2) {
                const why = !hasSheet
                    ? 'Belum ada snapshot followers tersimpan di database, jadi belum ada deret waktu untuk digambar.'
                    : selected
                    ? 'Belum cukup snapshot followers @' + String(selected.username).replace(/^@/, '') + ' (butuh minimal 2 hari snapshot akun ini; snapshot tersimpan tiap kali data API ditarik).'
                    : 'Belum cukup snapshot followers untuk brand/platform ini (butuh minimal 2 hari snapshot; snapshot tersimpan tiap kali data API ditarik).';
                wrap.innerHTML = `<div class="an-empty">${esc(why)}</div>`;
                if (note) note.innerText = 'Sumber: snapshot followers ' + (selected ? '@' + String(selected.username).replace(/^@/, '') : 'akun ini') + ' di database ContentPlanz.';
                return;
            }
            const max = Math.max.apply(null, series.map(p => p.followers));
            const first = series[0].followers;
            const last = series[series.length - 1].followers;
            const delta = last - first;
            wrap.innerHTML = `
                <div class="an-bars">
                    ${series.map(p => `
                        <div class="an-bar-col">
                            <div class="an-bar-val">${esc(anFmt(p.followers))}</div>
                            <div class="an-bar" style="height:${max > 0 ? Math.max(4, Math.round((p.followers / max) * 100)) : 4}%"></div>
                            <div class="an-bar-label">${esc(p.label.slice(5))}</div>
                        </div>
                    `).join('')}
                </div>`;
            if (note) {
                const sign = delta > 0 ? '+' : '';
                note.innerText = `Perubahan ${series[0].label} → ${series[series.length - 1].label}: ${sign}${anFmt(delta)} followers. Sumber: snapshot followers ${selected ? '@' + String(selected.username).replace(/^@/, '') : 'akun ini'} di database ContentPlanz, ${series.length} hari.`;
            }
        }

        function renderPlatformTopTable(platform, selected) {
            const tbody = document.getElementById('an-detail-top-body');
            if (!tbody) return;
            const rows = anPlatformTopRows(platform, selected);
            const note = document.getElementById('an-detail-top-note');
            if (rows.length === 0) {
                tbody.innerHTML = `<tr><td colspan="7" class="p-6 text-center text-gray-400">Belum ada data performa konten untuk ${esc(platform)} — hubungkan akun ${esc(platform)} lalu klik "Tarik Data API Terbaru".</td></tr>`;
                if (note) note.innerText = '';
                return;
            }
            tbody.innerHTML = rows.map(row => `
                <tr class="hover:bg-gray-50">
                    <td class="p-4 font-medium text-gray-900 max-w-xs truncate">${esc(row.title || '(tanpa judul)')}</td>
                    <td class="p-4 font-bold">${esc(anFmt(row.views))}</td>
                    <td class="p-4">${row.likes === null ? '–' : esc(anFmt(row.likes))}</td>
                    <td class="p-4">${row.comments === null ? '–' : esc(anFmt(row.comments))}</td>
                    <td class="p-4">${esc(anFmt(row.engagement))}</td>
                    <td class="p-4 text-green-600 font-bold">${esc(row.er)}</td>
                    <td class="p-4 text-indigo-600 font-bold">${esc(row.retention)}</td>
                </tr>
            `).join('');
            if (note) {
                note.innerText = 'Sumber: API resmi ' + platform + ' (live) untuk views/interaksi/ER'
                    + ' — likes & komentar terpisah tampil bila barisnya ada di CONTENT_METRICS (tanda "–" = belum ada di database).'
                    + ' Retensi adalah estimasi dari ER, bukan data retensi asli platform.';
            }
        }

        function renderPlatformDemographics(platform) {
            const card = document.getElementById('an-demographics-card');
            const wrap = document.getElementById('an-demographics');
            if (!wrap) return;
            const demo = anDemographicsFor(platform);
            if (!demo) {
                /* Tidak ada API/scope demografi untuk platform ini saat ini
                 * (TikTok/Threads: tidak disediakan; YouTube/IG: scope belum
                 * dimiliki) — hilangkan kartunya, jangan tampilkan kosong. */
                if (card) card.classList.add('hidden');
                wrap.innerHTML = '';
                return;
            }
            if (card) card.classList.remove('hidden');
            /* Jalur ini aktif hanya bila social-sync / Sheet suatu saat
             * benar-benar mengirim demografi. Format yang diterima:
             * { age: [{label, value}], gender: [{label, value}],
             *   location: [{label, value}] } — value = persen (0-100). */
            const section = (title, items) => {
                if (!items || items.length === 0) return '';
                const max = Math.max.apply(null, items.map(i => anNum(i.value)));
                return `
                    <div>
                        <h5 class="font-bold text-sm text-gray-900 mb-2">${esc(title)}</h5>
                        <div class="space-y-2">
                            ${items.map(i => `
                                <div>
                                    <div class="flex justify-between text-xs mb-1"><span>${esc(i.label)}</span><strong>${esc(anNum(i.value))}%</strong></div>
                                    <div class="an-demo-track"><div class="an-demo-fill" style="width:${max > 0 ? Math.round((anNum(i.value) / max) * 100) : 0}%"></div></div>
                                </div>
                            `).join('')}
                        </div>
                    </div>`;
            };
            wrap.innerHTML = `
                <div class="grid grid-cols-1 md:grid-cols-3 gap-6">
                    ${section('Usia', demo.age)}
                    ${section('Gender', demo.gender)}
                    ${section('Lokasi', demo.location)}
                </div>
                <p class="text-[11px] text-gray-400 mt-4">Sumber: Insights resmi ${esc(platform)} lewat akun terhubung.</p>`;
        }


        /* =====================================================================
         * TOP 10 / BOTTOM 10 KONTEN — cards carousel geser horizontal
         * (Ferry 27 Des 2026, pola detail Insight adm.monacruzofficial.com):
         * thumbnail portrait tombol play, badge status publik/private/dll
         * apa adanya dari API (tidak diketahui bila API tidak menyediakan),
         * caption maks 2 baris, chip format, nama akun, views + multiplier
         * vs median (hijau >=1,5x, merah <=0,5x); klik card membuka modal
         * kiri embed platform kanan panel detail metrik.
         * Sumber: topPosts live API (url/thumbnail/likes/dll dari social-sync).
         * Median dihitung dari konten terhitung yang sama, per platform.
         * Badge Ads & rata-rata tonton TIDAK ditampilkan: datanya tidak ada.
         * ===================================================================== */
        function anMedian(nums) {
            const a = nums.filter(n => n > 0).sort((x, y) => x - y);
            if (!a.length) return 0;
            const m = Math.floor(a.length / 2);
            return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
        }
        function anShort(v) {
            v = anNum(v);
            if (v >= 1e6) return (v / 1e6).toFixed(1).replace('.', ',').replace(',0', '') + ' jt';
            if (v >= 1e3) return (v / 1e3).toFixed(1).replace('.', ',').replace(',0', '') + ' rb';
            return String(v);
        }
        function anMult(row, medians) {
            const med = medians[row.platform] || 0;
            return med > 0 ? anNum(row.views) / med : null;
        }
        function anMultHtml(row, medians) {
            const x = anMult(row, medians);
            if (x === null) return '';
            const cls = x >= 1.5 ? 'text-green-600' : x <= 0.5 ? 'text-red-500' : 'text-gray-400';
            const txt = (x >= 10 ? Math.round(x) : x.toFixed(1).replace('.', ',')) + '× median';
            return `<div class="text-[11px] font-bold ${cls}">${esc(txt)}</div>`;
        }
        function anEmbedUrl(row) {
            const u = String(row.url || '');
            if (row.platform === 'YouTube') { const m = u.match(/[?&]v=([\w-]+)/); return m ? 'https://www.youtube.com/embed/' + m[1] : ''; }
            if (row.platform === 'Instagram') { const m = u.match(/instagram\.com\/(?:p|reel|tv)\/([\w-]+)/); return m ? 'https://www.instagram.com/p/' + m[1] + '/embed' : ''; }
            if (row.platform === 'TikTok') return row.embed || '';
            return '';
        }
        function anPrivacyBadge(row) {
            const map = {
                public: ['Publik', 'bg-green-100 text-green-700'],
                private: ['Private', 'bg-red-100 text-red-600'],
                unlisted: ['Unlisted', 'bg-amber-100 text-amber-700'],
                scheduled: ['Terjadwal', 'bg-blue-100 text-blue-700'],
                friends: ['Teman', 'bg-purple-100 text-purple-700'],
                followers: ['Pengikut', 'bg-purple-100 text-purple-700']
            };
            const hit = map[String(row.privacy || '').toLowerCase()];
            const label = hit ? hit[0] : 'Tidak diketahui';
            const cls = hit ? hit[1] : 'bg-gray-100 text-gray-500';
            return `<span title="${esc(row.privacyNote || 'Status privasi tidak tersedia dari API platform.')}" class="text-[10px] font-bold px-1.5 py-0.5 rounded-full ${cls}">${esc(label)}</span>`;
        }
        function anContentCard(row, rank, medians, idx) {
            const thumb = row.thumbnail
                ? `<img src="${esc(row.thumbnail)}" alt="" loading="lazy" class="w-full h-full object-cover" onerror="this.remove()">` : '';
            const dateTxt = row.date ? new Date(row.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' }) : '';
            return `
            <div class="an-content-card">
                <button type="button" onclick="anOpenContent(${idx})" title="Putar konten" class="an-content-thumb">
                    ${thumb}
                    <span class="absolute inset-0 flex items-center justify-center text-white text-xl drop-shadow">▶</span>
                    <span class="absolute top-1.5 left-1.5 text-[11px] font-extrabold text-white bg-black/55 rounded-full px-2 py-0.5">#${rank}</span>
                    <span class="absolute bottom-1.5 left-1.5">${anPrivacyBadge(row)}</span>
                </button>
                <div class="p-2.5 space-y-1.5">
                    <button type="button" onclick="anOpenContent(${idx})" class="text-left w-full">
                        <span class="block text-xs font-semibold text-gray-900 leading-snug" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;min-height:2.2em">${esc(row.title || '(tanpa judul)')}</span>
                    </button>
                    <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">${esc(row.format || row.platform)}</span>
                        ${anPrivacyBadge(row)}
                        ${row.url ? `<a href="${esc(row.url)}" target="_blank" rel="noopener" title="Buka konten di platform" class="text-gray-400 hover:text-blue-600 text-xs ml-auto">↗</a>` : ''}
                    </div>
                    <div class="text-[11px] text-gray-400 truncate">@${esc(String(row.username || '').replace(/^@/, ''))} · ${esc(row.platform)}${dateTxt ? ' · ' + esc(dateTxt) : ''}</div>
                    <div class="flex items-end justify-between gap-2 pt-0.5">
                        <div><span class="text-base font-extrabold text-gray-900">${esc(anShort(row.views))}</span> <span class="text-[10px] text-gray-400">views</span></div>
                        ${anMultHtml(row, medians)}
                    </div>
                </div>
            </div>`;
        }
        function renderTopBottom(containerId, pool) {
            const el = document.getElementById(containerId);
            if (!el) return;
            const rows = (pool || []).filter(r => anNum(r.views) > 0 || r.url);
            if (rows.length === 0) { el.innerHTML = ''; return; }
            const medians = {};
            AN_PLATFORMS.forEach(p => { medians[p] = anMedian(rows.filter(r => r.platform === p).map(r => anNum(r.views))); });
            const sorted = rows.slice().sort((a, b) => anNum(b.views) - anNum(a.views));
            const top = sorted.slice(0, 10);
            const bottom = sorted.slice(10).slice(-10).reverse();
            state._anContentPool = sorted;
            const idxOf = r => sorted.indexOf(r);
            const section = (title, sub, list, empty) => `
                <div class="apple-card p-5">
                    <div class="flex items-baseline justify-between gap-3">
                        <h4 class="font-bold text-base text-gray-900">${esc(title)}</h4>
                        <span class="text-[11px] text-gray-400 shrink-0">geser →</span>
                    </div>
                    <p class="text-[11px] text-gray-400 mb-2">${esc(sub)}</p>
                    ${list.length ? `<div class="an-carousel">${list.map((r, i) => anContentCard(r, i + 1, medians, idxOf(r))).join('')}</div>`
                        : `<p class="text-xs text-gray-400 py-4">${esc(empty)}</p>`}
                </div>`;
            el.innerHTML =
                section('Top 10 — konten menang', `Views terbanyak dari ${rows.length} konten terhitung · klik card buat embed + detail`, top, 'Belum ada data konten.') +
                section('Bottom 10 — konten terlemah', 'Views terkecil dari konten terhitung, tidak tumpang tindih Top 10', bottom, 'Konten terhitung belum cukup buat Bottom 10 (butuh lebih dari 10 konten).');
        }
        function anOpenContent(idx) {
            const row = (state._anContentPool || [])[idx];
            if (!row) return;
            let modal = document.getElementById('an-content-modal');
            if (!modal) {
                modal = document.createElement('div');
                modal.id = 'an-content-modal';
                modal.className = 'fixed inset-0 z-50 flex items-center justify-center p-4';
                modal.style.background = 'rgba(0,0,0,.55)';
                modal.onclick = e => { if (e.target === modal) modal.remove(); };
                document.body.appendChild(modal);
            }
            const embed = anEmbedUrl(row);
            const left = embed
                ? `<iframe src="${esc(embed)}" class="w-full h-full" style="border:0" allowfullscreen loading="lazy"></iframe>`
                : (row.thumbnail ? `<img src="${esc(row.thumbnail)}" alt="" class="w-full h-full object-cover">`
                    : `<div class="w-full h-full flex items-center justify-center text-gray-400 text-xs p-4 text-center">Embed tidak tersedia buat platform ini</div>`);
            const metric = (label, val) => (val === null || val === undefined || val === '') ? '' :
                `<div><span class="text-gray-400 block text-[10px] uppercase font-bold">${esc(label)}</span><strong class="text-sm">${esc(val)}</strong></div>`;
            const dateTxt = row.date ? new Date(row.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
            modal.innerHTML = `
            <div class="bg-white rounded-2xl overflow-hidden flex flex-col sm:flex-row max-w-3xl w-full max-h-[90vh]">
                <div class="sm:w-[320px] shrink-0 bg-black" style="aspect-ratio:9/16;max-height:90vh">${left}</div>
                <div class="flex-1 p-5 overflow-y-auto relative">
                    <button type="button" onclick="document.getElementById('an-content-modal').remove()" class="absolute top-3 right-3 text-gray-400 hover:text-gray-900 text-lg leading-none">✕</button>
                    <p class="text-sm font-semibold text-gray-900 leading-snug pr-6">${esc(row.caption || row.title || '(tanpa judul)')}</p>
                    <div class="flex items-center gap-1.5 mt-2 flex-wrap">
                        <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">${esc(row.format || row.platform)}</span>
                        ${anPrivacyBadge(row)}
                        <span class="text-[11px] text-gray-400">@${esc(String(row.username || '').replace(/^@/, ''))} · ${esc(row.platform)}${dateTxt ? ' · ' + esc(dateTxt) : ''}</span>
                    </div>
                    ${row.privacyNote ? `<p class="text-[11px] text-gray-400 mt-1.5">${esc(row.privacyNote)}</p>` : ''}
                    ${row.url ? `<a href="${esc(row.url)}" target="_blank" rel="noopener" class="inline-block mt-3 text-xs font-bold text-blue-600">Buka di ${esc(row.platform)} ↗</a>` : ''}
                    <div class="grid grid-cols-2 gap-x-4 gap-y-3 mt-4">
                        ${metric('Views', anFmt(row.views))}
                        ${metric('Likes', row.likes === null || row.likes === undefined ? null : anFmt(row.likes))}
                        ${metric('Komentar', row.comments === null || row.comments === undefined ? null : anFmt(row.comments))}
                        ${metric('Share', row.shares === null || row.shares === undefined ? null : anFmt(row.shares))}
                        ${metric('Interaksi', anFmt(row.engagement))}
                        ${metric('ER', row.er)}
                        ${metric(row.retentionEstimated === false ? 'Retensi asli (avg % ditonton)' : 'Est. Retensi', row.retention)}
                        ${metric('Rata-rata tonton', row.avgViewDurationSec != null ? row.avgViewDurationSec + ' dtk' : null)}
                        ${metric('Menit ditonton', row.estimatedMinutesWatched != null ? anFmt(row.estimatedMinutesWatched) : null)}
                    </div>
                    ${row.platform === 'YouTube' ? '<div id="an-yt-retention" class="mt-4 text-xs text-gray-400">Menarik data retensi & swipe away dari YouTube Analytics…</div>' : ''}
                    <p class="text-[10px] text-gray-400 mt-4">Sumber: API resmi ${esc(row.platform)} lewat akun terhubung. Metrik yang tidak disediakan platform tidak ditampilkan.</p>
                </div>
            </div>`;
            if (row.platform === 'YouTube') anLoadYtRetention(row);
        }
        async function anLoadYtRetention(row) {
            const el = document.getElementById('an-yt-retention');
            if (!el) return;
            const vid = row.videoId || ((String(row.url || '').match(/[?&]v=([\w-]+)/) || [])[1]);
            if (!vid) { el.textContent = ''; return; }
            try {
                const q = new URLSearchParams({ mode: 'yt_retention', brand: row.brand || state.activeBrand || 'ALL', videoId: vid, username: row.username || '' });
                if (row.durationSec) q.set('durationSec', row.durationSec);
                const res = await fetch(apiUrl(`/social-sync?${q}`), { headers: authHeaders() });
                const j = await res.json();
                if (!document.getElementById('an-yt-retention')) return;
                if (!j.available) {
                    el.innerHTML = `<span class="text-amber-600 font-semibold">${esc(j.note || 'Data retensi belum tersedia.')}</span>` +
                        (j.needsReconnect ? ' Buka panel Hubungkan Akun, lalu hubungkan ulang YouTube-nya.' : '');
                    return;
                }
                const parts = [];
                if (j.avgViewPercentage != null) parts.push(`<div><span class="text-gray-400 block text-[10px] uppercase font-bold">Retensi asli (avg % ditonton)</span><strong class="text-sm">${esc(j.avgViewPercentage)}%</strong></div>`);
                if (j.avgViewDurationSec != null) parts.push(`<div><span class="text-gray-400 block text-[10px] uppercase font-bold">Rata-rata tonton</span><strong class="text-sm">${esc(j.avgViewDurationSec)} dtk</strong></div>`);
                if (j.swipe) parts.push(`<div><span class="text-gray-400 block text-[10px] uppercase font-bold">Swipe away (estimasi turunan kurva ~3 dtk pertama)</span><strong class="text-sm">${esc(String(j.swipe.swipeAwayPct).replace('.', ','))}%</strong></div>`,
                    `<div><span class="text-gray-400 block text-[10px] uppercase font-bold">Tetap menonton</span><strong class="text-sm">${esc(String(j.swipe.stayedPct).replace('.', ','))}%</strong></div>`);
                el.innerHTML = parts.length
                    ? `<div class="grid grid-cols-2 gap-x-4 gap-y-3">${parts.join('')}</div><p class="text-[10px] text-gray-400 mt-2">Retensi dari YouTube Analytics API. Swipe away bukan metrik langsung API: diturunkan dari kurva retensi di sekitar 3 detik pertama, jadi labelnya estimasi.</p>`
                    : 'YouTube Analytics belum punya data retensi buat video ini.';
            } catch (e) {
                el.textContent = 'Gagal menarik data retensi: ' + e.message;
            }
        }
