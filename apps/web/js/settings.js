// ContentPlan — js/settings.js
// Dipecah dari public/index.html baris 1551-1581, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
        /* 2026-11-29 (Grup B, bug #10): tombol di Kalender dulu berlabel
         * "Atur Slot Posting" padahal hanya navigate('settings') — tanpa
         * dialog pengaturan apa pun. Sekarang labelnya jujur ("Kelola Slot
         * di Pengaturan", lihat index.html) dan fungsi ini mendaratkan
         * pengguna langsung di kartu slot halaman Pengaturan. TIDAK ada
         * dialog pengaturan slot baru — yang dibuka tetap matriks slot
         * yang sudah ada. */
        function goToSlotSettings() {
            navigate('settings');
            /* navigate() me-render view Pengaturan secara sinkron, tapi
             * scroll dilakukan setelah paint supaya anchor sudah ada dan
             * scrollTop=0 dari navigate() tidak menimpa. */
            requestAnimationFrame(() => {
                const el = document.getElementById('slot-settings-card');
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
            });
        }

        function renderSlotMatrix() {
            const tbody = document.getElementById('slot-matrix-body');
            if (!tbody) return;
            const selectedBrand = document.getElementById('slot-brand-filter').value;
            const days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
            const brandSlots = state.slots.filter(s => s.brand_name === selectedBrand);
            tbody.innerHTML = '';

            if (brandSlots.length === 0) {
                tbody.innerHTML = `<tr><td colspan="9" class="py-6 text-xs text-gray-400">Belum ada slot jam untuk brand ini. Klik "+ Tambah jam" di atas.</td></tr>`;
                return;
            }

            brandSlots.forEach(s => {
                const slotClean = cleanTimeStr(s.time_slot, '19:00');
                let checkboxes = days.map(d => `
                    <td class="py-3"><input type="checkbox" ${isTruthyDb(s[d]) ? 'checked' : ''} onchange="apiPost('toggle_slot', {slotId:'${s.slot_id}', dayKey:'${d}', value:this.checked})" class="w-4 h-4 accent-indigo-600 cursor-pointer"></td>
                `).join('');
                tbody.innerHTML += `<tr><td class="py-3 text-left font-bold">${slotClean}</td>${checkboxes}<td><button type="button" onclick="deleteSlotById('${s.slot_id}', '${slotClean}')" class="text-red-500 cursor-pointer"><i class="ph ph-trash"></i></button></td></tr>`;
            });
        }

        async function deleteSlotById(slotId, timeLabel) {
            if (!await confirmDialog(`Hapus slot jam ${timeLabel}? Konten yang sudah terjadwal di jam itu tidak ikut terhapus, tapi tidak akan ada lagi slot kosong di jam tersebut.`)) return;
            await apiPost('delete_slot', { slotId });
            showToast(`Slot jam ${timeLabel} dihapus.`);
            bootstrapApp();
        }

        async function createNewSlot() {
            const brandName = document.getElementById('slot-brand-filter').value;
            if (!brandName) return showToast("Pilih brand terlebih dahulu!", true);
            const timeSlot = document.getElementById('new-slot-time').value;
            await apiPost('add_slot', { brandName, timeSlot });
            showToast(`Slot jam ${timeSlot} ditambahkan!`);
            bootstrapApp();
        }


        /* Activity log transparan (adopsi NeuraGrowth, 14 Des 2026). */
        async function renderActivityLog() {
            const el = document.getElementById('activity-log-list');
            if (!el) return;
            el.innerHTML = 'Memuat...';
            const res = await apiPost('get_activity_log', { limit: 30 });
            if (!res || !res.success) {
                el.innerHTML = 'Gagal memuat riwayat: ' + esc((res && res.error) || 'tidak diketahui');
                return;
            }
            if (!res.activity || !res.activity.length) {
                el.innerHTML = 'Belum ada aktivitas tercatat.';
                return;
            }
            el.innerHTML = res.activity.map(a => {
                const ok = String(a.details || '') === 'ok';
                const when = a.timestamp ? new Date(a.timestamp).toLocaleString('id-ID') : '';
                return `<div class="flex items-start gap-2 border-b border-gray-50 pb-2">
                    <span class="font-bold ${ok ? 'text-emerald-600' : 'text-red-600'}">${ok ? 'OK' : 'GAGAL'}</span>
                    <span class="flex-1"><b class="text-gray-800">${esc(a.action || '')}</b> <span class="text-gray-400">${esc(a.module || '')}</span><br>${esc(a.details || '')}</span>
                    <span class="text-gray-400 whitespace-nowrap">${esc(when)}</span>
                </div>`;
            }).join('');
        }
