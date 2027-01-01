// ContentPlan — js/calendar.js
// Dipecah dari public/index.html baris 1243-1299, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
//
// Kalender Notion-style (2 Jan 2027): chip post bisa di-drag antar tanggal
// (HTML5 draggable, desktop), klik chip membuka popup detail/edit
// (#cal-post-modal di dashboard.html), klik sel tanggal membuka composer
// terisi tanggal itu. Di HP (drag HTML5 tidak jalan) pindah tanggal lewat
// field Tanggal di popup lalu Simpan. Simpan/drag memakai
// apiPost('save_composer_post', { payload, autoQueue: false }) dengan
// payload LENGKAP dari baris state.contents — hanya field yang diubah
// (tanggal drag / field popup) yang berbeda, field lain (video_url,
// thumbnail_url, youtube_privacy, made_for_kids, tiktok_options,
// youtube_conn_id) dipertahankan apa adanya. Update optimistik di
// state.contents + renderCalendar(); gagal -> rollback + toast error.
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
         * Idea/Draft abu, Published ungu, Needs Approval amber,
         * default/Planned biru), jadi status dan platform tidak
         * bertabrakan: platform = aksen kiri, status = isi chip. */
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

        /* Status kanonis untuk tampilan/popup kalender. normalizePost()
         * (core.js) memaksa status tak dikenal jadi 'Draft', jadi status
         * 'Needs Approval' (dan variannya: needs_approval / Pending
         * Approval) harus dibaca dari baris MENTAH state.contents, bukan
         * dari hasil normalisasi. Status dikenal lain dikembalikan apa
         * adanya; kosong/tak dikenal -> '' (pemanggil pakai fallback
         * normalisasi). */
        const CAL_POST_STATUSES = ['Idea', 'Draft', 'Planned', 'Production', 'Needs Approval', 'Ready', 'Published'];
        function calCanonicalStatus(rawStatus) {
            const s = String(rawStatus || '').trim();
            if (!s) return '';
            if (/approval/i.test(s)) return 'Needs Approval';
            const hit = CAL_POST_STATUSES.find(x => x.toLowerCase() === s.toLowerCase());
            return hit || '';
        }
        function calRawRow(contentId) {
            return (state.contents || []).find(x => String(x.content_id) === String(contentId)) || null;
        }
        function calEffectiveStatus(row) {
            if (!row) return 'Draft';
            return calCanonicalStatus(row.content_status)
                || (typeof normalizePost === 'function' ? normalizePost(row).content_status : 'Draft');
        }

        /* Payload lengkap save_composer_post dari satu baris
         * state.contents + overrides (hanya field yang diubah pemanggil).
         * Bentuk field mengikuti payload submitComposerPost (composer.js)
         * supaya backend menerima persis format yang sama; field yang
         * tidak disentuh popup/drag dipertahankan dari baris aslinya. */
        function calBuildPayload(row, overrides) {
            const n = typeof normalizePost === 'function' ? normalizePost(row) : row;
            const payload = {
                content_id: row.content_id,
                brand_name: row.brand_name || '',
                platform: row.platform || 'YouTube',
                content_pillar: row.content_pillar || 'Edukasi',
                content_status: calEffectiveStatus(row),
                content_title: row.content_title || '',
                caption: row.caption || '',
                thumbnail_url: row.thumbnail_url || '',
                video_url: row.video_url || '',
                youtube_privacy: row.youtube_privacy || 'private',
                made_for_kids: typeof isTruthyDb === 'function' ? isTruthyDb(row.made_for_kids) : !!row.made_for_kids,
                scheduled_date: n.scheduled_date || row.scheduled_date || '',
                scheduled_time: cleanTimeStr(row.scheduled_time, ''),
                /* Apa adanya dari baris (objek/string JSON/null) — opsi
                 * TikTok yang sudah dipilih tidak boleh hilang hanya
                 * karena post digeser tanggalnya di kalender. */
                tiktok_options: row.tiktok_options !== undefined ? row.tiktok_options : null
            };
            if (row.youtube_conn_id) payload.youtube_conn_id = row.youtube_conn_id;
            Object.assign(payload, overrides || {});
            /* Sama seperti composer: ganti platform menjauh dari TikTok
             * -> opsi TikTok lama tidak ikut nempel. */
            if (overrides && overrides.platform && overrides.platform !== 'TikTok') payload.tiktok_options = null;
            return payload;
        }

        /* Satu jalur simpan untuk drag + popup: optimistik dulu
         * (state.contents + render), lalu apiPost; gagal -> rollback
         * persis ke snapshot sebelum diubah + toast error. Satu post
         * hanya boleh satu simpan berjalan (drag/save dobel tidak
         * balapan urutan sampai ke server). */
        const calSavingIds = new Set();
        async function calSavePost(contentId, overrides, successMsg) {
            const row = calRawRow(contentId);
            if (!row) { showToast('Post tidak ditemukan — muat ulang halaman.', true); return false; }
            const key = String(contentId);
            if (calSavingIds.has(key)) { showToast('Post ini masih menyimpan, tunggu sebentar…', true); return false; }
            const snapshot = Object.assign({}, row);
            const payload = calBuildPayload(snapshot, overrides);
            calSavingIds.add(key);
            Object.assign(row, overrides);
            renderCalendar();
            let res = null;
            try {
                res = await apiPost('save_composer_post', { payload: payload, autoQueue: false });
            } catch (err) {
                res = { success: false, error: err && err.message };
            } finally {
                calSavingIds.delete(key);
            }
            if (res && res.success) {
                if (successMsg) showToast(successMsg);
                return true;
            }
            /* Rollback: kembalikan field snapshot, buang field baru yang
             * sempat ditambahkan overrides tapi tidak ada di snapshot. */
            Object.keys(row).forEach(k => { if (!(k in snapshot)) delete row[k]; });
            Object.assign(row, snapshot);
            renderCalendar();
            showToast('Gagal menyimpan: ' + ((res && res.error) || 'Error') + ' — perubahan dibatalkan.', true);
            return false;
        }

        /* Drag chip ke tanggal lain: hanya scheduled_date yang berubah,
         * jam + semua field lain dipertahankan payload lengkap. */
        function calMovePostToDate(contentId, dateStr) {
            const row = calRawRow(contentId);
            if (!row || !dateStr) return;
            const n = typeof normalizePost === 'function' ? normalizePost(row) : row;
            if (n.scheduled_date === dateStr) return;
            calSavePost(contentId, { scheduled_date: dateStr },
                `Dipindah ke ${dateStr}${cleanTimeStr(row.scheduled_time, '') ? ' jam ' + cleanTimeStr(row.scheduled_time, '') : ''}.`);
        }

        /* Klik sel tanggal (area kosong / tombol +): composer post baru
         * terisi tanggal sel itu (jam default composer 19:00). */
        function openCalNewPostForDate(dateStr) {
            if (typeof openNewComposerPost !== 'function') return;
            openNewComposerPost();
            const dateEl = document.getElementById('comp-date');
            if (dateEl) dateEl.value = dateStr;
            if (typeof updateLivePreview === 'function') updateLivePreview();
        }

        // -----------------------------------------------------------------
        // POPUP DETAIL/EDIT POST (#cal-post-modal)
        // -----------------------------------------------------------------
        let calModalPostId = '';

        function calFillSelectOptions(sel, values, current) {
            if (!sel) return;
            const list = values.slice();
            if (current && list.indexOf(current) === -1) list.push(current);
            sel.innerHTML = list.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
            if (current) sel.value = current;
        }

        function openCalPostModal(contentId) {
            const row = calRawRow(contentId);
            const modal = document.getElementById('cal-post-modal');
            if (!row || !modal) return;
            calModalPostId = String(row.content_id);
            const n = typeof normalizePost === 'function' ? normalizePost(row) : row;
            const status = calEffectiveStatus(row);

            document.getElementById('cal-modal-title').value = row.content_title || '';
            document.getElementById('cal-modal-caption').value = row.caption || '';
            document.getElementById('cal-modal-date').value = n.scheduled_date || '';
            document.getElementById('cal-modal-time').value = cleanTimeStr(row.scheduled_time, '');

            const statusSel = document.getElementById('cal-modal-status');
            calFillSelectOptions(statusSel, CAL_POST_STATUSES, status);
            /* Label Ready sama seperti composer (auto-publish cron). */
            const readyOpt = statusSel.querySelector('option[value="Ready"]');
            if (readyOpt) readyOpt.textContent = 'Ready (Auto-Publish Cron)';

            calFillSelectOptions(document.getElementById('cal-modal-platform'),
                ['YouTube', 'TikTok', 'Instagram', 'Threads'], row.platform || 'YouTube');
            calFillSelectOptions(document.getElementById('cal-modal-brand'),
                (state.brands || []).map(b => b.brand_name).filter(Boolean), row.brand_name || '');

            const badge = document.getElementById('cal-modal-status-badge');
            if (badge) {
                badge.textContent = status;
                badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ' + (
                    status === 'Needs Approval' ? 'bg-amber-100 text-amber-800' :
                    status === 'Ready' ? 'bg-green-100 text-green-700' :
                    status === 'Published' ? 'bg-purple-100 text-purple-700' :
                    'bg-gray-100 text-gray-600');
            }

            const thumb = document.getElementById('cal-modal-thumb');
            if (thumb) {
                if (row.thumbnail_url) {
                    thumb.onerror = () => thumb.classList.add('hidden');
                    thumb.src = row.thumbnail_url;
                    thumb.classList.remove('hidden');
                } else {
                    thumb.removeAttribute('src');
                    thumb.classList.add('hidden');
                }
            }

            modal.classList.remove('hidden');
            modal.classList.add('flex');
        }

        function closeCalPostModal() {
            const modal = document.getElementById('cal-post-modal');
            if (!modal) return;
            modal.classList.add('hidden');
            modal.classList.remove('flex');
            calModalPostId = '';
        }

        async function saveCalPostModal() {
            if (!calModalPostId) return;
            const title = document.getElementById('cal-modal-title').value.trim();
            const dateStr = document.getElementById('cal-modal-date').value;
            if (!title) return showToast('Judul tidak boleh kosong!', true);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return showToast('Tanggal wajib diisi.', true);
            const overrides = {
                content_title: title,
                caption: document.getElementById('cal-modal-caption').value,
                scheduled_date: dateStr,
                scheduled_time: cleanTimeStr(document.getElementById('cal-modal-time').value, ''),
                content_status: document.getElementById('cal-modal-status').value,
                platform: document.getElementById('cal-modal-platform').value,
                brand_name: document.getElementById('cal-modal-brand').value
            };
            const btn = document.getElementById('cal-modal-save');
            const origText = btn ? btn.innerText : '';
            if (btn) { btn.disabled = true; btn.innerText = 'Menyimpan…'; }
            const ok = await calSavePost(calModalPostId, overrides, 'Post tersimpan.');
            if (btn) { btn.disabled = false; btn.innerText = origText; }
            if (ok) closeCalPostModal();
        }

        /* Buka di Composer: edit lengkap (video, panel TikTok/YouTube)
         * tetap di composer; perubahan popup yang belum disimpan tidak
         * ikut terbawa. */
        function openCalModalInComposer() {
            const id = calModalPostId;
            closeCalPostModal();
            if (id && typeof editPostInComposer === 'function') editPostInComposer(id);
        }

        /* Hapus dari popup: tutup popup dulu supaya dialog konfirmasi
         * (deletePostById, z sama) tidak tertutup di belakang popup. */
        function deleteCalModalPost() {
            const id = calModalPostId;
            closeCalPostModal();
            if (id && typeof deletePostById === 'function') deletePostById(id);
        }

        document.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            const modal = document.getElementById('cal-post-modal');
            if (modal && !modal.classList.contains('hidden')) closeCalPostModal();
        });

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
             * tidak muncul di tanggal mana pun (bukan ditempel ke slot).
             * Status efektif dibaca dari baris mentah supaya
             * 'Needs Approval' tidak tercoerce jadi 'Draft'. */
            const filteredContents = getNormalizedContents();
            const todayStr = localDateStr(new Date());
            const statusCls = { 'Ready': 'cal-event-ready', 'Idea': 'cal-event-idea', 'Draft': 'cal-event-idea', 'Published': 'cal-event-published', 'Needs Approval': 'cal-event-approval' };

            for (let i = 0; i < startOffset; i++) grid.innerHTML += `<div class="cal-cell bg-gray-50/50"></div>`;

            let monthScheduledCount = 0;

            for (let day = 1; day <= daysInMonth; day++) {
                const fullDate = `${state.calYear}-${String(state.calMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
                const dayContents = filteredContents
                    .filter(c => c.isScheduled && c.scheduled_date === fullDate)
                    .sort((a, b) => String(a.scheduled_time || '99:99').localeCompare(String(b.scheduled_time || '99:99'))
                        || String(a.content_title || '').localeCompare(String(b.content_title || '')));
                monthScheduledCount += dayContents.length;
                const isToday = fullDate === todayStr;
                let htmlEvents = '';

                dayContents.forEach(c => {
                    const tClean = cleanTimeStr(c.scheduled_time, '');
                    const effStatus = calEffectiveStatus(calRawRow(c.content_id) || c);
                    /* Post Published sudah tayang — tidak bisa di-drag
                     * pindah tanggal (popup tetap bisa dibuka). */
                    const draggable = effStatus !== 'Published';
                    htmlEvents += `
                        <div class="cal-event ${statusCls[effStatus] || ''} ${platformCalClass(c.platform)} flex items-center justify-between gap-1 group" data-content-id="${esc(c.content_id)}" ${draggable ? 'draggable="true"' : ''} title="${esc(effStatus)} · ${esc(c.platform || '')}${draggable ? ' — seret untuk pindah tanggal, klik untuk edit' : ' — klik untuk detail'}">
                            <span class="cal-dot"></span>
                            <span class="truncate flex-1">${tClean ? esc(tClean) + ' · ' : ''}${esc(c.content_title)}</span>${effStatus === 'Needs Approval' ? '<span class="text-[9px] font-bold bg-amber-200 text-amber-900 px-1.5 py-0.5 rounded-full shrink-0">Approval</span>' : ''}${c.isExample ? '<span class="text-[9px] font-bold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full shrink-0">Contoh</span>' : ''}
                            <button type="button" data-cal-delete="${esc(c.content_id)}" class="opacity-60 hover:opacity-100 text-red-600 font-bold px-1 cursor-pointer" title="Hapus jadwal">×</button>
                        </div>
                    `;
                });

                grid.innerHTML += `<div class="cal-cell${isToday ? ' cal-today' : ''}" data-date="${fullDate}" title="Klik untuk buat post di tanggal ini"><div class="flex items-center justify-between mb-1"><span class="text-xs font-bold ${isToday ? 'text-blue-700' : 'text-gray-800'}">${day}${isToday ? ' <span class="text-[9px] bg-blue-600 text-white px-1.5 py-0.5 rounded-full align-middle">Hari ini</span>' : ''}</span><button type="button" class="cal-add-btn" data-cal-add="${fullDate}" title="Buat post ${fullDate}" aria-label="Buat post ${fullDate}">+</button></div>${htmlEvents}</div>`;
            }

            /* Interaksi Notion-style dipasang setelah grid ter-render
             * (listener, bukan inline onclick dengan id di string):
             * - klik chip -> popup detail/edit; tombol × -> hapus.
             * - drag chip (desktop) -> drop di sel tanggal lain.
             * - klik area kosong sel / tombol + -> composer tanggal itu.
             * Di HP drag HTML5 tidak jalan: pindah tanggal lewat popup. */
            grid.querySelectorAll('.cal-event[data-content-id]').forEach(chip => {
                chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openCalPostModal(chip.dataset.contentId);
                });
                chip.addEventListener('dragstart', (e) => {
                    if (!e.dataTransfer) return;
                    e.dataTransfer.setData('text/plain', chip.dataset.contentId);
                    e.dataTransfer.effectAllowed = 'move';
                    chip.classList.add('cal-dragging');
                });
                chip.addEventListener('dragend', () => {
                    chip.classList.remove('cal-dragging');
                    grid.querySelectorAll('.cal-drop-target').forEach(el => el.classList.remove('cal-drop-target'));
                });
            });
            grid.querySelectorAll('[data-cal-delete]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (typeof deletePostById === 'function') deletePostById(btn.dataset.calDelete);
                });
            });
            grid.querySelectorAll('.cal-cell[data-date]').forEach(cell => {
                cell.addEventListener('click', (e) => {
                    if (e.target.closest('.cal-event')) return;
                    openCalNewPostForDate(cell.dataset.date);
                });
                cell.addEventListener('dragover', (e) => {
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
                    cell.classList.add('cal-drop-target');
                });
                cell.addEventListener('dragleave', () => cell.classList.remove('cal-drop-target'));
                cell.addEventListener('drop', (e) => {
                    e.preventDefault();
                    cell.classList.remove('cal-drop-target');
                    const id = e.dataTransfer ? e.dataTransfer.getData('text/plain') : '';
                    if (id) calMovePostToDate(id, cell.dataset.date);
                });
            });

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
