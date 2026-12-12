// ContentPlan — js/swipe.js
// Dipecah dari public/index.html baris 1300-1332, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
//
// 2026-11-29 (Grup B, bug #3): riwayat batch ditambahkan di sini.
// Akar masalah: executeBatchGenerate() hanya toast + bootstrap + navigate
// ke kalender — tidak ada tempat yang menyimpan JEJAK batch itu sendiri.
// Begitu pengguna pindah menu, tidak ada lagi yang menampilkan batch yang
// baru dibuat ("Batch #2 sempat tampil, lalu lenyap"). Perbaikan langsung:
// simpan riwayat batch di localStorage (satu key per brand) dan render
// daftarnya di view Swipe setiap kali view dibuka. Tanpa perubahan server.
// Desain persistensi server (tab Sheet baru + route GAS) ada di NOTES.md
// Grup B sebagai follow-up — bukan penghambat perbaikan ini.
        function togglePillar(el, pillarName) {
            el.classList.toggle('pillar-selected');
            if (state.selectedPillars.includes(pillarName)) {
                state.selectedPillars = state.selectedPillars.filter(p => p !== pillarName);
            } else {
                state.selectedPillars.push(pillarName);
            }
        }

        /* ---- Riwayat batch Swipe (localStorage, per brand) ---- */
        const SWIPE_HISTORY_MAX = 20; /* batasi supaya localStorage tidak membengkak */
        const SWIPE_HISTORY_KEY_PREFIX = 'contentplan_swipe_batches_';

        function swipeHistoryBrand() {
            const sel = document.getElementById('swipe-brand');
            if (sel && sel.value) return sel.value;
            if (state.activeBrand && state.activeBrand !== 'ALL') return state.activeBrand;
            return 'ALL';
        }

        function swipeHistoryKey(brand) {
            return SWIPE_HISTORY_KEY_PREFIX + encodeURIComponent(brand || 'ALL');
        }

        function loadSwipeBatchHistory(brand) {
            try {
                const raw = localStorage.getItem(swipeHistoryKey(brand));
                if (!raw) return [];
                const arr = JSON.parse(raw);
                return Array.isArray(arr) ? arr : [];
            } catch (e) {
                return [];
            }
        }

        function saveSwipeBatchHistory(brand, entries) {
            try {
                localStorage.setItem(swipeHistoryKey(brand), JSON.stringify(entries.slice(0, SWIPE_HISTORY_MAX)));
            } catch (e) {
                console.warn('Riwayat batch Swipe tidak bisa disimpan:', e);
            }
        }

        /* Catat satu batch yang baru dibuat. `created` = jumlah yang
         * dilaporkan server (res.count); bila server tidak melaporkannya,
         * simpan null dan tampilkan jumlah yang diminta (jujur, bukan
         * berpura-pura sudah terbuat). Nomor batch berurutan per brand. */
        function recordSwipeBatch(opts) {
            const brand = opts.brand;
            const entries = loadSwipeBatchHistory(brand);
            const nextNo = entries.reduce((m, e) => Math.max(m, Number(e.n) || 0), 0) + 1;
            entries.unshift({
                n: nextNo,
                brand: brand,
                platform: opts.platform || '',
                pillars: opts.pillars || [],
                requested: opts.requested || 0,
                created: (typeof opts.created === 'number' && Number.isFinite(opts.created)) ? opts.created : null,
                at: new Date().toISOString()
            });
            saveSwipeBatchHistory(brand, entries);
            return nextNo;
        }

        function swipeBatchDateLabel(iso) {
            if (!iso) return '–';
            const d = new Date(iso);
            if (isNaN(d.getTime())) return '–';
            return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })
                + ' • ' + d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        }

        /* Render daftar riwayat batch untuk brand yang sedang dipilih di
         * view Swipe. Dipanggil setiap kali view Swipe dibuka (lihat
         * VIEW_RENDERERS.swipe di core.js) + saat ganti brand di dropdown
         * Swipe, jadi daftarnya bertahan walau pindah menu / reload. */
        function renderSwipeBatchHistory() {
            const box = document.getElementById('swipe-batch-history');
            if (!box) return;
            const brand = swipeHistoryBrand();
            const entries = loadSwipeBatchHistory(brand);

            if (entries.length === 0) {
                box.innerHTML = `
                    <div class="text-center">
                        <h3 class="font-extrabold text-sm text-gray-900 mb-1">Riwayat batch</h3>
                        <p class="text-xs text-gray-500">Belum ada batch untuk ${esc(brand)} — batch yang dibuat di sini akan tercatat di bawah dan tetap tersimpan walau pindah menu.</p>
                    </div>`;
                return;
            }

            box.innerHTML = `
                <div class="flex items-center justify-between mb-2">
                    <h3 class="font-extrabold text-sm text-gray-900">Riwayat batch — ${esc(brand)}</h3>
                    <button type="button" onclick="clearSwipeBatchHistory()" class="text-[11px] font-bold text-red-500 hover:underline cursor-pointer">Hapus riwayat</button>
                </div>
                <div class="space-y-2">
                    ${entries.map(e => `
                        <div class="bg-white border border-gray-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
                            <div class="min-w-0">
                                <p class="font-bold text-sm text-gray-900">Batch #${esc(String(e.n))} • ${esc(e.platform || '')}</p>
                                <p class="text-[11px] text-gray-500 mt-0.5">${esc(swipeBatchDateLabel(e.at))} • ${(e.created !== null && e.created !== undefined) ? esc(String(e.created)) + ' konten dibuat' : esc(String(e.requested || 0)) + ' konten diminta'}</p>
                                ${(e.pillars && e.pillars.length > 0) ? `<p class="text-[11px] text-gray-400 mt-0.5 truncate">Pilar: ${esc(e.pillars.join(', '))}</p>` : ''}
                            </div>
                            <button type="button" onclick="navigate('calendar')" class="apple-btn-secondary px-3 py-1.5 text-[11px] whitespace-nowrap shrink-0">Lihat di Kalender ↗</button>
                        </div>`).join('')}
                </div>
                <p class="text-[11px] text-gray-400 mt-2 text-center">Riwayat tersimpan di perangkat ini (per brand). Sinkronisasi riwayat ke server belum tersedia — lihat NOTES.md Grup B.</p>`;
        }

        async function clearSwipeBatchHistory() {
            const brand = swipeHistoryBrand();
            if (!await confirmDialog(`Hapus riwayat batch untuk ${brand}? Daftar batch di perangkat ini akan hilang; post yang sudah dibuat di Kalender tidak ikut terhapus.`, 'Ya, hapus')) return;
            try { localStorage.removeItem(swipeHistoryKey(brand)); } catch (e) { /* abaikan */ }
            renderSwipeBatchHistory();
            showToast('Riwayat batch ' + brand + ' dihapus.');
        }

        async function executeBatchGenerate() {
            const pillars = state.selectedPillars.length > 0 ? state.selectedPillars : ['Edukasi', 'Hiburan', 'Cerita Brand'];
            const brandName = document.getElementById('swipe-brand').value;
            if (!brandName) return showToast("Tambahkan brand terlebih dahulu!", true);

            const platform = document.getElementById('swipe-platform').value;
            const count = parseInt(document.getElementById('swipe-count').value);
            const btn = document.getElementById('btn-buat-batch');

            btn.innerText = "Meracik Batch dari Brand DNA...";
            btn.disabled = true;
            const res = await apiPost('generate_batch', { brandName, platform, pillars, count });
            btn.innerText = "Buat batch";
            btn.disabled = false;

            if (res.success) {
                /* Bug #3: catat batch ke riwayat lokal SEBELUM pindah view,
                 * supaya jejaknya tetap ada saat pengguna kembali ke Swipe. */
                const batchNo = recordSwipeBatch({ brand: brandName, platform, pillars, requested: count, created: res.count });
                renderSwipeBatchHistory();
                showToast(`Berhasil membuat ${res.count} konten sesuai DNA ${brandName}! (Batch #${batchNo})`);
                await bootstrapApp();
                navigate('calendar');
            } else {
                showToast("Gagal membuat batch: " + (res.error || "Unknown error"), true);
            }
        }

