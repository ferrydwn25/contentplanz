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
            if (overview) overview.classList.add('hidden'); /* blok adm di an-insight menggantikan ringkasan lama */
            const pt=document.getElementById('an-page-title'); if(pt) pt.innerText = platform===AN_ALL ? 'Semua platform' : platform;
            if (detail) detail.classList.toggle('hidden', platform === AN_ALL);
            const selected = anRenderAccountFilter(s, platform);
            renderInsight(s, platform, selected);
            if (platform !== AN_ALL) {
                renderPlatformDetail(platform, s, selected);
                return; /* sub-page detail menggantikan ringkasan */
            }

            const filteredPosts = (state._anPeriod && state._anPeriod.cur) || anFilterPosts(s.topPosts || [], selected);
            {
                /* KPI periode terpilih: views/interaksi/ER dari konten
                 * terbit di periode; followers = total saat ini. */
                const pViews = anSum(filteredPosts, 'views');
                const pEng = anSum(filteredPosts, 'engagement');
                const ret = anAccountRetention(selected, filteredPosts);
                document.getElementById('an-followers').innerText = selected
                    ? (selected.followers === null || selected.followers === undefined ? '—' : anFmt(selected.followers))
                    : (s.totalFollowers || 0).toLocaleString();
                document.getElementById('an-views').innerText = anFmt(pViews);
                document.getElementById('an-eng').innerText = anFmt(pEng);
                document.getElementById('an-er').innerText = anPct(pEng, pViews) + '%';
                document.getElementById('an-retention').innerText = ret ? ret.value + '%' : (s.avgRetentionScore ? s.avgRetentionScore + '%' : '-');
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
                    const platPosts = filteredPosts.filter(r => r.platform === p);
                    const src = Object.assign({}, selected && inFilter ? selected : info,
                        { views: anSum(platPosts, 'views'), engagement: anSum(platPosts, 'engagement') });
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
                                data: labels.map(l => anSum(filteredPosts.filter(r => r.platform === l), 'views')),
                                backgroundColor: '#007AFF',
                                borderRadius: 6
                            },
                            {
                                label: 'Interaksi',
                                data: labels.map(l => anSum(filteredPosts.filter(r => r.platform === l), 'engagement')),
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
            const filteredPosts = (state._anPeriod && state._anPeriod.cur) || anFilterPosts((s.topPosts || []).filter(r => String(r.platform) === platform), selected);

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
            const src = Object.assign({}, selected || info, {
                views: anSum(filteredPosts, 'views'),
                engagement: anSum(filteredPosts, 'engagement'),
                posts: filteredPosts.length
            });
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
            renderPlatformTopTable(platform, selected, filteredPosts);

            /* (4) Demografi — kartu hanya tampil bila datanya nyata ada. */
            renderPlatformDemographics(platform);
        }

        function renderFollowerGrowth(platform, selected) {
            const wrap = document.getElementById('an-growth-chart');
            const note = document.getElementById('an-growth-note');
            if (!wrap) return;
            const hasSheet = (state.accountMetrics || []).length > 0;
            const range = anRange();
            const { series: allSeries } = anFollowerSeries(platform, selected);
            const series = allSeries.filter(p => p.label >= range.from && p.label <= range.to);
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

        function renderPlatformTopTable(platform, selected, periodPosts) {
            const tbody = document.getElementById('an-detail-top-body');
            if (!tbody) return;
            /* Tabel periode terpilih (filter tanggal+akun aktif). */
            const rows = (periodPosts || []).slice().sort((a, b) => anNum(b.views) - anNum(a.views)).slice(0, 10).map(r => ({
                title: (r.username ? '@' + String(r.username).replace(/^@/, '') + ' · ' : '') + (r.title || ''),
                views: anNum(r.views),
                likes: r.likes === null || r.likes === undefined ? null : anNum(r.likes),
                comments: r.comments === null || r.comments === undefined ? null : anNum(r.comments),
                engagement: anNum(r.engagement),
                er: r.er || (anPct(anNum(r.engagement), anNum(r.views)) + '%'),
                retention: r.retention || '-'
            }));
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
        function anOpenContent(idx, poolName) {
            const row = (state[poolName || '_anContentPool'] || [])[idx];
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

        /* =====================================================================
         * INSIGHT POLA adm.monacruzofficial.com (Ferry 27 Des 2026):
         * filter tanggal global + periode pembanding setara sebelumnya,
         * card metrik klik-pilih seri grafik, grafik per hari dua seri,
         * asal views konten baru vs lama, Di balik angkanya per 1.000
         * views, rata-rata views per format & durasi, heatmap jam tayang
         * terbaik, kalender post, tabel Semua post (cari/format/urut/
         * pagination). Filter tanggal+akun+platform menyaring semua blok.
         *
         * KEJUJURAN DATA: API platform memberi views SEUMUR HIDUP per
         * konten, bukan views harian akun. Jadi periode = konten yang
         * TERBIT di periode itu, grafik harian = views konten terbit per
         * hari, delta = vs konten terbit periode pembanding. Demografi
         * TikTok, asal views FYP, rata-rata tonton TikTok, kunjungan
         * profil, dan simpan tidak disediakan API: tidak dikarang.
         * ===================================================================== */
        function anWibToday() {
            const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
            return parts; /* YYYY-MM-DD */
        }
        function anAddDays(day, n) {
            const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
            return d.toISOString().slice(0, 10);
        }
        function anDayDiff(a, b) { return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000); }
        function anRange() {
            const r = state.analyticsRange || { preset: 'month' };
            const today = anWibToday();
            let from, to = today;
            if (r.preset === 'lastMonth') {
                const first = today.slice(0, 8) + '01';
                to = anAddDays(first, -1); from = to.slice(0, 8) + '01';
            } else if (r.preset === '7d') from = anAddDays(today, -6);
            else if (r.preset === '90d') from = anAddDays(today, -89);
            else if (r.preset === 'custom' && r.from && r.to) { from = r.from <= r.to ? r.from : r.to; to = r.from <= r.to ? r.to : r.from; }
            else from = today.slice(0, 8) + '01'; /* month */
            const len = anDayDiff(from, to) + 1;
            return { preset: r.preset || 'month', from, to, len, prevFrom: anAddDays(from, -len), prevTo: anAddDays(from, -1) };
        }
        function setAnalyticsRange(preset) {
            state.analyticsRange = Object.assign({}, state.analyticsRange, { preset });
            state._anPostPage = 0;
            renderAnalyticsDashboard();
        }
        function applyAnalyticsCustomRange() {
            const from = document.getElementById('an-range-from').value;
            const to = document.getElementById('an-range-to').value;
            if (!from || !to) { showToast('Pilih tanggal Dari dan Sampai dulu.', true); return; }
            state.analyticsRange = { preset: 'custom', from, to };
            state._anPostPage = 0;
            renderAnalyticsDashboard();
        }
        function anPostDay(row) {
            if (!row.date) return null;
            const d = new Date(row.date);
            if (isNaN(d)) return null;
            return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
        }
        function anInRange(row, from, to) { const d = anPostDay(row); return !!d && d >= from && d <= to; }
        function anSum(rows, f) { return rows.reduce((a, r) => a + anNum(r[f]), 0); }
        function anDelta(cur, prev) {
            if (!prev) return cur ? { txt: 'baru', cls: 'text-green-600' } : { txt: '—', cls: 'text-gray-400' };
            const pct = ((cur - prev) / prev) * 100;
            const sign = pct > 0 ? '+' : '';
            return { txt: sign + pct.toFixed(1).replace('.', ',') + '%', cls: pct > 0 ? 'text-green-600' : pct < 0 ? 'text-red-500' : 'text-gray-400' };
        }
        function anFmtDay(day) {
            return new Date(day + 'T00:00:00Z').toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
        }
        /* Snapshot followers harian (carry-forward) dalam rentang. */
        function anFollowerDaily(platform, selected, from, to) {
            const rows = anSheetRows(state.accountMetrics, platform === AN_ALL ? null : platform, selected);
            const dateField = anDateFieldOf(rows);
            if (!dateField) return [];
            const perAccount = {};
            rows.forEach(r => {
                const day = String(r[dateField]).slice(0, 10);
                const acc = String(r.account_id || r.username || r.brand_name || '');
                if (!perAccount[acc]) perAccount[acc] = {};
                perAccount[acc][day] = anNum(r.followers);
            });
            const out = [];
            for (let d = from; d <= to; d = anAddDays(d, 1)) {
                let total = 0, any = false;
                Object.values(perAccount).forEach(byDay => {
                    const known = Object.keys(byDay).filter(x => x <= d).sort();
                    if (known.length) { total += byDay[known[known.length - 1]]; any = true; }
                });
                out.push(any ? total : null);
            }
            return out;
        }
        function setAnalyticsMetric(m) { state.analyticsMetric = m; renderAnalyticsDashboard(); }
        function anPostSearch(v) { state._anPostQuery = v; state._anPostPage = 0; renderAnalyticsDashboard(); }
        function anPostFormat(v) { state._anPostFormat = v; state._anPostPage = 0; renderAnalyticsDashboard(); }
        function anPostSort(v) { state._anPostSort = v; state._anPostPage = 0; renderAnalyticsDashboard(); }
        function anPostPage(n) { state._anPostPage = n; renderAnalyticsDashboard(); }

        const AN_PLAT_COLOR = { TikTok: '#0F766E', Instagram: '#9333EA', YouTube: '#DC2626', Threads: '#111827' };
        function anDeltaPill(cur, prev) {
            if (cur === null || prev === null || prev === undefined) return '<span class="an-pill an-pill-flat">snapshot belum cukup</span>';
            if (!prev) return cur ? '<span class="an-pill">↗ baru</span>' : '<span class="an-pill an-pill-flat">—</span>';
            const pct = ((cur - prev) / prev) * 100;
            const cls = pct > 0 ? '' : pct < 0 ? 'an-pill-down' : 'an-pill-flat';
            const arrow = pct > 0 ? '↗' : pct < 0 ? '↘' : '→';
            return `<span class="an-pill ${cls}">${arrow} ${pct > 0 ? '+' : ''}${esc(pct.toFixed(1).replace('.', ','))}%</span>`;
        }
        function anAcctSearch(v) { state._anAcctQuery = v; renderAnalyticsDashboard(); }
        function anPostMode(v) { state._anPostMode = v; renderAnalyticsDashboard(); }

        function renderInsight(s, platform, selected) {
            const el = document.getElementById('an-insight');
            if (!el) return;
            const range = anRange();
            /* Tandai preset aktif + note periode/pembanding. */
            document.querySelectorAll('[data-an-range]').forEach(b => b.classList.toggle('an-tab-active', b.dataset.anRange === range.preset));
            const customEl = document.getElementById('an-range-custom');
            if (customEl) {
                customEl.classList.toggle('hidden', range.preset !== 'custom');
                customEl.classList.toggle('flex', range.preset === 'custom');
                const f = document.getElementById('an-range-from'), t = document.getElementById('an-range-to');
                if (f && !f.value) f.value = range.from;
                if (t && !t.value) t.value = range.to;
            }
            const sub=document.getElementById('an-page-sub'); if(sub) sub.innerText = `${anFmtDay(range.from)} – ${anFmtDay(range.to)}, dibandingkan dengan ${anFmtDay(range.prevFrom)} – ${anFmtDay(range.prevTo)}`;
            const note = document.getElementById('an-range-note');
            if (note) note.innerText = `Periode ${anFmtDay(range.from)} – ${anFmtDay(range.to)} (${range.len} hari) · pembanding ${anFmtDay(range.prevFrom)} – ${anFmtDay(range.prevTo)}. `
                + 'Periode menyaring konten yang terbit di rentang itu (views = seumur hidup konten dari API, bukan views harian akun); klik Sinkronkan untuk menyegarkan.';

            const poolAll = anFilterPosts((s.topPosts || []).filter(r => platform === AN_ALL || String(r.platform) === platform), selected);
            const cur = poolAll.filter(r => anInRange(r, range.from, range.to));
            const prev = poolAll.filter(r => anInRange(r, range.prevFrom, range.prevTo));
            state._anPeriod = { range, cur, prev, poolAll };

            const follCurSeries = anFollowerDaily(platform, selected, range.from, range.to);
            const follPrevSeries = anFollowerDaily(platform, selected, range.prevFrom, range.prevTo);
            const follGain = series => {
                const vals = series.filter(v => v !== null);
                return vals.length >= 2 ? vals[vals.length - 1] - vals[0] : null;
            };
            const igCur = cur.filter(r => r.platform === 'Instagram');
            const igPrev = prev.filter(r => r.platform === 'Instagram');
            const follTotal = selected ? selected.followers : (s.totalFollowers || null);
            const follGainCur = follGain(follCurSeries);
            const metrics = [
                { key: 'views', label: 'Views', cur: anSum(cur, 'views'), prev: anSum(prev, 'views'),
                  extra: AN_PLATFORMS.filter(pl => platform === AN_ALL || pl === platform).map(pl => {
                      const v = anSum(cur.filter(r => r.platform === pl), 'views');
                      return v ? `<span class="mr-3 whitespace-nowrap"><span class="an-dot" style="background:${AN_PLAT_COLOR[pl]}"></span>${esc(pl)} ${esc(anShort(v))}</span>` : '';
                  }).join('') },
                { key: 'engagement', label: 'Interaksi', cur: anSum(cur, 'engagement'), prev: anSum(prev, 'engagement') },
                { key: 'followers', label: 'Pengikut', cur: follTotal, prev: (follTotal !== null && follGainCur !== null) ? follTotal - follGainCur : null,
                  extra: follGainCur !== null ? `<span class="text-xs text-gray-400">${follGainCur >= 0 ? '+' : ''}${esc(anFmt(follGainCur))} di periode ini (snapshot)</span>` : '<span class="text-xs text-gray-400">snapshot belum cukup untuk pengikut baru</span>' },
                { key: 'posts', label: 'Post tayang', cur: cur.length, prev: prev.length }
            ];
            if (igCur.length || igPrev.length) metrics.push({ key: 'reach', label: 'Reach (Instagram)', cur: anSum(igCur, 'views'), prev: anSum(igPrev, 'views') });
            metrics.push({ key: 'er', label: 'Engagement Rate', cur: anSum(cur,'views') ? +(anSum(cur,'engagement')/anSum(cur,'views')*100).toFixed(2) : null,
                prev: anSum(prev,'views') ? +(anSum(prev,'engagement')/anSum(prev,'views')*100).toFixed(2) : null, suffix: '%' });
            if (!metrics.some(m => m.key === state.analyticsMetric)) state.analyticsMetric = 'views';
            const active = state.analyticsMetric;
            const cards = metrics.map(m => `
                <button type="button" onclick="setAnalyticsMetric('${m.key}')" class="an-kpi ${active === m.key ? 'an-kpi-active' : ''}">
                    <p class="an-kpi-label">${esc(m.label)}</p>
                    <p class="an-kpi-val">${m.cur === null || m.cur === undefined ? '—' : esc(anFmt(m.cur)) + (m.suffix || '')}</p>
                    <p class="mt-1">${anDeltaPill(m.cur, m.prev)}</p>
                    ${m.extra ? `<p class="mt-2 text-xs text-gray-500 leading-relaxed">${m.extra}</p>` : ''}
                </button>`).join('');

            /* Seri harian dua periode, sejajar per urutan hari. */
            const daily = (rows, from, len, field) => {
                const out = new Array(len).fill(0);
                rows.forEach(r => { const i = anDayDiff(from, anPostDay(r)); if (i >= 0 && i < len) out[i] += field === 'posts' ? 1 : anNum(r[field]); });
                return out;
            };
            let curSeries, prevSeries;
            if (active === 'followers') { curSeries = follCurSeries; prevSeries = follPrevSeries; }
            else if (active === 'reach') { curSeries = daily(igCur, range.from, range.len, 'views'); prevSeries = daily(igPrev, range.prevFrom, range.len, 'views'); }
            else { const f = active === 'er' ? 'engagement' : active; curSeries = daily(cur, range.from, range.len, f); prevSeries = daily(prev, range.prevFrom, range.len, f); }
            const labels = curSeries.map((_, i) => anAddDays(range.from, i).slice(5));

            /* Asal views: konten baru (terbit di periode) vs lama. */
            const oldPosts = poolAll.filter(r => { const d = anPostDay(r); return d && d < range.from; });
            const newViews = anSum(cur, 'views'), oldViews = anSum(oldPosts, 'views');
            const totViews = newViews + oldViews;
            const newPct = totViews ? Math.round((newViews / totViews) * 100) : 0;

            /* Di balik angkanya per 1.000 views. */
            const per1000 = (rows, field) => {
                const v = anSum(rows, 'views');
                const has = rows.some(r => r[field] !== null && r[field] !== undefined);
                return v > 0 && has ? (anSum(rows, field) / v) * 1000 : null;
            };
            const erOf = rows => { const v = anSum(rows, 'views'); return v > 0 ? (anSum(rows, 'engagement') / v) * 100 : null; };
            const sumField = (rows, f) => rows.some(r => r[f] !== null && r[f] !== undefined) ? anSum(rows, f) : null;
            const behindItems = [
                ['♡ Like', sumField(cur, 'likes'), sumField(prev, 'likes')],
                ['💬 Komen', sumField(cur, 'comments'), sumField(prev, 'comments')],
                ['↗ Share', sumField(cur, 'shares'), sumField(prev, 'shares')],
                ['🔖 Simpan', null, null]
            ];
            const engTotal = anSum(cur, 'engagement');
            const behind = behindItems.map(([label, c, pv]) => `
                <div class="an-behind">
                    <p class="text-sm text-gray-600 font-semibold">${esc(label)}</p>
                    <p class="text-2xl md:text-3xl font-extrabold mt-1">${c === null ? '—' : esc(anFmt(c))} ${c !== null ? anDeltaPill(c, pv) : ''}</p>
                    <p class="text-xs text-gray-400 mt-1">${c === null ? 'tidak tersedia dari API yang terhubung' : `sebelumnya ${esc(anFmt(pv || 0))} · ${engTotal ? esc((c / engTotal * 100).toFixed(1).replace('.', ',')) : '0'}% dari interaksi`}</p>
                </div>`).join('');
            const retRows = cur.filter(r => parseFloat(r.retention) > 0);
            const retAvg = retRows.length ? Math.round(retRows.reduce((a, r) => a + parseFloat(r.retention), 0) / retRows.length) : null;
            const retReal = retRows.length && retRows.every(r => r.retentionEstimated === false);
            const donut = retAvg === null ? '' : `
                <div class="flex items-center gap-5 p-5">
                    <div style="width:96px;height:96px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;background:conic-gradient(#2563EB ${retAvg * 3.6}deg,#EEF0F3 0)">
                        <div style="width:72px;height:72px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;font-weight:800">${retAvg}%</div>
                    </div>
                    <div><p class="text-2xl font-extrabold">${retAvg}% ${retReal ? 'retensi asli' : 'est. retensi'}</p>
                    <p class="text-xs text-gray-400 mt-1">rata-rata % ditonton dari ${retRows.length} konten terhitung${retReal ? ' (YouTube Analytics)' : ' (estimasi dari ER, bukan data platform)'}.</p></div>
                </div>`;

            /* Rata-rata views per format & durasi. */
            const avgBy = (rows, keyFn) => {
                const groups = {};
                rows.forEach(r => { const k = keyFn(r); if (!k) return; (groups[k] = groups[k] || []).push(anNum(r.views)); });
                return Object.entries(groups).map(([k, v]) => ({ k, n: v.length, avg: Math.round(v.reduce((a, b) => a + b, 0) / v.length) }))
                    .sort((a, b) => b.avg - a.avg);
            };
            const barRows = (list, prevList) => list.length ? list.map(g => {
                const max = Math.max.apply(null, list.map(x => x.avg)) || 1;
                const pv = prevList ? (prevList.find(x => x.k === g.k) || {}).avg : null;
                return `<div class="py-2"><div class="flex justify-between items-baseline gap-2 text-sm mb-1"><span class="font-semibold">${esc(g.k)} <span class="text-gray-400 font-normal">(${g.n} post)</span></span><span><strong class="text-base">${esc(anFmt(g.avg))}</strong> ${pv ? anDeltaPill(g.avg, pv) : ''}</span></div>
                    ${pv ? `<p class="text-[11px] text-gray-400 mb-1">sebelumnya ${esc(anFmt(pv))}</p>` : ''}
                    <div class="an-sharebar" style="height:26px;border-radius:8px;background:#E0E7FF"><div style="width:${Math.round((g.avg / max) * 100)}%;background:#C7D2FE;border-radius:8px"></div></div></div>`;
            }).join('') : '<p class="text-xs text-gray-400 py-2">Belum ada konten di periode ini.</p>';
            const durBucket = r => {
                const d = anNum(r.durationSec); if (!d) return null;
                return d < 15 ? '<15 dtk' : d <= 30 ? '15–30 dtk' : d <= 60 ? '31–60 dtk' : d <= 180 ? '61–180 dtk' : '>180 dtk';
            };

            /* Heatmap jam tayang terbaik: hari x slot 3 jam (WIB), rata-rata views. */
            const dayNames = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
            const heat = Array.from({ length: 7 }, () => Array.from({ length: 8 }, () => []));
            cur.forEach(r => {
                if (!r.date) return;
                const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(new Date(r.date));
                const wd = parts.find(p => p.type === 'weekday').value;
                const hour = parseInt(parts.find(p => p.type === 'hour').value) % 24;
                const dayIdx = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(wd);
                if (dayIdx >= 0) heat[dayIdx][Math.floor(hour / 3)].push(anNum(r.views));
            });
            const heatAvg = heat.map(row => row.map(v => v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null));
            const heatMax = Math.max(1, ...heatAvg.flat().filter(v => v !== null));
            const heatHtml = `<div class="overflow-x-auto"><table class="text-[10px] w-full" style="border-collapse:separate;border-spacing:2px">
                <tr><th></th>${[0, 3, 6, 9, 12, 15, 18, 21].map(h => `<th class="text-gray-400 font-bold">${String(h).padStart(2, '0')}–${String(h + 3).padStart(2, '0')}</th>`).join('')}</tr>
                ${heatAvg.map((row, di) => `<tr><td class="font-bold text-gray-500 pr-1">${dayNames[di]}</td>${row.map((v, si) => `<td title="${dayNames[di]} ${si * 3}.00–${si * 3 + 3}.00 WIB${v === null ? ': belum ada post' : ': rata-rata ' + anFmt(v) + ' views'}" class="rounded text-center py-1.5 font-bold" style="background:${v === null ? '#F9FAFB' : 'rgba(0,122,255,' + (0.12 + 0.78 * (v / heatMax)).toFixed(2) + ')'};color:${v !== null && v / heatMax > 0.55 ? '#fff' : '#6B7280'}">${v === null ? '·' : esc(anShort(v))}</td>`).join('')}</tr>`).join('')}
                </table></div><p class="text-[11px] text-gray-400 mt-2">Rata-rata views konten yang terbit di slot itu (WIB), periode terpilih. Sel kosong = belum ada post di slot itu.</p>`;

            /* Best Time per akun (2 Jan 2027): slot hari x 3 jam WIB
             * dengan rata-rata views tertinggi per akun, dari topPosts
             * periode terpilih yang sudah ditarik. Akun <3 post
             * dilabeli data tipis, bukan rekomendasi pasti. */
            const btByAcct = {};
            cur.forEach(r => {
                if (!r.date || !r.username) return;
                const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jakarta', weekday: 'short', hour: '2-digit', hour12: false }).formatToParts(new Date(r.date));
                const wd = parts.find(x => x.type === 'weekday').value;
                const hour = parseInt(parts.find(x => x.type === 'hour').value) % 24;
                const dayIdx = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(wd);
                if (dayIdx < 0) return;
                const key = anRowAccountKey(r);
                const acct = btByAcct[key] || (btByAcct[key] = { platform: r.platform, username: r.username, brand: r.brand || r.brand_name || '', total: 0, slots: {} });
                acct.total++;
                const sk = dayIdx + '|' + Math.floor(hour / 3);
                (acct.slots[sk] = acct.slots[sk] || []).push(anNum(r.views));
            });
            const btRows = Object.values(btByAcct).map(a => {
                const best = Object.entries(a.slots).map(([k, v]) => {
                    const [di, si] = k.split('|').map(Number);
                    return { di, si, n: v.length, avg: Math.round(v.reduce((x, y) => x + y, 0) / v.length) };
                }).sort((x, y) => y.avg - x.avg)[0];
                return Object.assign({}, a, { best });
            }).filter(a => a.best).sort((x, y) => y.best.avg - x.best.avg);
            const bestTimeHtml = btRows.length ? btRows.map(a => `
                <div class="an-rowline"><div class="flex-1 min-w-0">
                    <p class="font-bold text-gray-900"><span class="an-dot" style="background:${AN_PLAT_COLOR[a.platform] || '#9CA3AF'}"></span>@${esc(String(a.username).replace(/^@/, ''))} <span class="text-xs text-gray-400 font-semibold">${esc(a.platform)}${a.brand ? ' · ' + esc(a.brand) : ''}</span></p>
                    <p class="text-xs text-gray-400">dari ${a.total} post periode ini${a.total < 3 ? ' — data tipis, belum bisa jadi patokan' : ''}</p>
                </div><div class="text-right"><p class="font-extrabold">${dayNames[a.best.di]} ${String(a.best.si * 3).padStart(2, '0')}.00–${String(a.best.si * 3 + 3).padStart(2, '0')}.00 WIB</p>
                <p class="text-xs text-gray-400">rata-rata ${esc(anFmt(a.best.avg))} views (${a.best.n} post di slot itu)</p></div></div>`).join('')
                : '<p class="text-xs text-gray-400 py-2">Belum ada post berakun di periode ini untuk menghitung jam terbaik per akun.</p>';
            state._anBestTime = btRows;

            /* Kalender post: bulan akhir periode. */
            const calMonth = range.to.slice(0, 7);
            const firstDay = calMonth + '-01';
            const daysInMonth = anDayDiff(firstDay, anAddDays(firstDay.slice(0, 8) + '01', 32).slice(0, 8) + '01');
            const startOffset = (new Date(firstDay + 'T00:00:00Z').getUTCDay() + 6) % 7;
            const perDay = {};
            poolAll.forEach(r => { const d = anPostDay(r); if (d && d.slice(0, 7) === calMonth) perDay[d] = (perDay[d] || 0) + 1; });
            let calCells = '';
            for (let i = 0; i < startOffset; i++) calCells += '<div></div>';
            for (let d = 1; d <= daysInMonth; d++) {
                const day = calMonth + '-' + String(d).padStart(2, '0');
                const n = perDay[day] || 0;
                const inPeriod = day >= range.from && day <= range.to;
                calCells += `<div title="${esc(anFmtDay(day))}: ${n} post" class="rounded-lg text-center py-1.5 text-[11px] ${inPeriod ? 'bg-blue-50' : 'bg-gray-50'} ${n ? 'font-extrabold text-gray-900' : 'text-gray-300'}">${d}${n ? `<span class="block text-[9px] text-blue-600 font-bold">${n} post</span>` : ''}</div>`;
            }
            const calHtml = `<div class="grid grid-cols-7 gap-1 text-center text-[10px] font-bold text-gray-400 mb-1">${dayNames.map(d => `<div>${d}</div>`).join('')}</div>
                <div class="grid grid-cols-7 gap-1">${calCells}</div>
                <p class="text-[11px] text-gray-400 mt-2">${esc(new Date(firstDay + 'T00:00:00Z').toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' }))} · biru = di dalam periode terpilih.</p>`;

            /* Tabel Semua post: cari, filter format, urutkan, pagination. */
            const formats = [...new Set(cur.map(r => r.format || r.platform))].sort();
            const q = String(state._anPostQuery || '').toLowerCase();
            const fmtFilter = state._anPostFormat || 'ALL';
            const sortBy = state._anPostSort || 'views';
            let tableRows = cur.filter(r =>
                (fmtFilter === 'ALL' || (r.format || r.platform) === fmtFilter) &&
                (!q || String(r.title || '').toLowerCase().includes(q) || String(r.caption || '').toLowerCase().includes(q)));
            const erNum = r => anNum(r.views) > 0 ? anNum(r.engagement) / anNum(r.views) : 0;
            tableRows.sort((a, b) => sortBy === 'date' ? String(b.date || '').localeCompare(String(a.date || ''))
                : sortBy === 'er' ? erNum(b) - erNum(a)
                : sortBy === 'engagement' ? anNum(b.engagement) - anNum(a.engagement)
                : anNum(b.views) - anNum(a.views));
            const pageSize = 10;
            const pages = Math.max(1, Math.ceil(tableRows.length / pageSize));
            const page = Math.min(state._anPostPage || 0, pages - 1);
            const pageRows = tableRows.slice(page * pageSize, page * pageSize + pageSize);
            state._anTablePool = pageRows;
            const postMode = state._anPostMode === 'cloud' ? 'cloud' : 'table';
            const cloudMax = Math.max(1, ...pageRows.map(r => anNum(r.views)));
            const cloudHtml = pageRows.length ? `<div class="an-cloud">${pageRows.map((r, i) => {
                const sz = Math.round(72 + 110 * Math.sqrt(anNum(r.views) / cloudMax));
                return `<button type="button" class="an-cloud-item" style="width:${sz}px;height:${Math.round(sz * 1.3)}px" title="${esc(r.title || '')} · ${esc(anFmt(r.views))} views" onclick="anOpenContent(${i},'_anTablePool')">
                    ${r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
                    <span class="absolute bottom-1 left-1 text-[10px] font-extrabold text-white bg-black/55 rounded-full px-2 py-0.5">${esc(anShort(r.views))}</span></button>`;
            }).join('')}</div><p class="text-[11px] text-gray-400 mt-2">Ukuran thumbnail sebanding akar views. Klik untuk embed + detail.</p>`
                : '<p class="text-xs text-gray-400 py-4">Tidak ada post yang cocok di periode ini.</p>';
            const tableHtml = `
                <div class="flex flex-wrap items-center gap-3 mb-3">
                    <h4 class="font-bold text-lg text-gray-900 mr-auto">Semua post</h4>
                    <div class="an-segmented" style="min-width:min(240px,100%)">
                        <button type="button" class="an-tab an-tab-active">Semua</button>
                        <button type="button" class="an-tab" disabled style="opacity:.45;cursor:not-allowed" title="Badge Ads / organik-iklan tidak disediakan API platform">Ads</button>
                        <button type="button" class="an-tab" disabled style="opacity:.45;cursor:not-allowed" title="Badge Ads / organik-iklan tidak disediakan API platform">Organik</button>
                    </div>
                </div>
                <p class="text-[11px] text-gray-400 mb-3">Filter Ads/Organik tidak tersedia: API platform tidak memberi tahu konten mana yang diiklankan.</p>
                <input type="search" placeholder="Cari caption…" value="${esc(state._anPostQuery || '')}" oninput="anPostSearch(this.value)" class="apple-input mb-3" style="padding:11px 14px;font-size:14px;border-radius:12px">
                <div class="flex flex-wrap gap-2 mb-3">
                    <label class="text-sm text-gray-500 flex items-center gap-2">Format
                    <select onchange="anPostFormat(this.value)" class="apple-input" style="width:auto;padding:9px 12px;font-size:13px;font-weight:700">
                        <option value="ALL">Semua format</option>
                        ${formats.map(f => `<option value="${esc(f)}" ${fmtFilter === f ? 'selected' : ''}>${esc(f)}</option>`).join('')}
                    </select></label>
                    <label class="text-sm text-gray-500 flex items-center gap-2">Urutkan
                    <select onchange="anPostSort(this.value)" class="apple-input" style="width:auto;padding:9px 12px;font-size:13px;font-weight:700">
                        <option value="views" ${sortBy === 'views' ? 'selected' : ''}>Views</option>
                        <option value="engagement" ${sortBy === 'engagement' ? 'selected' : ''}>Interaksi</option>
                        <option value="er" ${sortBy === 'er' ? 'selected' : ''}>ER</option>
                        <option value="date" ${sortBy === 'date' ? 'selected' : ''}>Terbaru</option>
                    </select></label>
                    <div class="an-segmented ml-auto">
                        <button type="button" class="an-tab ${postMode === 'table' ? 'an-tab-active' : ''}" onclick="anPostMode('table')">Tabel</button>
                        <button type="button" class="an-tab ${postMode === 'cloud' ? 'an-tab-active' : ''}" onclick="anPostMode('cloud')">Awan video</button>
                    </div>
                </div>
                ${postMode === 'cloud' ? cloudHtml : `
                <div>
                    <div class="hidden sm:grid text-gray-500 border-b border-gray-100 text-sm" style="grid-template-columns:52px minmax(0,1fr) auto;gap:12px;padding-bottom:8px">
                        <span></span><span class="font-semibold">Post</span><span class="font-semibold text-right">Views</span>
                    </div>
                    ${pageRows.length ? pageRows.map((r, i) => `<div class="an-post-row hover:bg-gray-50">
                        <button type="button" onclick="anOpenContent(${i},'_anTablePool')" class="relative flex-none rounded-lg overflow-hidden bg-gray-900" style="width:52px;height:68px">
                            ${r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="" loading="lazy" class="w-full h-full object-cover" onerror="this.remove()">` : ''}
                            <span class="absolute inset-0 flex items-center justify-center text-white text-sm">▶</span></button>
                        <div class="min-w-0">
                            <button type="button" onclick="anOpenContent(${i},'_anTablePool')" class="an-clamp2 text-left font-medium text-gray-900">${esc(r.title || '(tanpa judul)')}</button>
                            <div class="flex items-center gap-1.5 mt-1 flex-wrap"><span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">${esc(r.format || r.platform)}</span>
                            ${anPrivacyBadge(r)}
                            ${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noopener" class="text-gray-400 hover:text-blue-600 text-xs">↗</a>` : ''}</div>
                            <p class="an-meta mt-1">@${esc(String(r.username || '').replace(/^@/, ''))} · ${esc(r.platform)}${r.date ? ' · ' + esc(new Date(r.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })) : ''}</p>
                        </div>
                        <div class="an-row-views"><p class="font-extrabold">${esc(anFmt(r.views))}</p><span class="an-mult">ER ${esc(r.er || '-')}</span></div>
                    </div>`).join('')
                    : '<p class="p-6 text-center text-gray-400 text-sm">Tidak ada post yang cocok di periode ini.</p>'}
                </div>`}
                <div class="flex items-center justify-between mt-3 text-xs">
                    <span class="text-gray-400">${tableRows.length} post · halaman ${page + 1}/${pages}</span>
                    <span class="flex gap-2">
                        <button type="button" class="an-tab" ${page === 0 ? 'disabled style="opacity:.4"' : ''} onclick="anPostPage(${page - 1})">← Sebelumnya</button>
                        <button type="button" class="an-tab" ${page >= pages - 1 ? 'disabled style="opacity:.4"' : ''} onclick="anPostPage(${page + 1})">Berikutnya →</button>
                    </span>
                </div>`;

                    /* ===== Blok pola adm Performa Konten ===== */
            const platsInScope = AN_PLATFORMS.filter(pl => platform === AN_ALL || pl === platform);
            /* Views per hari stacked per platform (konten terbit per hari). */
            const stackDays = [];
            for (let i = 0; i < range.len; i++) stackDays.push(anAddDays(range.from, i));
            const stackData = stackDays.map(day => {
                const by = {};
                cur.filter(r => anPostDay(r) === day).forEach(r => { by[r.platform] = (by[r.platform] || 0) + anNum(r.views); });
                return by;
            });
            const stackMax = Math.max(1, ...stackData.map(by => Object.values(by).reduce((a, b) => a + b, 0)));
            const freshNote = platsInScope.map(pl => {
                const dates = poolAll.filter(r => r.platform === pl && r.date).map(r => anPostDay(r)).sort();
                return dates.length ? `Data ${pl} terbaru konten ${anFmtDay(dates[dates.length - 1])}` : null;
            }).filter(Boolean).join(', ');
            const stackHtml = `
                <div class="an-legend">${platsInScope.map(pl => `<span><span class="an-dot" style="background:${AN_PLAT_COLOR[pl]}"></span>${esc(pl)}</span>`).join('')}</div>
                <div class="an-stack">${stackData.map((by, i) => {
                    const tot = Object.values(by).reduce((a, b) => a + b, 0);
                    return `<div class="an-stack-col" title="${esc(anFmtDay(stackDays[i]))}: ${esc(anFmt(tot))} views" style="height:${Math.max(tot ? 2 : 0, Math.round(tot / stackMax * 100))}%">${platsInScope.map(pl => by[pl] ? `<div style="height:${Math.round(by[pl] / Math.max(1, tot) * 100)}%;background:${AN_PLAT_COLOR[pl]}"></div>` : '').join('')}</div>`;
                }).join('')}</div>
                <div class="flex justify-between text-[11px] text-gray-400 mt-2"><span>${esc(anFmtDay(range.from))}</span><span>${esc(anFmtDay(range.to))}</span></div>
                <p class="text-xs text-gray-500 mt-3 leading-relaxed">Views konten yang terbit per hari (views seumur hidup dari API, bukan views harian akun). ${esc(freshNote)}${freshNote ? '.' : ''}</p>`;
            /* Per platform + Dari mana views (baru vs lama; organik/iklan tidak ada). */
            const platStats = platsInScope.map(pl => ({
                pl, cur: anSum(cur.filter(r => r.platform === pl), 'views'),
                prev: anSum(prev.filter(r => r.platform === pl), 'views'),
                old: anSum(oldPosts.filter(r => r.platform === pl), 'views')
            })).filter(x => x.cur || x.prev || x.old).sort((a, b) => b.cur - a.cur);
            const totalCurViews = anSum(cur, 'views'), totalPrevViews = anSum(prev, 'views');
            const perPlatformHtml = platStats.length ? platStats.map(x => `
                <div class="an-rowline"><div class="flex-1 min-w-0">
                    <p class="font-bold text-gray-900"><span class="an-dot" style="background:${AN_PLAT_COLOR[x.pl]}"></span>${esc(x.pl)}</p>
                    <p class="text-xs text-gray-400">${totalCurViews ? esc((x.cur / totalCurViews * 100).toFixed(1).replace('.', ',')) : '0'}% dari total</p>
                    <div class="an-sharebar"><div style="width:${totalCurViews ? Math.round(x.cur / totalCurViews * 100) : 0}%"></div></div>
                </div><div class="text-right"><p class="text-xl font-extrabold">${esc(anFmt(x.cur))}</p>${anDeltaPill(x.cur, x.prev)}</div></div>`).join('')
                : '<p class="text-sm text-gray-400 py-3">Belum ada konten di periode ini.</p>';
            const dariManaHtml = `
                <div class="rounded-2xl p-5 mb-2" style="background:#EFF6FF">
                    <p class="text-sm text-gray-600">Total ${platStats.length} platform</p>
                    <p class="text-3xl md:text-4xl font-extrabold mt-1">${esc(anFmt(totViews))} ${anDeltaPill(totalCurViews, totalPrevViews)}</p>
                    <div class="flex h-3.5 rounded-full overflow-hidden mt-4" style="background:#D97706"><div style="width:${newPct}%;background:#2563EB"></div></div>
                    <div class="grid grid-cols-2 gap-3 mt-3 text-sm">
                        <div><p class="text-gray-500"><span class="an-dot" style="background:#2563EB"></span>Konten baru</p><p class="font-extrabold text-lg">${esc(anFmt(newViews))} <span class="text-gray-400 font-semibold text-sm">${newPct}%</span></p></div>
                        <div><p class="text-gray-500"><span class="an-dot" style="background:#D97706"></span>Konten lama</p><p class="font-extrabold text-lg">${esc(anFmt(oldViews))} <span class="text-gray-400 font-semibold text-sm">${100 - newPct}%</span></p></div>
                    </div>
                </div>
                ${platStats.map(x => {
                    const tot = x.cur + x.old, pct = tot ? Math.round(x.cur / tot * 100) : 0;
                    return `<div class="py-4 border-b border-gray-100">
                        <div class="flex justify-between items-baseline gap-3"><p class="font-bold"><span class="an-dot" style="background:${AN_PLAT_COLOR[x.pl]}"></span>${esc(x.pl)}</p>
                        <p class="text-right"><strong class="text-lg">${esc(anFmt(tot))}</strong> ${anDeltaPill(x.cur, x.prev)}<span class="block text-[11px] text-gray-400">${totViews ? esc((tot / totViews * 100).toFixed(1).replace('.', ',')) : '0'}% dari total</span></p></div>
                        <div class="flex h-2.5 rounded-full overflow-hidden mt-2" style="background:#D97706"><div style="width:${pct}%;background:#2563EB"></div></div>
                        <div class="grid grid-cols-2 gap-3 mt-2 text-xs">
                            <div><p class="text-gray-500">Konten baru</p><p class="font-bold text-sm">${esc(anFmt(x.cur))} <span class="text-gray-400">${pct}%</span></p></div>
                            <div><p class="text-gray-500">Konten lama</p><p class="font-bold text-sm">${esc(anFmt(x.old))} <span class="text-gray-400">${100 - pct}%</span></p></div>
                        </div></div>`;
                }).join('')}
                <p class="text-[11px] text-gray-400 mt-3 leading-relaxed">Adm membagi organik vs iklan; API platform tidak menyediakan pembagian itu, jadi di sini dibagi konten baru (terbit di periode) vs lama. Badge Ads juga tidak ditampilkan.</p>`;
            /* Post teratas per platform: #1 besar + 2-4 baris, ×rata-rata. */
            state._anTopPool = [];
            const topPerPlatformHtml = platsInScope.map(pl => {
                const rows = cur.filter(r => r.platform === pl).slice().sort((a, b) => anNum(b.views) - anNum(a.views)).slice(0, 4);
                if (!rows.length) return '';
                const avg = cur.filter(r => r.platform === pl).reduce((a, r) => a + anNum(r.views), 0) / Math.max(1, cur.filter(r => r.platform === pl).length);
                const mult = r => avg > 0 ? (anNum(r.views) / avg) : null;
                const multTxt = r => { const m = mult(r); return m === null ? '' : `${(m >= 10 ? Math.round(m) : m.toFixed(1).replace('.', ','))}× rata-rata post`; };
                const idx = r => { state._anTopPool.push(r); return state._anTopPool.length - 1; };
                const first = rows[0], fi = idx(first);
                return `<div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900 mb-4"><span class="an-dot" style="background:${AN_PLAT_COLOR[pl]}"></span>${esc(pl)}</h4>
                    <div class="an-top1">
                        <button type="button" class="an-thumb" onclick="anOpenContent(${fi},'_anTopPool')">
                            ${first.thumbnail ? `<img src="${esc(first.thumbnail)}" alt="" loading="lazy" onerror="this.remove()">` : ''}
                            <span class="absolute inset-0 flex items-center justify-center text-white text-2xl">▶</span>
                            <span class="absolute bottom-2 left-2 text-xl font-extrabold text-white drop-shadow">1</span>
                        </button>
                        <div class="min-w-0">
                            <p class="text-3xl font-extrabold">${esc(anFmt(first.views))} <span class="text-sm font-semibold text-gray-400">views</span></p>
                            <p class="mt-1"><span class="an-pill" style="background:#EFF6FF;color:#2563EB">${esc(multTxt(first))}</span> ${anPrivacyBadge(first)}</p>
                            <button type="button" onclick="anOpenContent(${fi},'_anTopPool')" class="an-clamp3 text-left font-medium text-gray-900 mt-2">${esc(first.title || '(tanpa judul)')}</button>
                            <p class="text-xs text-gray-400 mt-1">@${esc(String(first.username || '').replace(/^@/, ''))}${first.date ? ' · ' + esc(new Date(first.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })) : ''}</p>
                        </div>
                    </div>
                    ${rows.slice(1).map((r, i) => { const ri = idx(r); return `
                    <div class="an-top-row">
                        <span class="text-lg font-extrabold text-gray-400 w-5">${i + 2}</span>
                        <button type="button" onclick="anOpenContent(${ri},'_anTopPool')" class="relative flex-none rounded-lg overflow-hidden bg-gray-900" style="width:52px;height:68px">
                            ${r.thumbnail ? `<img src="${esc(r.thumbnail)}" alt="" loading="lazy" class="w-full h-full object-cover" onerror="this.remove()">` : ''}
                            <span class="absolute inset-0 flex items-center justify-center text-white text-sm">▶</span></button>
                        <div class="flex-1 min-w-0">
                            <button type="button" onclick="anOpenContent(${ri},'_anTopPool')" class="an-clamp2 text-left font-medium text-gray-900">${esc(r.title || '(tanpa judul)')}</button>
                            <p class="an-meta mt-0.5">@${esc(String(r.username || '').replace(/^@/, ''))}${r.url ? ` <a href="${esc(r.url)}" target="_blank" rel="noopener" class="text-gray-400 hover:text-blue-600">↗</a>` : ''}</p>
                        </div>
                        <div class="an-row-views"><p class="font-extrabold">${esc(anShort(r.views))}</p><span class="an-mult">${esc(multTxt(r))}</span></div>
                    </div>`; }).join('')}
                </div>`;
            }).join('');
            /* Per akun: cari akun + brand + views bar (periode). */
            const acctQ = String(state._anAcctQuery || '').toLowerCase();
            const acctRows = anAccountsInScope(s, platform).map(a => ({
                a, views: anSum(cur.filter(r => anRowAccountKey(r) === a.key), 'views')
            })).filter(x => !acctQ || String(x.a.username).toLowerCase().includes(acctQ) || String(x.a.brand_name || '').toLowerCase().includes(acctQ))
              .sort((x, y) => y.views - x.views);
            const acctMax = Math.max(1, ...acctRows.map(x => x.views));
            const perAkunHtml = `
                <div class="flex flex-wrap items-center gap-3 mb-2">
                    <h4 class="font-bold text-lg text-gray-900 mr-auto">Per akun</h4>
                    <input type="search" placeholder="Cari akun…" value="${esc(state._anAcctQuery || '')}" oninput="anAcctSearch(this.value)" class="apple-input" style="width:auto;min-width:200px;padding:10px 14px;font-size:14px;border-radius:12px">
                </div>
                <div class="overflow-x-auto"><table class="w-full text-left text-sm">
                    <thead class="text-gray-500 border-b border-gray-100"><tr><th class="py-3 pr-3 font-semibold">Akun</th><th class="py-3 pr-3 font-semibold">Brand</th><th class="py-3 font-semibold text-right">Views periode</th></tr></thead>
                    <tbody class="divide-y divide-gray-100">
                    ${acctRows.length ? acctRows.map(({ a, views }) => `<tr class="hover:bg-gray-50" style="cursor:pointer" onclick="setAnalyticsAccount('${esc(selected && selected.key === a.key ? 'ALL' : a.key)}')" title="Klik untuk filter akun ini">
                        <td class="py-3 pr-3"><span class="an-dot" style="background:${AN_PLAT_COLOR[a.platform]}"></span><strong>${esc(a.username)}</strong><span class="block text-xs text-gray-400">@${esc(String(a.username).replace(/^@/, ''))} · ${esc(a.platform)}${a.connected ? '' : ' · Offline'}</span></td>
                        <td class="py-3 pr-3 text-gray-600">${esc(a.brand_name || '-')}</td>
                        <td class="py-3 text-right"><strong>${esc(anFmt(views))}</strong><div class="an-sharebar" style="width:min(140px,26vw);margin-left:auto"><div style="width:${Math.round(views / acctMax * 100)}%"></div></div></td></tr>`).join('')
                    : '<tr><td colspan="3" class="p-6 text-center text-gray-400">Tidak ada akun yang cocok.</td></tr>'}
                    </tbody></table></div>
                <p class="text-[11px] text-gray-400 mt-2">${acctRows.length} akun · klik baris untuk filter akun itu. Negara tidak tersedia dari API, jadi kolomnya brand.</p>`;
            const aiInsights = (s.insights || []).slice(0, 4);
            const aiHtml = `
                <div class="rounded-2xl p-5" style="border:1.5px solid #93C5FD;background:linear-gradient(180deg,#EFF6FF,#fff)">
                    <p class="font-bold text-lg text-gray-900">✦ Analisa AI</p>
                    <p class="text-sm text-gray-600 mt-1">Apa yang naik dan penyebabnya, apa yang turun, dan apa yang harus diperbaiki.</p>
                    ${aiInsights.length ? `<ul class="mt-3 space-y-2 text-sm text-gray-700">${aiInsights.map(t => `<li class="leading-relaxed">• ${esc(t)}</li>`).join('')}</ul>` : '<p class="text-sm text-gray-400 mt-3">Klik Sinkronkan untuk menarik data API terbaru.</p>'}
                </div>`;

            el.innerHTML = `
                ${aiHtml}
                <div class="an-kpi-grid">${cards}</div>
                <div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900">Views per hari</h4>
                    ${stackHtml}
                    <h4 class="font-bold text-lg text-gray-900 mt-6">Per platform</h4>
                    <div class="an-rowline"><span class="text-gray-500">Total</span><span class="text-right"><strong class="text-xl">${esc(anFmt(totalCurViews))}</strong> ${anDeltaPill(totalCurViews, totalPrevViews)}</span></div>
                    ${perPlatformHtml}
                </div>
                <div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900 mb-3">Dari mana ${esc(anFmt(totViews))} views ini</h4>
                    ${dariManaHtml}
                </div>
                <div class="an-card" style="padding:0;overflow:hidden">
                    <div class="p-5 pb-3"><h4 class="font-bold text-lg text-gray-900">Di balik angkanya</h4>
                    <p class="text-sm text-gray-500">Naik turunnya dibandingkan dengan ${esc(anFmtDay(range.prevFrom))} – ${esc(anFmtDay(range.prevTo))}.</p></div>
                    <div class="an-blue" style="margin:0 0 0 0;border-radius:0">
                        <p class="text-sm opacity-90">Interaksi</p>
                        <p class="text-4xl font-extrabold mt-1">${esc(anFmt(engTotal))}</p>
                        <p class="mt-2">${anDeltaPill(engTotal, anSum(prev, 'engagement'))}</p>
                        <p class="text-sm opacity-90 mt-2">Like, komen, dan share, sebelumnya ${esc(anFmt(anSum(prev, 'engagement')))}</p>
                    </div>
                    <div class="an-behind-grid">${behind}</div>
                    ${donut}
                </div>
                <div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900 mb-2">Perbandingan format — rata-rata views</h4>
                    ${(() => { const f = avgBy(cur, r => r.format || r.platform); if (f.length < 2) return ''; const top = f[0], low = f[f.length - 1]; const x = low.avg > 0 ? (top.avg / low.avg).toFixed(1).replace('.', ',') : null; return `<p class="text-sm text-gray-700 mb-2">Format terkuat periode ini: <strong>${esc(top.k)}</strong> (rata-rata ${esc(anFmt(top.avg))} views, ${top.n} post)${x ? ` — <strong>${x}x</strong> format terlemah ${esc(low.k)} (${esc(anFmt(low.avg))} views)` : ''}. Prioritaskan format ini di jadwal berikutnya.</p>`; })()}
                    ${barRows(avgBy(cur, r => r.format || r.platform), avgBy(prev, r => r.format || r.platform))}
                    <h4 class="font-bold text-lg text-gray-900 mt-6 mb-2">Rata-rata views per durasi</h4>
                    ${barRows(avgBy(cur, durBucket), avgBy(prev, durBucket))}
                    <p class="text-[11px] text-gray-400 mt-2">Durasi dari API YouTube/TikTok; konten tanpa durasi tidak dihitung.</p>
                </div>
                <div class="space-y-6">${topPerPlatformHtml}</div>
                <div class="an-card">${perAkunHtml}</div>
                <div class="an-card">${tableHtml}</div>
                <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
                    <div class="an-card"><h4 class="font-bold text-lg text-gray-900 mb-3">Jam tayang terbaik</h4>${heatHtml}</div>
                    <div class="an-card"><h4 class="font-bold text-lg text-gray-900 mb-3">Kalender post</h4>${calHtml}</div>
                </div>
                <div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900 mb-1">Best Time per akun</h4>
                    <p class="text-[11px] text-gray-400 mb-2">Slot hari + 3 jam (WIB) dengan rata-rata views tertinggi untuk tiap akun, dari konten periode terpilih. Bukan janji performa — pola historis akun itu sendiri.</p>
                    ${bestTimeHtml}
                </div>
                <div class="an-card">
                    <h4 class="font-bold text-lg text-gray-900 mb-1">${esc(metrics.find(m => m.key === active).label)} per hari vs pembanding</h4>
                    <p class="text-[11px] text-gray-400 mb-3">Biru = periode ini, abu putus-putus = pembanding. Klik card KPI di atas untuk ganti seri.</p>
                    <div class="relative h-56"><canvas id="anInsightChart"></canvas></div>
                </div>
                <p class="text-[11px] text-gray-400 leading-relaxed">Tidak tersedia dari API platform, jadi disembunyikan/dilabeli: badge Ads & pembagian organik-iklan, simpan (TikTok), kunjungan profil, demografi audiens TikTok/Threads, asal views FYP, rata-rata tonton & selesai menonton TikTok. Yang tampil hanya data API resmi akun terhubung.</p>`;

            const ctx = document.getElementById('anInsightChart');
            if (ctx && typeof Chart !== 'undefined') {
                if (state._anInsightChart) state._anInsightChart.destroy();
                state._anInsightChart = new Chart(ctx, {
                    type: 'line',
                    data: {
                        labels,
                        datasets: [
                            { label: 'Periode ini', data: curSeries, borderColor: '#007AFF', backgroundColor: 'rgba(0,122,255,.12)', fill: true, tension: 0.3, spanGaps: true },
                            { label: 'Pembanding', data: prevSeries, borderColor: '#9CA3AF', borderDash: [5, 4], fill: false, tension: 0.3, spanGaps: true }
                        ]
                    },
                    options: { responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false } }
                });
            }
        }

        /* ============================================================
         * LAPORAN (2 Jan 2027): Unduh PDF = window.print dengan
         * print stylesheet di #view-analytics (dashboard.html),
         * pengguna memilih "Simpan sebagai PDF". Salin ringkasan =
         * teks shareable ke clipboard. TIDAK ada link publik —
         * laporan tidak pernah diunggah ke mana pun dari sini.
         * ============================================================ */
        function anReportSummaryText() {
            const per = state._anPeriod || {};
            const range = per.range || anRange();
            const cur = per.cur || [];
            const prev = per.prev || [];
            const views = anSum(cur, 'views'), eng = anSum(cur, 'engagement');
            const er = views ? (eng / views * 100).toFixed(2).replace('.', ',') : '0';
            const brand = state.activeBrand && state.activeBrand !== 'ALL' ? state.activeBrand : 'Semua brand';
            const platform = anGetPlatform() === AN_ALL ? 'Semua platform' : anGetPlatform();
            const lines = [
                `Laporan ContentPlanz — ${brand} (${platform})`,
                `Periode ${anFmtDay(range.from)} – ${anFmtDay(range.to)} (pembanding ${anFmtDay(range.prevFrom)} – ${anFmtDay(range.prevTo)})`,
                `Post tayang: ${cur.length} (sebelumnya ${prev.length})`,
                `Views: ${anFmt(views)} · Interaksi: ${anFmt(eng)} · Engagement rate: ${er}%`
            ];
            AN_PLATFORMS.forEach(pl => {
                const rows = cur.filter(r => r.platform === pl);
                if (rows.length) lines.push(`- ${pl}: ${rows.length} post, ${anFmt(anSum(rows, 'views'))} views`);
            });
            const top = cur.slice().sort((a, b) => anNum(b.views) - anNum(a.views))[0];
            if (top) lines.push(`Konten teratas: "${top.title || '(tanpa judul)'}" (${top.platform}, ${anFmt(top.views)} views)`);
            (state._anBestTime || []).slice(0, 5).forEach(a => {
                const dn = ['Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab', 'Min'];
                lines.push(`Best time @${String(a.username).replace(/^@/, '')} (${a.platform}): ${dn[a.best.di]} ${String(a.best.si * 3).padStart(2, '0')}.00–${String(a.best.si * 3 + 3).padStart(2, '0')}.00 WIB`);
            });
            lines.push('Views = seumur hidup konten yang terbit di periode (API platform), bukan views harian akun.');
            return lines.join('\n');
        }
        async function copyAnalyticsSummary() {
            const text = anReportSummaryText();
            try {
                await navigator.clipboard.writeText(text);
                showToast('Ringkasan laporan tersalin — tempel ke WA/email/dokumen.');
            } catch (e) {
                const ta = document.createElement('textarea');
                ta.value = text;
                document.body.appendChild(ta);
                ta.select();
                let ok = false;
                try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
                ta.remove();
                showToast(ok ? 'Ringkasan laporan tersalin.' : 'Gagal menyalin otomatis — browser memblokir clipboard.', !ok);
            }
        }
        function printAnalyticsReport() {
            showToast('Membuka dialog cetak — pilih "Simpan sebagai PDF" untuk mengunduh laporan.');
            window.print();
        }
