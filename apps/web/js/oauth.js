// ContentPlan — js/oauth.js
// Dipecah dari public/index.html baris 752-857, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
        function updateSwipeDNAIndicator() {
            const el = document.getElementById('swipe-dna-indicator');
            const sel = document.getElementById('swipe-brand');
            if (!el || !sel) return;
            const b = state.brands.find(x => x.brand_name === sel.value);
            if (b) {
                el.innerHTML = `<i class="ph-fill ph-brain"></i> DNA Aktif: ${esc(b.brand_name)} • Mood: ${esc(b.mood || b.tone_of_voice || 'Default')}`;
            }
        }

        // =========================================================================
        // OAUTH CONNECTIONS ("Posting ke")
        // =========================================================================
        function connectOAuthPlatform(platform, brandName) {
            /* brandName opsional: "Hubungkan ulang" mengisi brand akun yang
             * sedang diperbaiki, supaya reconnect tidak jatuh ke brands[0]
             * saat filter brand = All Brands. Tanpa brandName, perilaku lama:
             * brand aktif, atau brand pertama bila All Brands. */
            const targetBrand = brandName || (state.activeBrand === 'ALL'
                ? (state.brands[0] ? state.brands[0].brand_name : 'Bacon Files')
                : state.activeBrand);
            window.location.href = apiUrl(`/oauth?action=connect&platform=${encodeURIComponent(platform)}&brand=${encodeURIComponent(targetBrand)}`);
        }

        /* =====================================================================
         * BUG 4 (2026-11-29): STATUS OAUTH — SATU SUMBER KEBENARAN.
         * Dulu sidebar & Pengaturan menampilkan "Terhubung" dari status Sheet
         * (state.connections, kolom status "Connected"), padahal token bisa
         * sudah mati — terbukti Threads trashtalknfer: Sheet bilang Connected,
         * tapi API Meta menjawab "Session has expired on Friday, 20-Nov-26"
         * dan Analitik menandainya Offline.
         * Sekarang status diambil dari HASIL PEMERIKSAAN LIVE TERAKHIR:
         * state.liveAnalytics.byPlatform[p].connected — di api/social-sync.js
         * (mode analytics, perbaikan badge c7ccb49b) bernilai true HANYA
         * setelah API platform menjawab sukses. Selama belum ada pemeriksaan
         * live, tampil "Belum diperiksa" — TIDAK PERNAH ✓ Terhubung dari
         * status Sheet saja. Status di Sheet TIDAK diubah di sini.
         * Catatan: byPlatform dihitung PER PLATFORM (bukan per akun): bila
         * dua akun platform yang sama terhubung, connected=true bila SATU
         * saja berhasil; "Perlu hubungkan ulang" hanya bila semuanya gagal.
         * ===================================================================== */
        /* Satu akun, satu baris status terbaik: row lama non-Connected
         * (disconnected/expired) untuk platform+username yang sama
         * disembunyikan bila akun itu sudah Connected lagi (mis. di
         * brand lain) — jangan tampil kuning "Perlu hubungkan ulang"
         * untuk akun yang sebenarnya sudah terhubung. Row Connected
         * tidak pernah dibuang (multi-channel tetap tampil semua). */
        function bestStatusConnections(conns) {
            const keyOf = c => String(c.platform) + '|' + String(c.username || '').replace(/^@/, '').toLowerCase();
            const connectedKeys = new Set((conns || [])
                .filter(c => String(c.status || '').toLowerCase() === 'connected')
                .map(keyOf));
            return (conns || []).filter(c =>
                String(c.status || '').toLowerCase() === 'connected' || !connectedKeys.has(keyOf(c))
            );
        }

        /* Status live per akun bila social-sync menyediakannya
         * (byPlatform[p].accounts, saat ini TikTok): satu akun expired
         * tidak menguningkan akun lain yang sehat, dan sebaliknya.
         * Tanpa data per akun, jatuh ke status per platform. */
        function getConnLiveState(platform, conn, platformState) {
            const live = state.liveAnalytics && state.liveAnalytics.byPlatform
                ? state.liveAnalytics.byPlatform[platform] : null;
            const accounts = live && Array.isArray(live.accounts) ? live.accounts : null;
            if (accounts && accounts.length > 0 && conn) {
                const norm = v => String(v || '').replace(/^@/, '').toLowerCase();
                const hit = accounts.find(a =>
                    norm(a.username) === norm(conn.username) &&
                    String(a.brand_name || '') === String(conn.brand_name || ''));
                if (hit) return hit.connected ? 'live' : 'expired';
            }
            return platformState;
        }

        function getLiveOAuthStatus(platform) {
            const conns = bestStatusConnections((state.connections || []).filter(c => String(c.platform) === platform));
            if (conns.length === 0) return { state: 'not_connected', conns: conns };
            const live = state.liveAnalytics && state.liveAnalytics.byPlatform
                ? state.liveAnalytics.byPlatform[platform] : null;
            if (!live) return { state: 'unchecked', conns: conns };
            if (live.connected) return { state: 'live', conns: conns };
            return { state: 'expired', conns: conns, reason: getLiveOAuthReason(platform) };
        }

        /* Pesan error platform dari social-sync (mode analytics) diteruskan
         * sebagai summary.insights, mis. "Threads (trashtalknfer): Session
         * has expired on Friday, 20-Nov-26". Ambil baris untuk platform ini
         * supaya Pengaturan bisa menampilkan alasannya, bukan sekadar Offline. */
        function getLiveOAuthReason(platform) {
            const insights = (state.liveAnalytics && state.liveAnalytics.insights) || [];
            /* Utamakan baris peringatan "⚠️ Platform (user): <pesan error>"
             * dari social-sync; baris insight lain (mis. konten teratas) bisa
             * saja menyebut nama platform tanpa berisi pesan error. */
            const warn = insights.find(t => typeof t === 'string' && t.indexOf('⚠️') !== -1 && t.indexOf(platform) !== -1);
            const hit = warn || insights.find(t => typeof t === 'string' && t.indexOf(platform) !== -1);
            if (!hit) return '';
            return String(hit).replace(/^\s*⚠️\s*/, '').slice(0, 160);
        }

        /* Dipanggil ulang SETELAH pemeriksaan live selesai (lihat
         * fetchLiveAnalytics di analytics.js) — tanpa ini sidebar/Pengaturan
         * tetap menampilkan status saat bootstrap, selamanya. Aman dipanggil
         * sebelum view Settings dirender: masing-masing render mengecek
         * keberadaan container-nya sendiri. */
        function refreshOAuthStatusViews() {
            try { renderSidebarOAuth(); } catch (e) { console.error('render sidebar gagal:', e); }
            try { renderSettingsOAuthCards(); } catch (e) { console.error('render settings OAuth gagal:', e); }
        }

        /* Pemeriksaan ulang manual dari kartu Pengaturan saat status masih
         * "Belum diperiksa" (mis. pemeriksaan otomatis saat bootstrap belum
         * selesai / gagal). Memakai jalur yang sama dengan tombol "Tarik
         * Data API Terbaru" di Analitik. */
        function checkLiveOAuthStatus() {
            if (typeof fetchLiveAnalytics === 'function') fetchLiveAnalytics(true);
        }

        async function disconnectOAuth(connId, platformName) {
            const conn = state.connections.find(c => c.conn_id === connId);
            const label = conn ? `${conn.username} (${platformName || conn.platform})` : (platformName || 'OAuth');
            if (!await confirmDialog(`Putuskan koneksi ${label}? Feeds, analitik, dan auto-publish dari akun ini akan berhenti.`, 'Ya, putuskan')) return;
            const res = await apiPost('disconnect_oauth', { connId });
            if (res.success) {
                showToast(`Koneksi ${platformName || 'OAuth'} berhasil dibatalkan!`);
                bootstrapApp();
            } else {
                showToast("Gagal memutuskan koneksi: " + (res.error || "Error"), true);
            }
        }

        function renderSidebarOAuth() {
            const container = document.getElementById('sidebar-oauth-list');
            if (!container) return;
            const platforms = [
                { name: 'Instagram', icon: 'ph-instagram-logo' },
                { name: 'TikTok', icon: 'ph-tiktok-logo' },
                { name: 'Threads', icon: 'ph-at' },
                { name: 'YouTube', icon: 'ph-youtube-logo' }
            ];
            container.innerHTML = '';

            platforms.forEach(p => {
                const liveStatus = getLiveOAuthStatus(p.name);
                const matchingConns = liveStatus.conns.filter(c =>
                    state.activeBrand === 'ALL' || c.brand_name === state.activeBrand
                );

                if (matchingConns.length > 0) {
                    const accountBadges = matchingConns.map(c => {
                        const label = state.activeBrand === 'ALL'
                            ? `${c.username} (${c.brand_name})`
                            : c.username;
                        /* Status live, BUKAN status Sheet: live = hijau ✓;
                         * expired = kuning "Perlu hubungkan ulang" + tombol
                         * reconnect; unchecked = abu-abu "Belum diperiksa". */
                        const connState = getConnLiveState(p.name, c, liveStatus.state);
                        if (connState === 'live') {
                            return `
                            <div class="flex items-center justify-between gap-1 bg-green-50 border border-green-200 text-green-800 rounded-lg px-2 py-1 mt-1">
                                <span class="text-[10px] font-bold truncate" title="${esc(label)}">✓ ${esc(label)}</span>
                                <button type="button" onclick="disconnectOAuth('${c.conn_id}', '${p.name}')" class="text-red-500 hover:text-red-700 font-extrabold text-xs px-1 cursor-pointer" title="Putuskan koneksi ${esc(c.username)}">×</button>
                            </div>
                        `;
                        }
                        if (connState === 'expired') {
                            return `
                            <div class="bg-amber-50 border border-amber-200 text-amber-800 rounded-lg px-2 py-1 mt-1">
                                <div class="flex items-center justify-between gap-1">
                                    <span class="text-[10px] font-bold truncate" title="${esc(label)}">${esc(label)}</span>
                                    <button type="button" onclick="disconnectOAuth('${c.conn_id}', '${p.name}')" class="text-red-500 hover:text-red-700 font-extrabold text-xs px-1 cursor-pointer" title="Putuskan koneksi ${esc(c.username)}">×</button>
                                </div>
                                <div class="flex items-center justify-between gap-1 mt-0.5">
                                    <span class="text-[10px] font-bold">Perlu hubungkan ulang</span>
                                    <button type="button" onclick="connectOAuthPlatform('${p.name}', '${esc(c.brand_name)}')" class="text-[10px] font-bold text-blue-600 hover:underline cursor-pointer whitespace-nowrap">Hubungkan ulang</button>
                                </div>
                            </div>
                        `;
                        }
                        return `
                            <div class="flex items-center justify-between gap-1 bg-gray-50 border border-gray-200 text-gray-600 rounded-lg px-2 py-1 mt-1">
                                <span class="text-[10px] font-bold truncate" title="${esc(label)}">${esc(label)}</span>
                                <span class="text-[10px] font-medium whitespace-nowrap">Belum diperiksa</span>
                            </div>
                        `;
                    }).join('');

                    container.innerHTML += `
                        <div class="py-1 px-1">
                            <div class="flex items-center justify-between">
                                <span class="text-xs font-bold text-gray-800 flex items-center gap-2"><i class="ph-fill ${p.icon} text-base ${liveStatus.state === 'live' ? 'text-green-600' : liveStatus.state === 'expired' ? 'text-amber-600' : 'text-gray-400'}"></i> ${p.name}</span>
                                <button type="button" onclick="connectOAuthPlatform('${p.name}')" class="text-[10px] font-bold text-blue-600 hover:underline cursor-pointer">+ Akun</button>
                            </div>
                            ${accountBadges}
                        </div>
                    `;
                } else {
                    container.innerHTML += `
                        <div class="flex items-center justify-between py-1 px-1">
                            <span class="text-xs font-medium text-gray-600 flex items-center gap-2"><i class="ph ${p.icon} text-base"></i> ${p.name}</span>
                            <button type="button" onclick="connectOAuthPlatform('${p.name}')" class="bg-gray-900 hover:bg-black text-white text-[11px] font-bold px-3 py-1 rounded-full cursor-pointer">Hubungkan</button>
                        </div>
                    `;
                }
            });
        }

        function renderSettingsOAuthCards() {
            const container = document.getElementById('settings-oauth-cards');
            if (!container) return;
            const platforms = ['Instagram', 'TikTok', 'Threads', 'YouTube'];
            container.innerHTML = '';

            platforms.forEach(p => {
                const liveStatus = getLiveOAuthStatus(p);
                /* Multi-channel (8 Des 2026): SATU kartu per koneksi,
                 * bukan satu kartu per platform — dua channel YouTube
                 * brand yang sama tampil sebagai dua kartu terpisah dan
                 * bisa diputus / dihubungkan ulang sendiri-sendiri.
                 * Status live tetap per platform (lihat
                 * getLiveOAuthStatus); tiap kartu memakai username
                 * koneksinya sendiri. */
                const matching = liveStatus.conns.filter(c =>
                    state.activeBrand === 'ALL' || c.brand_name === state.activeBrand
                );
                if (matching.length === 0) {
                    container.innerHTML += `
                        <div class="apple-card p-6 flex flex-col justify-between gap-4">
                            <div class="flex justify-between items-center gap-2">
                                <h4 class="font-bold text-base text-gray-900">Koneksi ${p}</h4>
                                <button type="button" onclick="connectOAuthPlatform('${p}')" class="bg-gray-900 text-white px-4 py-2 rounded-full text-xs font-bold cursor-pointer">Hubungkan ${p}</button>
                            </div>
                            <p class="text-xs font-bold text-gray-500">Belum terhubung</p>
                            <p class="text-xs text-gray-500 leading-relaxed">
                                Sekali tersambung via OAuth 2.0, sistem otomatis menarik feeds, metrik analitik, komentar masuk, dan auto-publish sesuai slot jadwal.
                            </p>
                        </div>
                    `;
                    return;
                }
                matching.forEach(conn => {
                /* Status live (lihat getLiveOAuthStatus): Sheet "Connected"
                 * saja tidak cukup untuk menampilkan "Terhubung". */
                let statusHtml = '';
                let actionHtml = '';
                const connState = getConnLiveState(p, conn, liveStatus.state);
                if (connState === 'live') {
                    statusHtml = `<p class="text-xs font-bold text-green-700">✓ Terhubung (${esc(conn.username)}) — token terverifikasi API</p>`;
                    actionHtml = `<button type="button" onclick="disconnectOAuth('${conn.conn_id}', '${p}')" class="bg-red-50 hover:bg-red-100 text-red-600 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer">Putuskan Hubungan</button>`;
                } else if (connState === 'expired') {
                    statusHtml = `<p class="text-xs font-bold text-amber-700">Perlu hubungkan ulang (${esc(conn.username)}) — token kedaluwarsa / ditolak API</p>`
                        + (liveStatus.reason ? `<p class="text-[11px] text-amber-700/80 leading-relaxed mt-1">${esc(liveStatus.reason)}</p>` : '');
                    actionHtml = `<div class="flex gap-2">
                        <button type="button" onclick="connectOAuthPlatform('${p}', '${esc(conn.brand_name)}')" class="bg-amber-600 hover:bg-amber-700 text-white px-4 py-2 rounded-full text-xs font-bold cursor-pointer">Hubungkan ulang ${p}</button>
                        <button type="button" onclick="disconnectOAuth('${conn.conn_id}', '${p}')" class="bg-red-50 hover:bg-red-100 text-red-600 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer">Putuskan Hubungan</button>
                    </div>`;
                } else { /* 'unchecked' — pemeriksaan live belum ada hasilnya */
                    statusHtml = `<p class="text-xs font-bold text-gray-500">Belum diperiksa (${esc(conn.username)}) — status token belum dicek ke API ${p}</p>`;
                    actionHtml = `<div class="flex gap-2">
                        <button type="button" onclick="checkLiveOAuthStatus()" class="bg-gray-900 text-white px-4 py-2 rounded-full text-xs font-bold cursor-pointer">Periksa status</button>
                        <button type="button" onclick="disconnectOAuth('${conn.conn_id}', '${p}')" class="bg-red-50 hover:bg-red-100 text-red-600 px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer">Putuskan Hubungan</button>
                    </div>`;
                }
                container.innerHTML += `
                    <div class="apple-card p-6 flex flex-col justify-between gap-4">
                        <div class="flex justify-between items-center gap-2">
                            <h4 class="font-bold text-base text-gray-900">Koneksi ${p} — ${esc(conn.username || '')}</h4>
                            ${actionHtml}
                        </div>
                        ${statusHtml}
                        <p class="text-xs text-gray-500 leading-relaxed">
                            Sekali tersambung via OAuth 2.0, sistem otomatis menarik feeds, metrik analitik, komentar masuk, dan auto-publish sesuai slot jadwal.
                        </p>
                    </div>
                `;
                });
            });
        }
