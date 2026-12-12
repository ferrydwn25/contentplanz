// ContentPlan — js/calendar.js
// Dipecah dari public/index.html baris 1243-1299, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
        // =========================================================================
        // KALENDER, SWIPE, COMPOSER, ASSETS, SLOT & BRAND DNA
        // =========================================================================
        function changeCalMonth(delta) {
            state.calMonth += delta;
            if (state.calMonth > 11) { state.calMonth = 0; state.calYear++; }
            if (state.calMonth < 0) { state.calMonth = 11; state.calYear--; }
            renderCalendar();
        }

        function goToToday() {
            const now = new Date();
            state.calYear = now.getFullYear();
            state.calMonth = now.getMonth();
            renderCalendar();
        }

        /* Warna per platform (2026-11-28): border kiri + dot event
         * diwarnai menurut platform — YouTube merah, TikTok cyan,
         * Instagram magenta, Threads hitam. Warna STATUS tetap
         * dipertahankan lewat background + warna teks (Ready hijau,
         * Idea/Draft abu, Published ungu, default/Planned biru), jadi
         * status dan platform tidak bertabrakan: platform = aksen kiri,
         * status = isi chip. */
        const platformCls = { 'YouTube': 'cal-plat-youtube', 'TikTok': 'cal-plat-tiktok', 'Instagram': 'cal-plat-instagram', 'Threads': 'cal-plat-threads' };

        /* Kelas warna platform untuk satu konten kalender. Nilai platform
         * di CONTENTS umumnya persis 'YouTube'/'TikTok'/'Instagram'/
         * 'Threads' (sesuai opsi comp-platform), tapi dinormalisasi juga
         * secara case-insensitive supaya varian dari Sheet tetap terwarnai.
         * Platform tak dikenal -> abu-abu netral. */
        function platformCalClass(p) {
            const key = String(p || '').trim();
            if (platformCls[key]) return platformCls[key];
            const s = key.toLowerCase();
            if (s.includes('youtube')) return 'cal-plat-youtube';
            if (s.includes('tiktok')) return 'cal-plat-tiktok';
            if (s.includes('instagram')) return 'cal-plat-instagram';
            if (s.includes('thread')) return 'cal-plat-threads';
            return 'cal-plat-other';
        }

        function renderCalendar() {
            const monthNames = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
            document.getElementById('cal-month-label').innerText = `${monthNames[state.calMonth]} ${state.calYear}`;
            const grid = document.getElementById('calendar-grid');
            if (!grid) return;
            grid.innerHTML = '';

            const firstDay = new Date(state.calYear, state.calMonth, 1).getDay();
            const startOffset = firstDay === 0 ? 6 : firstDay - 1;
            const daysInMonth = new Date(state.calYear, state.calMonth + 1, 0).getDate();

            /* Grup A: baca post ternormalisasi (core.js) — status &
             * tanggal dari Sheet apa adanya; post tanpa scheduled_date
             * tidak muncul di tanggal mana pun (bukan ditempel ke slot). */
            const filteredContents = getNormalizedContents();
            const todayStr = localDateStr(new Date());
            const statusCls = { 'Ready': 'cal-event-ready', 'Idea': 'cal-event-idea', 'Draft': 'cal-event-idea', 'Published': 'cal-event-published' };

            for (let i = 0; i < startOffset; i++) grid.innerHTML += `<div class="cal-cell bg-gray-50/50"></div>`;

            let monthScheduledCount = 0;

            for (let day = 1; day <= daysInMonth; day++) {
                const fullDate = `${state.calYear}-${String(state.calMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                const dayContents = filteredContents.filter(c => c.isScheduled && c.scheduled_date === fullDate);
                monthScheduledCount += dayContents.length;
                const isToday = fullDate === todayStr;
                let htmlEvents = '';

                dayContents.forEach(c => {
                    const tClean = cleanTimeStr(c.scheduled_time, '');
                    htmlEvents += `
                        <div class="cal-event ${statusCls[c.content_status] || ''} ${platformCalClass(c.platform)} flex items-center justify-between gap-1 group">
                            <span class="cal-dot"></span>
                            <span onclick="editPostInComposer('${c.content_id}')" class="truncate flex-1">${tClean ? esc(tClean) + ' · ' : ''}${esc(c.content_title)}</span>${c.isExample ? '<span class="text-[9px] font-bold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full shrink-0">Contoh</span>' : ''}
                            <button type="button" onclick="event.stopPropagation(); deletePostById('${c.content_id}')" class="opacity-60 hover:opacity-100 text-red-600 font-bold px-1 cursor-pointer" title="Hapus jadwal">×</button>
                        </div>
                    `;
                });

                /* Slot kosong tidak ditampilkan (2026-11-28, permintaan
                 * Ferry): sel tanggal hanya berisi konten terjadwal; bila
                 * belum ada slot yang terisi, sel dibiarkan kosong. */

                grid.innerHTML += `<div class="cal-cell${isToday ? ' cal-today' : ''}"><div class="text-xs font-bold ${isToday ? 'text-blue-700' : 'text-gray-800'} mb-1">${day}${isToday ? ' <span class="text-[9px] bg-blue-600 text-white px-1.5 py-0.5 rounded-full align-middle">Hari ini</span>' : ''}</div>${htmlEvents}</div>`;
            }

            /* Grup A — empty state: kalender sebelumnya diam saja saat
             * kosong (grid sel kosong tanpa penjelasan). Tampilkan panel
             * di bawah grid + CTA ke Buat Post bila bulan ini tidak ada
             * satu pun post terjadwal. Post yang belum dijadwalkan TIDAK
             * dihitung sebagai terjadwal. */
            const calEmptyEl = document.getElementById('cal-empty-state');
            if (calEmptyEl) {
                if (monthScheduledCount === 0) {
                    const unscheduled = filteredContents.filter(c => !c.isScheduled && c.content_status !== 'Published').length;
                    const calEmptyText = document.getElementById('cal-empty-text');
                    if (calEmptyText) calEmptyText.innerText = unscheduled > 0
                        ? `Belum ada post terjadwal di bulan ini. Ada ${unscheduled} post yang belum dijadwalkan — atur tanggalnya di Buat Post.`
                        : 'Belum ada post terjadwal di bulan ini.';
                    calEmptyEl.classList.remove('hidden');
                } else {
                    calEmptyEl.classList.add('hidden');
                }
            }
        }

