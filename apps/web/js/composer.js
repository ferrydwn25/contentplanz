// ContentPlan — js/composer.js
// Dipecah dari public/index.html baris 1333-1533, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
        function renderComposerQueue() {
            const container = document.getElementById('composer-queue-list');
            if (!container) return;
            /* Grup A: antrean memakai post ternormalisasi (core.js) — status
             * tampil = status Sheet yang sebenarnya (sebelumnya status
             * tidak ditampilkan sama sekali di antrean), tanggal tampil =
             * scheduled_date Sheet yang sebenarnya, dan post tanpa tanggal
             * tampil sebagai 'Belum dijadwalkan' (sebelumnya tampil
             * harfiah 'undefined'). Post contoh diberi badge 'Contoh'. */
            const list = getNormalizedContents().filter(c => c.content_status !== 'Published').map(c => {
                /* Needs Approval (2 Jan 2027): core.js normalizePost belum
                 * mengenal status ini (di luar daftar file tugas ini) dan
                 * memetakannya ke Draft; status mentah dari state.contents
                 * menang supaya badge antrean jujur. */
                const raw = (state.contents || []).find(x => String(x.content_id) === String(c.content_id));
                return raw && String(raw.content_status || '').trim() === 'Needs Approval'
                    ? Object.assign({}, c, { content_status: 'Needs Approval' }) : c;
            });
            container.innerHTML = list.length === 0 ? `<p class="text-xs text-gray-400 text-center py-6">Antrean kosong.</p>` : '';
            list.forEach(c => {
                container.innerHTML += `
                    <div class="p-3 rounded-xl border border-gray-100 hover:border-blue-400 bg-gray-50 flex items-start justify-between gap-2 group">
                        <div onclick="editPostInComposer('${c.content_id}')" class="flex-1 min-w-0 cursor-pointer">
                            <div class="flex justify-between text-[10px] font-bold text-gray-400 mb-1"><span>${esc(c.platform)}${isSampleContent(c) ? ' <span class="bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full">Contoh</span>' : ''}</span><span>${esc(c.scheduleLabel)}</span></div>
                            <p class="text-xs font-bold text-gray-900 line-clamp-2">${esc(c.content_title)}</p>
                            <div class="flex gap-1 mt-1.5"><span class="text-[9px] font-bold ${c.content_status === 'Ready' ? 'bg-green-100 text-green-700' : c.content_status === 'Needs Approval' ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'} px-1.5 py-0.5 rounded-full">${esc(c.content_status)}</span>${c.isExample ? '<span class="text-[9px] font-bold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full">Contoh</span>' : ''}</div>
                        </div>
                        <button type="button" onclick="deletePostById('${c.content_id}')" class="text-gray-400 hover:text-red-600 p-1 cursor-pointer" title="Hapus post"><i class="ph ph-trash text-sm"></i></button>
                    </div>
                `;
            });
        }

        /* Grup D (29 Nov 2026) — Bug 7/8: deteksi post contoh + metrik pratinjau asli.
         * Post contoh dikenali dari judul "Konten contoh ..." atau deskripsi
         * "Data contoh dari setup awal ..." (kolom content_description di Sheets).
         * Fungsi isSampleContent yang sama (definisi identik) juga ada di feeds.js
         * supaya tiap file tetap benar bila dimuat sendiri. */
        function isSampleContent(c) {
            if (!c) return false;
            const title = String(c.content_title || c.title || '');
            const desc = String(c.content_description || c.description || '');
            return title.indexOf('Konten contoh') === 0 || desc.indexOf('Data contoh dari setup awal') !== -1;
        }

        /* Metrik pratinjau ASLI untuk post yang sedang diedit: likes/komentar
         * dari CONTENT_METRICS (Sheet), dicocokkan lewat content_id — pola yang
         * sama dipakai analytics.js (anPlatformTopRows). Post baru / tanpa baris
         * metrik -> null: rail menampilkan 0 + label "Contoh", dan TIDAK PERNAH
         * angka hardcode. */
        function previewRealMetrics() {
            const idEl = document.getElementById('comp-id');
            const id = idEl ? idEl.value : '';
            if (!id) return null;
            const row = (state.contentMetrics || []).find(m => String(m.content_id || '') === String(id));
            if (!row) return null;
            const likes = Number(row.likes);
            const comments = Number(row.comments);
            if (!Number.isFinite(likes) && !Number.isFinite(comments)) return null;
            return { likes: Number.isFinite(likes) ? likes : 0, comments: Number.isFinite(comments) ? comments : 0 };
        }

        /* Thumbnail pratinjau gagal dimuat (mis. URL CDN bertanda tangan sudah
         * kedaluwarsa): sembunyikan <img>, tampilkan placeholder + pesan yang
         * menjelaskan penyebabnya. Dipanggil dari onerror #prev-bg-img di index.html. */
        function prevThumbFailed(img) {
            img.classList.add('hidden');
            const emptyEl = document.getElementById('prev-empty-media');
            if (emptyEl) emptyEl.classList.remove('hidden');
            const txt = document.getElementById('prev-empty-media-text');
            if (txt) txt.innerText = 'Thumbnail tidak dapat dimuat — URL gambar mungkin sudah kedaluwarsa. Unggah ulang gambarnya dari Perpustakaan Aset.';
        }

        function openNewComposerPost() {
            document.getElementById('comp-mode-title').innerText = "Buat post";
            document.getElementById('comp-id').value = "";
            document.getElementById('btn-comp-delete').classList.add('hidden');
            document.getElementById('comp-title').value = "";
            document.getElementById('comp-caption').value = "";
            document.getElementById('comp-thumb-url').value = "";
            /* Fondasi auto-publish YouTube (4 Des 2026): reset picker video +
             * metadata YouTube ke default aman (tanpa video, Private). */
            setComposerVideo("");
            document.getElementById('comp-youtube-privacy').value = "private";
            document.getElementById('comp-made-for-kids').checked = false;
            /* Multi-channel YouTube (8 Des 2026): post baru selalu
             * mulai dari channel pertama — reset pilihan supaya tidak
             * mewarisi channel postingan sebelumnya. */
            const ytSelNew = document.getElementById('comp-youtube-conn');
            if (ytSelNew) ytSelNew.value = "";
            /* Panel TikTok: post baru = privasi kosong, interaksi
             * tidak tercentang, commercial OFF; creator_info
             * diambil ulang saat panel dirender. */
            resetTikTokOptions(null);
            if (typeof resetBacksoundPanel === 'function') resetBacksoundPanel();
            document.getElementById('comp-status').value = "Ready";
            document.getElementById('comp-date').value = localDateStr(new Date());
            document.getElementById('comp-time').value = "19:00";
            if (state.activeBrand !== 'ALL') document.getElementById('comp-brand').value = state.activeBrand;
            updateLivePreview();
            navigate('composer');
        }

        function openComposerForSlot(dateStr, timeStr, slotId) {
            openNewComposerPost();
            document.getElementById('comp-date').value = dateStr;
            document.getElementById('comp-time').value = cleanTimeStr(timeStr, "19:00");
            /* Brand diambil dari state lewat slot_id — nama brand tidak
             * disisipkan ke string onclick (bisa mengandung '). */
            const slot = state.slots.find(s => s.slot_id === slotId);
            if (slot && slot.brand_name) document.getElementById('comp-brand').value = slot.brand_name;
            updateLivePreview();
        }

        function editPostInComposer(contentId) {
            const c = state.contents.find(x => x.content_id === contentId);
            if (!c) return;
            document.getElementById('comp-mode-title').innerText = "Edit post";
            document.getElementById('comp-id').value = c.content_id;
            document.getElementById('btn-comp-delete').classList.remove('hidden');
            if (c.brand_name) document.getElementById('comp-brand').value = c.brand_name;
            document.getElementById('comp-platform').value = c.platform || "YouTube";
            document.getElementById('comp-pillar').value = c.content_pillar || "Edukasi";
            /* Grup A: status form = status Sheet yang sebenarnya (normalisasi
             * core.js; kosong -> 'Draft'). Sebelumnya fallback 'Ready'
             * membuat post Draft/Idea tampak Ready begitu dibuka di form. */
            document.getElementById('comp-status').value =
                String(c.content_status || '').trim() === 'Needs Approval'
                    ? 'Needs Approval' : normalizePost(c).content_status;
            document.getElementById('comp-title').value = c.content_title || "";
            document.getElementById('comp-caption').value = c.caption || "";
            document.getElementById('comp-thumb-url').value = c.thumbnail_url || "";
            /* Fondasi auto-publish YouTube: video_url / youtube_privacy /
             * made_for_kids dibaca dari baris post bila ada (kolom GAS
             * belum ada — sampai GAS di-deploy, nilainya default). */
            setComposerVideo(c.video_url || "");
            document.getElementById('comp-youtube-privacy').value = c.youtube_privacy || "private";
            document.getElementById('comp-made-for-kids').checked = isTruthyDb(c.made_for_kids);
            /* Multi-channel YouTube (8 Des 2026): pulihkan pilihan
             * channel tersimpan. Refresh dulu supaya opsi sudah ada,
             * lalu set nilainya (updateLivePreview di bawah akan
             * mempertahankannya; bila koneksinya sudah tidak ada,
             * opsi "koneksi tidak ditemukan" yang tampil). */
            refreshComposerYouTubeChannelPicker();
            const ytSel = document.getElementById('comp-youtube-conn');
            if (ytSel && c.youtube_conn_id) ytSel.value = c.youtube_conn_id;
            /* Panel TikTok: pulihkan pilihan tersimpan (baris lama
             * tanpa tiktok_options = panel kosong wajib pilih),
             * creator_info tetap diambil segar untuk brand/akun ini. */
            resetTikTokOptions(c.tiktok_options);
            if (typeof resetBacksoundPanel === 'function') resetBacksoundPanel();
            tiktokRestoring = true;
            /* Grup A: tanggal/jam form = nilai Sheet yang sebenarnya. Post
             * tanpa tanggal -> form tanggal kosong (sebelumnya terisi
             * harfiah 'undefined'); tanpa jam -> jam kosong (sebelumnya
             * default 19:00 seolah sudah terjadwal jam itu). */
            const _nc = normalizePost(c);
            document.getElementById('comp-date').value = _nc.scheduled_date;
            document.getElementById('comp-time').value = _nc.scheduled_time;
            updateLivePreview();
            navigate('composer');
        }

        async function deletePostById(contentId) {
            if (!contentId) return;
            const target = state.contents.find(x => x.content_id === contentId);
            const label = target ? target.content_title : contentId;
            if (!await confirmDialog(`Hapus post "${label}"? Jadwal ini akan dihapus permanen dari Sheets.`)) return;
            const res = await apiPost('delete_post', { contentId });
            if (res.success) {
                showToast("Postingan berhasil dihapus!");
                if (document.getElementById('comp-id').value === contentId) openNewComposerPost();
                bootstrapApp();
            } else {
                showToast("Gagal menghapus post: " + (res.error || "Error"), true);
            }
        }

        function deleteCurrentComposerPost() {
            const id = document.getElementById('comp-id').value;
            if (id) deletePostById(id);
        }

        /* ============================================================
         * PANEL TIKTOK DIRECT POST — Content Sharing Guidelines
         * (30 Des 2026). Saat platform TikTok: creator_info diambil
         * segar tiap panel dirender (post baru/edit) dan tiap
         * brand/akun diganti; nickname kreator ditampilkan; privasi
         * dipilih manual dari privacy_level_options TANPA default;
         * Allow Comment/Duet/Stitch tidak tercentang default dan
         * greyed+disabled bila kreator menonaktifkannya; commercial
         * content disclosure OFF default, ON mewajibkan Your brand
         * dan/atau Branded content (label Promotional content /
         * Paid partnership), branded tidak boleh SELF_ONLY;
         * deklarasi Music Usage Confirmation (ditambah Branded
         * Content Policy bila branded) sebelum tombol publish.
         * Pilihan disimpan sebagai tiktok_options dan diteruskan
         * dispatcher apa adanya. Tanpa privasi terpilih atau
         * commercial ON tanpa pilihan, tombol simpan/publish mati.
         * ============================================================ */
        let tiktokCreatorInfo = null;
        let tiktokCreatorInfoKey = "";
        let tiktokCreatorError = "";
        let tiktokCreatorFetchSeq = 0;
        let tiktokRestoring = false;
        let tiktokPendingPrivacy = "";
        let tiktokPendingConnId = "";
        let composerVideoDurationSec = null;
        let composerVideoMeta = null; /* {width,height,size} file lokal terpilih, null bila tak diketahui */
        let composerActionInFlight = false;
        const TIKTOK_PRIVACY_LABELS = {
            PUBLIC_TO_EVERYONE: "Everyone (Semua orang)",
            MUTUAL_FOLLOW_FRIENDS: "Friends (Teman yang saling mengikuti)",
            FOLLOWER_OF_CREATOR: "Followers (Pengikut)",
            SELF_ONLY: "Only me (Hanya saya)"
        };

        function getComposerTikTokConns() {
            const brand = (document.getElementById('comp-brand') || {}).value || "";
            return (state.connections || []).filter(c =>
                String(c.platform || "").toLowerCase() === "tiktok" &&
                String(c.brand_name || "") === brand);
        }

        function selectedComposerTikTokConnId() {
            const sel = document.getElementById('comp-tiktok-conn');
            if (sel && sel.value) return sel.value;
            const conns = getComposerTikTokConns();
            return conns.length ? String(conns[0].conn_id || "") : "";
        }

        function parseTikTokOptions_(raw) {
            if (!raw) return null;
            if (typeof raw === 'string') {
                try { return JSON.parse(raw); } catch (e) { return null; }
            }
            return typeof raw === 'object' ? raw : null;
        }

        /* Reset panel ke keadaan guideline untuk post baru, atau
         * pulihkan pilihan tersimpan saat edit (pilihan manual user
         * sebelumnya, bukan default). Creator info selalu diambil
         * ulang saat panel dirender berikutnya. */
        function resetTikTokOptions(savedRaw) {
            const saved = parseTikTokOptions_(savedRaw);
            tiktokCreatorInfo = null;
            tiktokCreatorError = "";
            tiktokCreatorInfoKey = "";
            tiktokPendingPrivacy = saved ? String(saved.privacy_level || "") : "";
            tiktokPendingConnId = saved ? String(saved.conn_id || "") : "";
            composerVideoDurationSec = saved && Number(saved.video_duration_sec) > 0
                ? Number(saved.video_duration_sec) : null;
            const setChecked = (id, v) => {
                const el = document.getElementById(id);
                if (el) el.checked = !!v;
            };
            setChecked('comp-tiktok-allow-comment', saved && saved.allow_comment);
            setChecked('comp-tiktok-allow-duet', saved && saved.allow_duet);
            setChecked('comp-tiktok-allow-stitch', saved && saved.allow_stitch);
            setChecked('comp-tiktok-commercial', saved &&
                (saved.commercial_disclosure || saved.brand_organic || saved.brand_content));
            setChecked('comp-tiktok-brand-organic', saved && saved.brand_organic);
            setChecked('comp-tiktok-brand-content', saved && saved.brand_content);
            const privacySel = document.getElementById('comp-tiktok-privacy');
            if (privacySel) privacySel.value = "";
            onTikTokOptionsChange();
        }

        function resetTikTokInteractionChoices() {
            tiktokPendingPrivacy = "";
            ['comp-tiktok-allow-comment', 'comp-tiktok-allow-duet', 'comp-tiktok-allow-stitch']
                .forEach(id => {
                    const el = document.getElementById(id);
                    if (el) el.checked = false;
                });
            const privacySel = document.getElementById('comp-tiktok-privacy');
            if (privacySel) privacySel.value = "";
        }

        function refreshTikTokPanel() {
            const panel = document.getElementById('comp-tiktok-panel');
            if (!panel) return;
            const platform = (document.getElementById('comp-platform') || {}).value || "";
            if (platform !== 'TikTok') {
                panel.classList.add('hidden');
                onTikTokOptionsChange();
                return;
            }
            panel.classList.remove('hidden');
            const brand = (document.getElementById('comp-brand') || {}).value || "";
            /* Pemilih akun hanya bila brand punya >1 koneksi TikTok;
             * satu akun tetap ditampilkan nickname-nya dari
             * creator_info supaya tujuan postingan jelas. */
            const conns = getComposerTikTokConns();
            const connRow = document.getElementById('comp-tiktok-conn-row');
            const connSel = document.getElementById('comp-tiktok-conn');
            if (connSel) {
                const prev = tiktokPendingConnId || connSel.value || "";
                connSel.innerHTML = '';
                conns.forEach(c => {
                    const opt = document.createElement('option');
                    opt.value = c.conn_id || "";
                    opt.textContent = c.username || c.platform_user_id || "Akun TikTok";
                    connSel.appendChild(opt);
                });
                if (prev && Array.from(connSel.options).some(o => o.value === prev)) {
                    connSel.value = prev;
                }
                if (tiktokPendingConnId) tiktokPendingConnId = "";
            }
            if (connRow) connRow.classList.toggle('hidden', conns.length <= 1);
            const connId = selectedComposerTikTokConnId();
            const key = brand + '|' + connId;
            /* Bootstrap di tengah simpan/publish membangun ulang
             * dropdown brand (nilai sesaat kembali ke brand
             * pertama): itu bukan ganti brand oleh user, jadi
             * jangan reset pilihan / fetch kreator brand lain.
             * Setelah aksi selesai brand dipulihkan dan panel
             * disinkronkan lagi. */
            if (composerActionInFlight && tiktokCreatorInfoKey &&
                key !== tiktokCreatorInfoKey) {
                onTikTokOptionsChange();
                return;
            }
            if (key !== tiktokCreatorInfoKey) {
                /* Brand/akun berganti di tengah edit: privasi +
                 * interaksi wajib dipilih ulang untuk kreator baru.
                 * Saat memulihkan post tersimpan, pilihan lama
                 * dipertahankan dan diterapkan setelah fetch. */
                if (!tiktokRestoring && tiktokCreatorInfoKey) {
                    resetTikTokInteractionChoices();
                }
                tiktokRestoring = false;
                tiktokCreatorInfoKey = key;
                tiktokCreatorInfo = null;
                tiktokCreatorError = "";
                renderTikTokCreatorInfo();
                fetchTikTokCreatorInfo(brand, connId, key);
            }
            onTikTokOptionsChange();
        }

        async function fetchTikTokCreatorInfo(brand, connId, key) {
            const seq = ++tiktokCreatorFetchSeq;
            const res = await apiPost('tiktok_creator_info', {
                brand_name: brand,
                conn_id: connId
            });
            /* Respons basi (brand/akun sudah berganti) dibuang. */
            if (seq !== tiktokCreatorFetchSeq || key !== tiktokCreatorInfoKey) return;
            if (res && res.success) {
                tiktokCreatorInfo = res;
                tiktokCreatorError = "";
            } else {
                tiktokCreatorInfo = null;
                tiktokCreatorError = (res && res.error) || "Gagal mengambil info kreator TikTok.";
            }
            renderTikTokCreatorInfo();
            onTikTokOptionsChange();
            /* Nickname kreator ikut tampil di pratinjau HP. */
            const usernameEl = document.getElementById('prev-username');
            if (usernameEl && tiktokCreatorInfo && tiktokCreatorInfo.creator_nickname) {
                usernameEl.innerText = '@' + String(tiktokCreatorInfo.creator_nickname).replace(/\s+/g, '');
            }
        }

        function retryTikTokCreatorInfo() {
            tiktokRestoring = true;
            tiktokCreatorInfoKey = "";
            refreshTikTokPanel();
        }

        function onComposerTikTokAccountChange() {
            resetTikTokInteractionChoices();
            tiktokCreatorInfoKey = "";
            refreshTikTokPanel();
        }

        function renderTikTokCreatorInfo() {
            const creatorEl = document.getElementById('comp-tiktok-creator');
            const avatarEl = document.getElementById('comp-tiktok-avatar');
            const retryBtn = document.getElementById('btn-tiktok-creator-retry');
            const info = tiktokCreatorInfo;
            if (creatorEl) {
                if (tiktokCreatorError) {
                    creatorEl.innerText = tiktokCreatorError;
                } else if (!info) {
                    creatorEl.innerText = "Memuat info kreator TikTok...";
                } else {
                    const nickname = info.creator_nickname || info.creator_username || info.username || "Kreator TikTok";
                    creatorEl.innerText = "Posting sebagai " + nickname +
                        (info.creator_username ? " (@" + info.creator_username + ")" : "");
                    if (info.can_post === false) {
                        creatorEl.innerText += " — akun ini sedang tidak bisa membuat postingan baru, coba lagi nanti.";
                    }
                }
            }
            if (avatarEl) {
                if (info && info.creator_avatar_url) {
                    avatarEl.src = info.creator_avatar_url;
                    avatarEl.classList.remove('hidden');
                } else {
                    avatarEl.classList.add('hidden');
                    avatarEl.removeAttribute('src');
                }
            }
            if (retryBtn) retryBtn.classList.toggle('hidden', !tiktokCreatorError);
            /* Dropdown privasi persis privacy_level_options, tanpa
             * default: placeholder kosong sampai user memilih.
             * Pilihan tersimpan diterapkan hanya bila masih
             * ditawarkan kreator ini. */
            const privacySel = document.getElementById('comp-tiktok-privacy');
            if (privacySel) {
                const current = privacySel.value || tiktokPendingPrivacy || "";
                const options = info && Array.isArray(info.privacy_level_options)
                    ? info.privacy_level_options : [];
                privacySel.innerHTML = '<option value="">Pilih privasi...</option>';
                options.forEach(level => {
                    const opt = document.createElement('option');
                    opt.value = level;
                    opt.textContent = TIKTOK_PRIVACY_LABELS[level] || level;
                    privacySel.appendChild(opt);
                });
                privacySel.value = options.includes(current) ? current : "";
                const hint = document.getElementById('comp-tiktok-privacy-hint');
                if (hint) {
                    hint.innerText = current && !options.includes(current) && info
                        ? "Privasi tersimpan (" + current + ") tidak lagi tersedia untuk kreator ini — pilih ulang."
                        : "Pilih sendiri — tidak ada privasi default.";
                }
                if (info) tiktokPendingPrivacy = "";
            }
            /* Interaksi yang dimatikan kreator: greyed + disabled. */
            [['comment', 'comp-tiktok-allow-comment'],
             ['duet', 'comp-tiktok-allow-duet'],
             ['stitch', 'comp-tiktok-allow-stitch']].forEach(([name, id]) => {
                const box = document.getElementById(id);
                const label = document.getElementById(id + '-label');
                const disabled = !!(info && info[name + '_disabled']);
                if (box) {
                    box.disabled = disabled;
                    if (disabled) box.checked = false;
                }
                if (label) {
                    label.classList.toggle('opacity-40', disabled);
                    label.classList.toggle('cursor-not-allowed', disabled);
                    label.classList.toggle('cursor-pointer', !disabled);
                }
            });
            const maxEl = document.getElementById('comp-tiktok-max-duration');
            if (maxEl) {
                if (info && info.max_video_post_duration_sec) {
                    maxEl.innerText = "Durasi video maksimum untuk kreator ini: " +
                        info.max_video_post_duration_sec + " detik.";
                    maxEl.classList.remove('hidden');
                } else {
                    maxEl.classList.add('hidden');
                }
            }
        }

        function validateTikTokComposer() {
            const platform = (document.getElementById('comp-platform') || {}).value || "";
            if (platform !== 'TikTok') return null;
            if (tiktokCreatorError) return tiktokCreatorError;
            if (!tiktokCreatorInfo) return "Memuat info kreator TikTok...";
            if (tiktokCreatorInfo.can_post === false) {
                return "Kreator TikTok ini sedang tidak bisa membuat postingan baru saat ini. Coba lagi nanti.";
            }
            const privacy = (document.getElementById('comp-tiktok-privacy') || {}).value || "";
            if (!privacy) return "Pilih privasi TikTok dulu (tidak ada default) sebelum menyimpan/menerbitkan.";
            const options = tiktokCreatorInfo.privacy_level_options || [];
            if (options.length && !options.includes(privacy)) {
                return "Privasi terpilih tidak tersedia untuk kreator ini — pilih ulang.";
            }
            const commercial = document.getElementById('comp-tiktok-commercial');
            const organic = document.getElementById('comp-tiktok-brand-organic');
            const branded = document.getElementById('comp-tiktok-brand-content');
            if (commercial && commercial.checked &&
                !(organic && organic.checked) && !(branded && branded.checked)) {
                return "You need to indicate if your content promotes yourself, a third party, or both.";
            }
            if (branded && branded.checked && privacy === 'SELF_ONLY') {
                return "Branded content visibility cannot be set to private.";
            }
            const maxDuration = Number(tiktokCreatorInfo.max_video_post_duration_sec);
            if (maxDuration && composerVideoDurationSec &&
                composerVideoDurationSec > maxDuration) {
                return "Durasi video " + Math.round(composerVideoDurationSec) +
                    " detik melebihi batas maksimum kreator ini (" + maxDuration + " detik).";
            }
            return null;
        }

        function collectTikTokOptions() {
            const checked = id => {
                const el = document.getElementById(id);
                return !!(el && el.checked && !el.disabled);
            };
            const commercial = checked('comp-tiktok-commercial');
            const options = {
                privacy_level: (document.getElementById('comp-tiktok-privacy') || {}).value || "",
                allow_comment: checked('comp-tiktok-allow-comment'),
                allow_duet: checked('comp-tiktok-allow-duet'),
                allow_stitch: checked('comp-tiktok-allow-stitch'),
                commercial_disclosure: commercial,
                brand_organic: commercial && checked('comp-tiktok-brand-organic'),
                brand_content: commercial && checked('comp-tiktok-brand-content')
            };
            const connId = selectedComposerTikTokConnId();
            if (connId) options.conn_id = connId;
            if (composerVideoDurationSec) {
                options.video_duration_sec = Math.round(composerVideoDurationSec);
            }
            return options;
        }

        /* Satu pintu pembaruan panel: sub-opsi commercial, prompt
         * label, larangan branded-private dua arah, deklarasi,
         * dan mati/hidup tombol simpan + publish. */
        function onTikTokOptionsChange() {
            const panel = document.getElementById('comp-tiktok-panel');
            if (!panel) return;
            const commercial = document.getElementById('comp-tiktok-commercial');
            const organic = document.getElementById('comp-tiktok-brand-organic');
            const branded = document.getElementById('comp-tiktok-brand-content');
            const privacySel = document.getElementById('comp-tiktok-privacy');
            const commercialOn = !!(commercial && commercial.checked);
            const optionsBox = document.getElementById('comp-tiktok-commercial-options');
            if (optionsBox) optionsBox.classList.toggle('hidden', !commercialOn);
            const brandedChecked = commercialOn && !!(branded && branded.checked);
            const organicChecked = commercialOn && !!(organic && organic.checked);
            const privateHint = document.getElementById('comp-tiktok-branded-private-hint');
            /* Branded dipilih saat privasi Only me: privasi
             * dikosongkan (user memilih ulang publik/teman) +
             * pesan; opsi Only me lalu didisable selama branded
             * tercentang. Sebaliknya privasi Only me mendisable
             * checkbox Branded content. */
            if (brandedChecked && privacySel && privacySel.value === 'SELF_ONLY') {
                privacySel.value = "";
                if (privateHint) privateHint.classList.remove('hidden');
            } else if (privateHint) {
                privateHint.classList.toggle('hidden',
                    !(privacySel && privacySel.value === 'SELF_ONLY'));
            }
            if (privacySel) {
                Array.from(privacySel.options).forEach(opt => {
                    if (opt.value === 'SELF_ONLY') {
                        opt.disabled = brandedChecked;
                        opt.title = brandedChecked
                            ? "Branded content visibility cannot be set to private." : "";
                    }
                });
            }
            if (branded) {
                const onlyMe = !!(privacySel && privacySel.value === 'SELF_ONLY');
                branded.disabled = onlyMe && !branded.checked;
                const brandedLabel = document.getElementById('comp-tiktok-brand-content-label');
                if (brandedLabel) {
                    brandedLabel.classList.toggle('opacity-40', branded.disabled);
                    brandedLabel.classList.toggle('cursor-not-allowed', branded.disabled);
                    brandedLabel.classList.toggle('cursor-pointer', !branded.disabled);
                }
            }
            const commercialHint = document.getElementById('comp-tiktok-commercial-hint');
            if (commercialHint) {
                commercialHint.classList.toggle('hidden',
                    !(commercialOn && !organicChecked && !brandedChecked));
            }
            const labelPrompt = document.getElementById('comp-tiktok-label-prompt');
            if (labelPrompt) {
                if (brandedChecked) {
                    labelPrompt.innerText = "Your photo/video will be labeled as 'Paid partnership'";
                    labelPrompt.classList.remove('hidden');
                } else if (organicChecked) {
                    labelPrompt.innerText = "Your photo/video will be labeled as 'Promotional content'";
                    labelPrompt.classList.remove('hidden');
                } else {
                    labelPrompt.classList.add('hidden');
                }
            }
            const declaration = document.getElementById('comp-tiktok-declaration');
            if (declaration) {
                const music = '<a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noopener" class="font-bold text-blue-600 hover:underline">Music Usage Confirmation</a>';
                declaration.innerHTML = brandedChecked
                    ? "By posting, you agree to TikTok's " +
                      '<a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noopener" class="font-bold text-blue-600 hover:underline">Branded Content Policy</a>' +
                      " and " + music + "."
                    : "By posting, you agree to TikTok's " + music + ".";
            }
            const error = validateTikTokComposer();
            const validationHint = document.getElementById('comp-tiktok-validation-hint');
            if (validationHint) {
                validationHint.innerText = error || "";
                validationHint.classList.toggle('hidden', !error);
            }
            ['btn-save-manual', 'btn-save-queue', 'btn-publish-now'].forEach(id => {
                const btn = document.getElementById(id);
                if (btn) btn.disabled = composerActionInFlight || !!error;
            });
        }

        /* Durasi file lokal yang dipilih (untuk cek
         * max_video_post_duration_sec); gagal baca = tidak
         * diketahui, bukan ditebak. */
        function probeComposerVideoDuration(file) {
            return new Promise(resolve => {
                if (!file || !String(file.type || '').startsWith('video/')) {
                    resolve(null);
                    return;
                }
                const url = URL.createObjectURL(file);
                const video = document.createElement('video');
                const done = value => {
                    URL.revokeObjectURL(url);
                    resolve(value);
                };
                const timer = setTimeout(() => done(null), 3000);
                video.preload = 'metadata';
                video.onloadedmetadata = () => {
                    clearTimeout(timer);
                    composerVideoMeta = { width: video.videoWidth || null, height: video.videoHeight || null, size: file.size || null };
                    done(Number.isFinite(video.duration) && video.duration > 0
                        ? video.duration : null);
                };
                video.onerror = () => { clearTimeout(timer); done(null); };
                video.src = url;
            });
        }

        function updateLivePreview() {
            renderComposerChecks();
            renderComposerBrandKit();
            renderCaptionTemplates();
            /* Multi-channel YouTube (8 Des 2026): segarkan dropdown
             * channel setiap kali pratinjau diperbarui (brand/platform
             * bisa berubah) — pilihan yang sudah ada dipertahankan. */
            refreshComposerYouTubeChannelPicker();
            /* Panel TikTok mengikuti brand/platform; fetch
             * creator_info hanya saat brand/akun berubah atau
             * panel dirender ulang (post baru/edit), bukan tiap
             * ketikan caption. */
            refreshTikTokPanel();
            const brand = document.getElementById('comp-brand').value || "Brand";
            const platform = document.getElementById('comp-platform').value || "YouTube";
            const title = document.getElementById('comp-title').value || "Judul / Hook konten...";
            const caption = document.getElementById('comp-caption').value || "Caption postingan...";
            const imgUrl = document.getElementById('comp-thumb-url').value.trim();
            let username = "@" + brand.replace(/\s+/g, '');
            if (platform === 'TikTok' && tiktokCreatorInfo && tiktokCreatorInfo.creator_nickname) {
                username = "@" + String(tiktokCreatorInfo.creator_nickname).replace(/\s+/g, '');
            }
            const initial = brand.charAt(0).toUpperCase();
            /* Bug 7: angka rail pratinjau = metrik ASLI post ini (bila ada di
             * CONTENT_METRICS), kalau tidak ada -> 0 + label "Contoh". Angka
             * hardcode "12K / 342" dihapus — jangan pernah tampilkan angka
             * contoh seolah-olah metrik asli. */
            const realMetrics = previewRealMetrics();
            const railLikes = realMetrics ? realMetrics.likes.toLocaleString('id-ID') : '0';
            const railComments = realMetrics ? realMetrics.comments.toLocaleString('id-ID') : '0';
            const railSampleTag = realMetrics ? '' : '<div><span class="text-[9px] font-bold bg-white/25 backdrop-blur-sm px-1.5 py-0.5 rounded-full">Contoh</span></div>';

            const phone = document.getElementById('prev-phone');
            const videoEl = document.getElementById('prev-video');
            const threadsEl = document.getElementById('prev-threads');

            if (platform === 'Threads') {
                /* Threads = timeline teks dulu, bukan video fullscreen:
                 * latar putih, avatar + username + waktu, judul + caption
                 * sebagai isi post; media hanya lampiran kecil bila ada.
                 * Mengikuti chrome Threads di feeds.js (phone sim). */
                if (phone) phone.classList.add('prev-threads-mode');
                if (videoEl) videoEl.classList.add('hidden');
                if (threadsEl) { threadsEl.classList.remove('hidden'); threadsEl.classList.add('flex'); }
                document.getElementById('prev-th-avatar').innerText = initial;
                document.getElementById('prev-th-username').innerText = username;
                document.getElementById('prev-th-time').innerText = document.getElementById('comp-date').value || 'Sekarang';
                document.getElementById('prev-th-title').innerText = title;
                document.getElementById('prev-th-caption').innerText = caption;
                const thImg = document.getElementById('prev-th-img');
                if (imgUrl) { thImg.src = imgUrl; thImg.classList.remove('hidden'); }
                else { thImg.classList.add('hidden'); thImg.removeAttribute('src'); }
                return;
            }

            /* TikTok / YouTube Shorts / Instagram Reels: video fullscreen.
             * Ketiganya dibedakan: TikTok = tab "Mengikuti | Untuk Anda" +
             * rail ♥/💬/Bagikan; YouTube Shorts = badge merah "▶ Shorts" +
             * rail 👍/👎/💬/Bagikan + tombol Subscribe; Instagram Reels =
             * badge gradien + rail ♥/💬/Kirim + bottom nav Reels. */
            if (phone) phone.classList.remove('prev-threads-mode');
            if (threadsEl) { threadsEl.classList.add('hidden'); threadsEl.classList.remove('flex'); }
            if (videoEl) videoEl.classList.remove('hidden');

            const badge = document.getElementById('prev-platform-badge');
            const tabs = document.getElementById('prev-tiktok-tabs');
            const subscribe = document.getElementById('prev-subscribe');
            const reelsNav = document.getElementById('prev-reels-nav');
            const rail = document.getElementById('prev-rail');
            const badgeBase = 'px-2.5 py-1 rounded-full';
            if (platform === 'TikTok') {
                badge.innerText = 'TikTok';
                badge.className = badgeBase + ' bg-black/60 backdrop-blur-md';
                tabs.classList.remove('hidden');
                subscribe.classList.add('hidden');
                reelsNav.classList.add('hidden'); reelsNav.classList.remove('flex');
                rail.innerHTML = `<div><i class="ph-fill ph-heart text-2xl"></i><span class="text-[10px] block">${railLikes}</span></div><div><i class="ph-fill ph-chat-circle-dots text-2xl"></i><span class="text-[10px] block">${railComments}</span></div><div><i class="ph-fill ph-share-fat text-2xl"></i><span class="text-[10px] block">Bagikan</span></div>` + railSampleTag;
            } else if (platform === 'Instagram') {
                badge.innerText = 'Instagram Reels';
                badge.className = badgeBase + ' bg-gradient-to-r from-purple-600 via-pink-500 to-orange-400';
                tabs.classList.add('hidden');
                subscribe.classList.add('hidden');
                reelsNav.classList.remove('hidden'); reelsNav.classList.add('flex');
                document.getElementById('prev-reels-avatar').innerText = initial;
                rail.innerHTML = `<div><i class="ph-fill ph-heart text-2xl"></i><span class="text-[10px] block">${railLikes}</span></div><div><i class="ph-fill ph-chat-circle-dots text-2xl"></i><span class="text-[10px] block">${railComments}</span></div><div><i class="ph-fill ph-paper-plane-tilt text-2xl"></i><span class="text-[10px] block">Kirim</span></div>` + railSampleTag;
            } else { /* YouTube (default) */
                badge.innerText = '▶ Shorts';
                badge.className = badgeBase + ' bg-red-600';
                tabs.classList.add('hidden');
                subscribe.classList.remove('hidden');
                reelsNav.classList.add('hidden'); reelsNav.classList.remove('flex');
                rail.innerHTML = `<div><i class="ph-fill ph-thumbs-up text-2xl"></i><span class="text-[10px] block">${railLikes}</span></div><div><i class="ph-fill ph-thumbs-down text-2xl"></i><span class="text-[10px] block">Tidak suka</span></div><div><i class="ph-fill ph-chat-circle-dots text-2xl"></i><span class="text-[10px] block">${railComments}</span></div><div><i class="ph-fill ph-share-fat text-2xl"></i><span class="text-[10px] block">Bagikan</span></div>` + railSampleTag;
            }

            /* Post contoh yang sedang diedit: tandai di badge platform pratinjau. */
            const editingId = (document.getElementById('comp-id') || {}).value || '';
            const editingPost = editingId ? state.contents.find(x => String(x.content_id) === String(editingId)) : null;
            if (editingPost && isSampleContent(editingPost) && badge) badge.innerText = badge.innerText + ' \u2022 Contoh';

            document.getElementById('prev-avatar').innerText = initial;
            document.getElementById('prev-username').innerText = username;
            document.getElementById('prev-title').innerText = title;
            document.getElementById('prev-caption').innerText = caption;

            const imgEl = document.getElementById('prev-bg-img');
            const emptyEl = document.getElementById('prev-empty-media');
            if (imgUrl) {
                imgEl.src = imgUrl;
                imgEl.classList.remove('hidden');
                emptyEl.classList.add('hidden');
                const emptyTxt = document.getElementById('prev-empty-media-text');
                if (emptyTxt) emptyTxt.innerText = 'Tambah foto atau pilih dari Perpustakaan Aset';
            } else {
                imgEl.classList.add('hidden');
                emptyEl.classList.remove('hidden');
            }
        }

        async function runComposerAI() {
            const prompt = document.getElementById('comp-ai-prompt').value.trim();
            if (!prompt) return showToast("Ceritain dulu ide post yang kamu mau!", true);
            const btn = document.getElementById('btn-comp-ai');
            btn.innerText = "Meracik...";
            btn.disabled = true;
            const res = await apiPost('ai_caption', {
                prompt,
                brandName: document.getElementById('comp-brand').value,
                platform: document.getElementById('comp-platform').value
            });
            btn.innerText = "Buat";
            btn.disabled = false;
            if (res.success) {
                document.getElementById('comp-title').value = res.title;
                document.getElementById('comp-caption').value = res.caption;
                updateLivePreview();
                showToast("Draft hook & caption diracik dari Brand DNA!");
            } else {
                showToast("Gagal generate: " + res.error, true);
            }
        }

        async function submitComposerPost(autoQueue) {
            const payload = {
                content_id: document.getElementById('comp-id').value,
                brand_name: document.getElementById('comp-brand').value,
                platform: document.getElementById('comp-platform').value,
                content_pillar: document.getElementById('comp-pillar').value,
                content_status: document.getElementById('comp-status').value,
                content_title: document.getElementById('comp-title').value.trim(),
                caption: document.getElementById('comp-caption').value,
                thumbnail_url: document.getElementById('comp-thumb-url').value,
                /* Fondasi auto-publish YouTube: video_url = URL tampilan
                 * Drive (https://drive.google.com/file/d/<id>/view) dari
                 * picker video di bawah; dispatcher nanti mengekstrak
                 * <id> dari URL ini. youtube_privacy default private
                 * (aman untuk uji pertama). GAS save_composer_post saat
                 * ini belum menyimpan kolom ini — perlu aksi GAS. */
                video_url: selectedComposerVideoUrl(),
                youtube_privacy: document.getElementById('comp-youtube-privacy').value || "private",
                made_for_kids: document.getElementById('comp-made-for-kids').checked,
                scheduled_date: document.getElementById('comp-date').value,
                /* Selalu HH:MM dua digit (CHECK di database + jalur publish). */
                scheduled_time: cleanTimeStr(document.getElementById('comp-time').value, ''),
                /* Pilihan panel TikTok (null untuk platform lain
                 * supaya opsi lama tidak nempel setelah ganti
                 * platform). */
                tiktok_options: document.getElementById('comp-platform').value === 'TikTok'
                    ? collectTikTokOptions() : null
            };
            /* Multi-channel YouTube (8 Des 2026): kirim conn_id channel
             * yang dipilih HANYA bila dropdown tampil (brand >1 channel).
             * Brand 1 channel: field tidak dikirim, perilaku lama. */
            const ytConnId = selectedComposerYouTubeConnId();
            if (ytConnId) payload.youtube_conn_id = ytConnId;
            if (!payload.brand_name) return showToast("Pilih atau buat brand dulu!", true);
            if (!payload.content_title) return showToast("Judul / Hook tidak boleh kosong!", true);
            /* Guideline: TikTok tanpa privasi manual / commercial
             * ON tanpa pilihan tidak bisa disimpan (tombol juga
             * sudah didisable panel; ini pagar kedua). */
            const tiktokError = validateTikTokComposer();
            if (tiktokError) return showToast(tiktokError, true);
            /* Validasi teknis: hard-limit platform memblokir simpan
             * Ready (Draft/Needs Approval tetap boleh disimpan). */
            if (payload.content_status === 'Ready') {
                const hard = composerValidationChecks().filter(x => x.level === 'error');
                if (hard.length) return showToast('Belum bisa Ready: ' + hard[0].label + ' Perbaiki, atau simpan sebagai Draft.', true);
            }
            composerActionInFlight = true;

            const btn = document.getElementById(autoQueue ? 'btn-save-queue' : 'btn-save-manual');
            const origText = btn.innerHTML;
            btn.innerText = "Menyimpan...";
            btn.disabled = true;

            /* (8 Des 2026) Jangan biarkan Terbitkan Sekarang ditekan
             * sebelum simpan + sinkronisasi selesai — comp-id baru
             * terisi setelah itu, dan klik yang terlalu cepat itulah
             * yang ditolak ("Simpan postingan dulu") pada tes 8 Des
             * 01:12 WIB. */
            const publishBtn = document.getElementById('btn-publish-now');
            if (publishBtn) publishBtn.disabled = true;

            const res = await apiPost('save_composer_post', { payload, autoQueue });
            btn.innerHTML = origText;
            btn.disabled = false;

            if (res.success) {
                /* Isi comp-id secepatnya dari respons GAS supaya tombol
                 * publish bisa dipakai begitu simpan selesai. */
                const quickId = (res.data && res.data.content_id) || res.content_id || payload.content_id || "";
                if (quickId) document.getElementById('comp-id').value = quickId;
                if (autoQueue) {
                    if (res.autoQueued) {
                        showToast(`Dijadwalkan ke slot berikutnya: ${res.scheduled_date} jam ${res.scheduled_time}`);
                    } else {
                        /* API belum mengantrekan otomatis: post tersimpan
                         * di jadwal form, bukan slot berikutnya. Pakai
                         * jadwal FORM (bukan field respons yang mungkin
                         * tidak ada) supaya toast tidak pernah menampilkan
                         * "undefined jam undefined". */
                        showToast(`Tersimpan di jadwal form — auto-queue belum aktif. Jadwal: ${payload.scheduled_date} jam ${payload.scheduled_time}`, true);
                    }
                } else {
                    showToast(`Tersimpan! Jadwal: ${res.scheduled_date || payload.scheduled_date} jam ${res.scheduled_time || payload.scheduled_time}`);
                }
                await bootstrapApp();
                /* (8 Des 2026) Terbitkan Sekarang: JANGAN reset form +
                 * pindah ke kalender setelah simpan — tombol publish butuh
                 * comp-id postingan yang baru disimpan, dan reset itulah
                 * yang membuat klik pertama gagal ("Simpan postingan
                 * dulu"). Pulihkan comp-id dari respons GAS
                 * (data.content_id) atau dari data lokal yang baru
                 * disinkronkan, lalu biarkan composer tetap menampilkan
                 * postingan tersimpan itu (brand dikembalikan ke brand
                 * yang disimpan karena bootstrapApp membangun ulang
                 * dropdown brand). Bila comp-id tidak ketemu, pakai
                 * perilaku lama (reset + kalender). */
                const savedBrand = payload.brand_name;
                let savedId = (res.data && res.data.content_id) || res.content_id || payload.content_id || "";
                if (!savedId) {
                    const found = getNormalizedContents().find(c =>
                        String(c.brand_name || "") === savedBrand &&
                        String(c.content_title || "").trim() === (payload.content_title || "") &&
                        String(c.scheduled_date || "") === (payload.scheduled_date || ""));
                    if (found) savedId = String(found.content_id || "");
                }
                if (savedId) {
                    document.getElementById('comp-id').value = savedId;
                    document.getElementById('comp-brand').value = savedBrand;
                } else {
                    openNewComposerPost();
                    navigate('calendar');
                }
                composerActionInFlight = false;
                if (publishBtn) publishBtn.disabled = false;
                refreshTikTokPanel();
            } else {
                composerActionInFlight = false;
                if (publishBtn) publishBtn.disabled = false;
                onTikTokOptionsChange();
                showToast("Gagal menyimpan: " + (res.error || "Error"), true);
            }
        }

        /* Terbitkan Sekarang (7 Des 2026) - tombol publish manual dari
         * dashboard: mengirim postingan tersimpan ke /api/publish tanpa
         * menunggu cron. Postingan HARUS sudah tersimpan dulu (comp-id
         * terisi) supaya hasilnya bisa ditandai di Sheet dan cron tidak
         * menerbitkan duplikat. Bila belum tersimpan, minta simpan dulu. */
        async function publishNowFromComposer() {
            const contentId = document.getElementById('comp-id').value;
            if (!contentId) return showToast("Simpan postingan dulu (Simpan Jadwal Ini), lalu tekan Terbitkan Sekarang.", true);
            const platform = document.getElementById('comp-platform').value;
            /* Needs Approval TIDAK pernah terbit dari composer: ubah
             * status ke Ready dulu setelah disetujui. Dispatcher cron
             * juga hanya mengambil Ready/Retry (publish.js). */
            const rawSaved = (state.contents || []).find(c => String(c.content_id) === String(contentId));
            if (document.getElementById('comp-status').value === 'Needs Approval' ||
                (rawSaved && String(rawSaved.content_status || '').trim() === 'Needs Approval')) {
                return showToast('Post ini masih Needs Approval - setujui dulu dengan mengubah status ke Ready, baru terbitkan.', true);
            }
            const hardPub = composerValidationChecks().filter(x => x.level === 'error');
            if (hardPub.length) return showToast('Belum bisa terbit: ' + hardPub[0].label, true);
            /* Idempotensi: kirim platform_post_id + publish_attempts yang
             * tersimpan supaya klik kedua tidak menerbitkan duplikat. */
            const savedPost = getNormalizedContents().find(c => String(c.content_id) === String(contentId)) || {};
            const payload = {
                content_id: contentId,
                platform_post_id: savedPost.platform_post_id || "",
                publish_attempts: savedPost.publish_attempts || 0,
                brand_name: document.getElementById('comp-brand').value,
                platform: platform,
                content_title: document.getElementById('comp-title').value.trim(),
                caption: document.getElementById('comp-caption').value,
                thumbnail_url: document.getElementById('comp-thumb-url').value,
                video_url: selectedComposerVideoUrl(),
                youtube_privacy: document.getElementById('comp-youtube-privacy').value || "private",
                made_for_kids: document.getElementById('comp-made-for-kids').checked
            };
            /* Multi-channel YouTube (8 Des 2026): teruskan pilihan
             * channel — dari dropdown bila tampil, kalau tidak dari
             * nilai tersimpan di postingan. */
            const ytConnId = selectedComposerYouTubeConnId() || String(savedPost.youtube_conn_id || "");
            if (ytConnId) payload.youtube_conn_id = ytConnId;
            if (!payload.brand_name) return showToast("Pilih atau buat brand dulu!", true);
            /* Upload langsung YouTube (9 Des 2026): postingan direct-path
             * (file lokal >100MB) tidak punya video_url — tolak hanya
             * bila TIDAK ADA video_url DAN TIDAK ADA direct file. */
            if (platform === "YouTube" && !payload.video_url && !composerHasDirectVideo()) return showToast("Pilih video dulu untuk YouTube!", true);
            if (platform === "Threads" && !payload.caption.trim()) return showToast("Caption tidak boleh kosong untuk Threads!", true);
            if (platform === "TikTok" && !payload.video_url) return showToast("Pilih video dulu untuk TikTok!", true);
            /* Panel TikTok: pilihan saat ini (privasi manual,
             * Allow, commercial) ikut diterbitkan; tanpa privasi /
             * commercial tanpa pilihan publish ditolak di sini juga,
             * bukan hanya tombol yang didisable. */
            if (platform === "TikTok") {
                const tiktokError = validateTikTokComposer();
                if (tiktokError) return showToast(tiktokError, true);
                payload.tiktok_options = collectTikTokOptions();
                if (payload.tiktok_options.conn_id) {
                    payload.conn_id = payload.tiktok_options.conn_id;
                }
            }
            if (platform === "Instagram" && !payload.thumbnail_url && !payload.video_url) return showToast("Pilih gambar atau video dulu untuk Instagram!", true);

            /* Backsound (2 Jan 2027): track terpilih + platform
             * YouTube -> campur backsound ke file video di browser
             * (js/backsound.js), lalu terbitkan file hasil mix lewat
             * jalur direct yang sama. Mix gagal = publish berhenti
             * dengan pesan jujur, TIDAK lanjut tanpa backsound. */
            if (platform === "YouTube" && typeof composerHasBacksound === 'function' && composerHasBacksound()) {
                const picked = selectedBacksound();
                const volumePct = backsoundVolumePct();
                const btnMix = document.getElementById('btn-publish-now');
                const origMixText = btnMix ? btnMix.innerHTML : "";
                composerActionInFlight = true;
                if (btnMix) { btnMix.innerText = "Mencampur backsound..."; btnMix.disabled = true; }
                try {
                    const videoFile = await fetchComposerVideoFileForMix(payload);
                    const trackBlob = await fetchBacksoundTrackBlob(picked);
                    const mixed = await mixBacksoundIntoVideo(videoFile, trackBlob, volumePct, (text) => {
                        setBacksoundStatus(text);
                        setDirectUploadProgress({ text, pct: 0, uploaded: 0, total: videoFile.size });
                    });
                    setComposerDirectVideo(mixed);
                    setBacksoundStatus(`Backsound "${picked.name}" tercampur ${volumePct}% — mengunggah ke YouTube...`);
                    if (btnMix) { btnMix.innerHTML = origMixText; btnMix.disabled = false; }
                    composerActionInFlight = false;
                    await publishDirectYouTubeFromComposer(payload);
                } catch (e) {
                    composerActionInFlight = false;
                    if (btnMix) { btnMix.innerHTML = origMixText; btnMix.disabled = false; }
                    setDirectUploadProgress(null);
                    setBacksoundStatus('');
                    showToast("Backsound gagal dicampur, video TIDAK diterbitkan: " + (e && e.message ? e.message : String(e)), true);
                }
                return;
            }

            /* Upload langsung YouTube (9 Des 2026): file lokal >100MB
             * diterbitkan lewat sesi resumable langsung ke YouTube
             * (bukan /api/publish — file tidak boleh lewat Vercel).
             * Perilaku lama (video Drive / <=100MB) tidak berubah. */
            if (platform === "YouTube" && composerHasDirectVideo()) {
                await publishDirectYouTubeFromComposer(payload);
                return;
            }

            const btn = document.getElementById('btn-publish-now');
            const origText = btn.innerHTML;
            composerActionInFlight = true;
            btn.innerText = "Menerbitkan...";
            btn.disabled = true;
            let res;
            try {
                await ensureFreshSession();
                const r = await fetch(apiUrl('/publish'), {
                    method: 'POST',
                    headers: authHeaders({ 'Content-Type': 'application/json' }),
                    body: JSON.stringify({ ...payload })
                });
                res = await r.json();
            } catch (e) {
                res = { success: false, error: "gagal_menghubungi_server" };
            }
            btn.innerHTML = origText;
            btn.disabled = false;

            if (res.success && res.status === "Published") {
                showToast(`Terbit di ${platform}!`);
                await bootstrapApp();
            } else if (res.success && res.status === "Queued") {
                showToast("Video lebih dari 100 MB, masuk antrean worker dan diterbitkan di sana.");
                await bootstrapApp();
            } else if (res.success && res.status === "Processing") {
                showToast("Video masih diproses TikTok, cek lagi beberapa saat lagi.");
                await bootstrapApp();
            } else {
                showToast("Gagal menerbitkan: " + (res.publish_error || res.error || "Error"), true);
            }
            /* Bootstrap di atas bisa menggeser dropdown brand
             * sesaat; pulihkan brand payload lalu sinkronkan
             * panel (pilihan TikTok tidak ikut ter-reset). */
            composerActionInFlight = false;
            const brandSelAfterPublish = document.getElementById('comp-brand');
            if (brandSelAfterPublish && payload.brand_name &&
                Array.from(brandSelAfterPublish.options).some(o => o.value === payload.brand_name)) {
                brandSelAfterPublish.value = payload.brand_name;
            }
            refreshTikTokPanel();
        }

        function populateComposerAssetDropdown() {
            const sel = document.getElementById('comp-asset-select');
            if (!sel) return;
            sel.innerHTML = '<option value="">-- Pilih dari Perpustakaan Aset --</option>';
            state.assets.forEach(a => {
                sel.innerHTML += `<option value="${esc(a.file_url)}">${esc(a.file_name)}</option>`;
            });
            populateComposerVideoDropdown();
            if (typeof populateBacksoundDropdown === 'function') populateBacksoundDropdown();
        }

        /* Fondasi auto-publish YouTube (4 Des 2026) — picker video + metadata.
         * Dropdown video hanya berisi file video dari Perpustakaan Aset.
         * Nilai tiap opsi = file_url Drive
         * (https://drive.google.com/file/d/<id>/view) — format yang sama
         * dengan file_url thumbnail, supaya dispatcher nanti cukup
         * mengekstrak <id> dari video_url. Opsi "__upload__" membuka
         * pemilih file Drive yang sudah ada (handleDriveFileUpload);
         * setelah unggah selesai, video baru muncul di dropdown ini
         * karena bootstrapApp() memanggil populateComposerAssetDropdown().
         * Pilihan saat ini dipertahankan bila dropdown dibangun ulang
         * (mis. setelah bootstrapApp); bila URL video tidak ada di
         * Perpustakaan Aset (mis. file dihapus), tetap ditampilkan
         * sebagai opsi "Video terpilih" supaya nilai edit tidak hilang.
         * PERBAIKAN 4 Des 2026 (dropdown kosong): filter lama hanya
         * menerima mime_type "video/...", padahal objek aset dari
         * bootstrap tidak membawa mime_type itu — kolom live
         * MEDIA_LIBRARY bernama "type" dan isinya label "Video"/"Image".
         * isVideoAsset_() menerima ketiganya: mime_type video/...,
         * label type "Video", atau ekstensi file video. */
        function isVideoAsset_(a) {
            var mt = String((a && a.mime_type) || '');
            if (mt.indexOf('video/') === 0) return true;
            var t = String((a && a.type) || '').toLowerCase();
            if (t === 'video' || t.indexOf('video/') === 0) return true;
            var n = String((a && a.file_name) || '').toLowerCase();
            return /\.(mp4|mov|webm|mkv|avi|m4v)$/.test(n);
        }

        function populateComposerVideoDropdown() {
            const sel = document.getElementById('comp-video-select');
            if (!sel) return;
            const current = sel.value;
            sel.innerHTML = '<option value="">-- Tanpa video --</option>';
            (state.assets || []).forEach(a => {
                if (isVideoAsset_(a)) {
                    sel.innerHTML += `<option value="${esc(a.file_url)}">${esc(a.file_name)}</option>`;
                }
            });
            /* Upload langsung YouTube (9 Des 2026): file lokal >100MB
             * yang dipilih untuk direct-path bukan aset Drive — tampilkan
             * sebagai opsi "__direct__" dengan nama + ukuran aslinya,
             * supaya pilihan tidak hilang saat dropdown dibangun ulang
             * (mis. setelah bootstrapApp pasca-simpan). */
            if (current === '__direct__' && composerDirectVideoFile) {
                sel.innerHTML += `<option value="__direct__">Video lokal (langsung ke YouTube) — ${esc(composerDirectVideoFile.name)} (${(composerDirectVideoFile.size / (1024 * 1024)).toFixed(1)} MB)</option>`;
            }
            if (current && current !== '__upload__' && current !== '__direct__' && !Array.from(sel.options).some(o => o.value === current)) {
                sel.innerHTML += `<option value="${esc(current)}">Video terpilih (di luar Perpustakaan Aset)</option>`;
            }
            sel.innerHTML += '<option value="__upload__">+ Unggah video baru...</option>';
            if (current) sel.value = current;
            /* Ingat pilihan video terakhir (bukan "__upload__") supaya
             * selectVideoForComposer() bisa mengembalikannya bila pengguna
             * membatalkan dialog unggah. */
            sel.dataset.prevVideo = (current && current !== '__upload__') ? current : (sel.dataset.prevVideo || "");
        }

        function selectedComposerVideoUrl() {
            const sel = document.getElementById('comp-video-select');
            if (!sel) return "";
            const v = sel.value || "";
            /* "__direct__" bukan URL Drive — kembalikan "" supaya payload
             * simpan/publish tidak membawa video_url palsu (9 Des 2026). */
            return (v === '__upload__' || v === '__direct__') ? "" : v;
        }

        /* Pemilih channel YouTube (8 Des 2026, multi-channel): brand
         * dengan >1 koneksi YouTube di state.connections menampilkan
         * dropdown #comp-youtube-conn; brand dengan 1 koneksi (atau
         * platform bukan YouTube) menyembunyikannya dan perilaku lama
         * berlaku (tanpa field youtube_conn_id di payload). Label opsi
         * = username koneksi (judul channel asli dari API YouTube).
         * Pilihan dipertahankan bila dropdown dibangun ulang (mis.
         * setelah bootstrapApp). */
        function getComposerYouTubeConns() {
            const brand = (document.getElementById('comp-brand') || {}).value || "";
            return (state.connections || []).filter(c =>
                String(c.platform || "") === "YouTube" &&
                String(c.brand_name || "") === brand);
        }

        function refreshComposerYouTubeChannelPicker() {
            const row = document.getElementById('comp-channel-row');
            const sel = document.getElementById('comp-youtube-conn');
            if (!row || !sel) return;
            const platform = (document.getElementById('comp-platform') || {}).value || "YouTube";
            const conns = getComposerYouTubeConns();
            const prev = sel.value || "";
            if (platform !== "YouTube" || conns.length <= 1) {
                row.classList.add('hidden');
                sel.innerHTML = '';
                return;
            }
            row.classList.remove('hidden');
            sel.innerHTML = '';
            conns.forEach(c => {
                const opt = document.createElement('option');
                opt.value = c.conn_id || "";
                opt.textContent = c.username || c.platform_user_id || "Channel YouTube";
                sel.appendChild(opt);
            });
            /* Pilihan tersimpan yang koneksinya sudah tidak ada (mis.
             * diputus di Pengaturan): pertahankan sebagai opsi supaya
             * pilihan tidak hilang diam-diam — publish akan gagal
             * dengan pesan jelas dan pengguna memilih ulang. */
            if (prev && !conns.some(c => String(c.conn_id) === prev)) {
                const opt = document.createElement('option');
                opt.value = prev;
                opt.textContent = "Channel terpilih (koneksi tidak ditemukan)";
                sel.appendChild(opt);
            }
            if (prev && Array.from(sel.options).some(o => o.value === prev)) sel.value = prev;
        }

        function selectedComposerYouTubeConnId() {
            const row = document.getElementById('comp-channel-row');
            const sel = document.getElementById('comp-youtube-conn');
            if (!row || row.classList.contains('hidden') || !sel) return "";
            return sel.value || "";
        }

        function setComposerVideo(url) {
            const sel = document.getElementById('comp-video-select');
            if (!sel) return;
            /* Upload langsung YouTube (9 Des 2026): ganti ke video lain
             * (atau kosong) berarti file direct tidak lagi dipilih —
             * buang File object-nya supaya tidak ikut terbit. */
            if (url !== '__direct__') composerDirectVideoFile = null;
            if (url && !Array.from(sel.options).some(o => o.value === url)) {
                const opt = document.createElement('option');
                opt.value = url;
                opt.textContent = 'Video terpilih (di luar Perpustakaan Aset)';
                sel.insertBefore(opt, sel.lastChild);
            }
            sel.value = url || "";
        }

        function selectVideoForComposer() {
            const sel = document.getElementById('comp-video-select');
            if (!sel) return;
            if (sel.value === '__upload__') {
                /* Kembalikan ke pilihan video sebelumnya, lalu buka pemilih
                 * file composer sendiri (#comp-direct-video-input) —
                 * handler-nya (handleComposerVideoPick) yang memutuskan:
                 * video lokal >100MB + platform YouTube -> direct-path
                 * (TANPA upload Drive); selain itu -> jalur Drive yang
                 * sudah ada (handleDriveFileUpload). Input Aset
                 * (#drive-file-input) tidak lagi dipakai dari composer,
                 * supaya tidak ada state yang tertukar antar halaman. */
                sel.value = sel.dataset.prevVideo || "";
                const input = document.getElementById('comp-direct-video-input');
                if (input) input.click();
                else showToast("Buka halaman Aset untuk mengunggah video dulu.", true);
            } else {
                /* Video aset/link: durasi tidak diketahui, jangan
                 * pakai durasi file sebelumnya. */
                composerVideoDurationSec = null;
                composerVideoMeta = null;
                onTikTokOptionsChange();
                renderComposerChecks();
            }
        }

        function selectAssetForComposer() {
            document.getElementById('comp-thumb-url').value = document.getElementById('comp-asset-select').value;
            updateLivePreview();
        }

        /* ============================================================
         * UPLOAD LANGSUNG YOUTUBE — video lokal >100MB (9 Des 2026).
         * Masalah: video >100MB tidak bisa lewat /api/publish (file
         * tidak boleh lewat Vercel, maks 4,5 MB) dan selama ini hanya
         * bisa lewat worker GitHub Actions. Jalur baru, meniru "Opsi C"
         * upload Drive di bawah:
         *   (a) pemilih file composer (#comp-direct-video-input) ->
         *       handleComposerVideoPick: file video lokal >100MB +
         *       platform YouTube -> simpan File di
         *       composerDirectVideoFile (TANPA upload ke Drive);
         *       selain itu -> handleDriveFileUpload seperti biasa.
         *   (b) "Terbitkan Sekarang" dengan direct file ->
         *       publishDirectYouTubeFromComposer: minta session URL ke
         *       /api/youtube-direct-session, PUT chunk 8 MB langsung
         *       ke googleapis.com (tanpa Authorization — session URI
         *       sendiri yang mengotorisasi; token TIDAK PERNAH ke
         *       browser), 308 lanjut dari header Range, chunk terakhir
         *       -> id video -> /api/youtube-direct-complete menandai
         *       Published di Sheet.
         *   (c) TIDAK ADA kegagalan diam-diam (pelajaran Glimme TikTok
         *       9 Des 00:08 WIB): setiap jalur gagal menampilkan toast
         *       berisi pesan error sebenarnya + tombol di-enable lagi.
         *   (d) Progress terlihat di #comp-direct-progress (index.html).
         * ============================================================ */
        const DIRECT_YT_LARGE_BYTES = 100 * 1024 * 1024; /* 100 MB — ambang yang sama dengan LARGE_VIDEO_BYTES server */
        const DIRECT_YT_CHUNK_BYTES = 8 * 1024 * 1024; /* 8 MB per PUT */
        let composerDirectVideoFile = null;

        function composerHasDirectVideo() {
            if (!composerDirectVideoFile) return false;
            const sel = document.getElementById('comp-video-select');
            return !!sel && sel.value === '__direct__';
        }

        function fmtDirectMB_(bytes) {
            return (Number(bytes || 0) / (1024 * 1024)).toFixed(1) + " MB";
        }

        /* Tampilkan/sembunyikan progress upload langsung. state null =
         * sembunyikan. state = { text, pct, uploaded, total }. */
        function setDirectUploadProgress(state) {
            const box = document.getElementById('comp-direct-progress');
            if (!box) return;
            if (!state) { box.classList.add('hidden'); return; }
            box.classList.remove('hidden');
            const txt = document.getElementById('comp-direct-progress-text');
            const pctEl = document.getElementById('comp-direct-progress-pct');
            const bar = document.getElementById('comp-direct-progress-bar');
            const det = document.getElementById('comp-direct-progress-detail');
            if (txt) txt.innerText = state.text || "Mengunggah ke YouTube...";
            if (pctEl) pctEl.innerText = (state.pct || 0) + "%";
            if (bar) bar.style.width = (state.pct || 0) + "%";
            if (det) det.innerText = fmtDirectMB_(state.uploaded || 0) + " / " + fmtDirectMB_(state.total || 0);
        }

        /* Tandai File lokal sebagai video direct-path dan tampilkan di
         * dropdown video sebagai opsi "__direct__" (nama + ukuran). */
        function setComposerDirectVideo(file) {
            composerDirectVideoFile = file;
            const sel = document.getElementById('comp-video-select');
            if (!sel) return;
            let opt = Array.from(sel.options).find(o => o.value === '__direct__');
            if (!opt) {
                opt = document.createElement('option');
                opt.value = '__direct__';
                sel.insertBefore(opt, sel.lastChild);
            }
            opt.textContent = "Video lokal (langsung ke YouTube) — " + file.name + " (" + fmtDirectMB_(file.size) + ")";
            sel.value = '__direct__';
            sel.dataset.prevVideo = '__direct__';
        }

        function isDirectVideoFile_(file) {
            if (!file) return false;
            const t = String(file.type || "");
            if (t.indexOf('video/') === 0) return true;
            return /\.(mp4|mov|webm|mkv|avi|m4v)$/i.test(String(file.name || ""));
        }

        /* Pemilih file video composer: putuskan direct-path vs Drive.
         * Direct-path HANYA bila ketiganya benar: platform YouTube,
         * file video, ukuran >100MB. Selain itu (file kecil, gambar,
         * platform lain) -> jalur Drive yang sudah ada, perilaku lama. */
        async function handleComposerVideoPick(event) {
            const input = event.target;
            const file = input.files && input.files[0];
            if (!file) return;
            const platformNow = (document.getElementById('comp-platform') || {}).value || "";
            /* Durasi diketahui dari file lokal: disimpan untuk cek
             * max_video_post_duration_sec panel TikTok. */
            composerVideoDurationSec = await probeComposerVideoDuration(file);
            onTikTokOptionsChange();
            /* Backsound (2 Jan 2027): video lokal platform YouTube
             * dengan backsound terpilih juga direct-path berapa pun
             * ukurannya, supaya byte-nya ada di browser untuk di-mix
             * sebelum upload (bukan naik ke Drive dulu). */
            const wantsBacksound = typeof composerHasBacksound === 'function' && composerHasBacksound();
            if (platformNow === "YouTube" && isDirectVideoFile_(file) && (file.size > DIRECT_YT_LARGE_BYTES || wantsBacksound)) {
                setComposerDirectVideo(file);
                showToast(wantsBacksound && file.size <= DIRECT_YT_LARGE_BYTES
                    ? "Video dipilih — backsound akan dicampur di browser lalu diunggah langsung ke YouTube saat Terbitkan Sekarang."
                    : "Video " + fmtDirectMB_(file.size) + " dipilih — akan diunggah langsung ke YouTube saat Terbitkan Sekarang (tidak lewat Drive, tidak lewat worker).");
                if (input) input.value = '';
                return;
            }
            await handleDriveFileUpload(event);
        }

        /* Satu chunk PUT ke session URI YouTube. Mengembalikan
         * { done, videoId, nextOffset }. 200/201 = chunk terakhir,
         * body JSON berisi id video. 308 = lanjut dari header Range.
         * Retry terbatas (maks 3x per chunk) HANYA untuk gagal
         * jaringan / 5xx / 429 / 408 — error aplikasi (4xx lain)
         * langsung dilempar dengan status + badan respons persis. */
        async function putDirectYouTubeChunk(sessionUrl, file, start, end) {
            let lastErr = null;
            for (let attempt = 0; attempt < 3; attempt++) {
                let res;
                try {
                    /* Chunk lewat proxy Worker same-origin, sama seperti
                     * upload Drive >3 MB (21 Des 2026): sesi dibuka
                     * server-side tanpa Origin, PUT langsung browser ->
                     * googleapis.com berisiko putus CORS tanpa error
                     * terbaca. Jalur UI ini belum pernah dites klik
                     * nyata, tes 152 MB dulu lewat API dari VM. */
                    await ensureFreshSession();
                    res = await fetch(apiUrl('/drive-upload-chunk?uploadUrl=' + encodeURIComponent(sessionUrl)), {
                        method: 'PUT',
                        headers: authHeaders({ 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + file.size }),
                        body: file.slice(start, end)
                    });
                } catch (e) {
                    lastErr = new Error('Gagal menghubungi YouTube saat mengunggah chunk (' + (e && e.message ? e.message : String(e)) + ').');
                    if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
                    continue;
                }
                if (res.status === 200 || res.status === 201) {
                    let data = {};
                    try { data = await res.json(); } catch (e) { data = {}; }
                    if (!data.id) throw new Error('YouTube tidak mengembalikan id video setelah chunk terakhir.');
                    return { done: true, videoId: data.id, nextOffset: file.size };
                }
                if (res.status === 308) {
                    const range = res.headers.get('Range') || res.headers.get('range') || '';
                    const m = range.match(/bytes=0-(\d+)/);
                    const nextOffset = m ? (parseInt(m[1], 10) + 1) : end;
                    return { done: false, videoId: '', nextOffset: nextOffset };
                }
                let bodyText = '';
                try { bodyText = await res.text(); } catch (e) { /* abaikan */ }
                const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
                lastErr = new Error('HTTP ' + res.status + (bodyText ? ': ' + bodyText.slice(0, 200) : ''));
                if (!retryable || attempt === 2) throw lastErr;
                await new Promise(r => setTimeout(r, 2000));
            }
            throw lastErr || new Error('Gagal mengunggah chunk ke YouTube.');
        }

        /* Terbitkan video direct-path dari composer. payload = payload
         * yang sama seperti publishNowFromComposer (content_id,
         * brand_name, platform, content_title, caption, thumbnail_url,
         * video_url "", youtube_privacy, made_for_kids, youtube_conn_id,
         * platform_post_id, publish_attempts). */
        async function publishDirectYouTubeFromComposer(payload) {
            const btn = document.getElementById('btn-publish-now');
            const origText = btn ? btn.innerHTML : "";
            const file = composerDirectVideoFile;
            const restoreBtn = () => {
                composerActionInFlight = false;
                if (btn) { btn.innerHTML = origText; btn.disabled = false; }
                onTikTokOptionsChange();
            };
            const failDirect = (msg) => {
                showToast("Gagal menerbitkan: " + msg, true);
                setDirectUploadProgress(null);
                restoreBtn();
            };
            if (!file) { failDirect("File video langsung tidak ditemukan. Pilih lagi videonya di composer."); return; }
            if (payload.platform_post_id) { failDirect("Konten ini sudah terbit (sudah punya platform_post_id)."); return; }
            composerActionInFlight = true;
            if (btn) { btn.innerText = "Menerbitkan..."; btn.disabled = true; }
            try {
                /* 1. Minta session URL ke server (token tetap di server). */
                setDirectUploadProgress({ text: "Meminta sesi upload YouTube...", pct: 0, uploaded: 0, total: file.size });
                let sessionRes;
                try {
                    await ensureFreshSession();
                    const r = await fetch(apiUrl('/youtube-direct-session'), {
                        method: 'POST',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({
                            brand_name: payload.brand_name,
                            youtube_conn_id: payload.youtube_conn_id || "",
                            content_id: payload.content_id,
                            platform_post_id: payload.platform_post_id || "",
                            title: (payload.content_title || "").trim(),
                            description: payload.caption || "",
                            privacyStatus: payload.youtube_privacy || "private",
                            made_for_kids: !!payload.made_for_kids,
                            file_name: file.name,
                            file_size: file.size,
                            mime_type: file.type || "video/mp4"
                        })
                    });
                    sessionRes = await r.json();
                } catch (e) {
                    sessionRes = { success: false, error: "gagal_menghubungi_server" };
                }
                if (!sessionRes.success || !sessionRes.session_url) {
                    failDirect(sessionRes.publish_error || sessionRes.error || "gagal_meminta_sesi_upload");
                    return;
                }
                /* 2. PUT chunk 8 MB langsung ke session URL. */
                const sessionUrl = sessionRes.session_url;
                let offset = 0;
                let videoId = "";
                while (offset < file.size) {
                    const end = Math.min(offset + DIRECT_YT_CHUNK_BYTES, file.size);
                    const step = await putDirectYouTubeChunk(sessionUrl, file, offset, end);
                    offset = step.nextOffset;
                    if (step.done) { videoId = step.videoId || ""; break; }
                    setDirectUploadProgress({ text: "Mengunggah ke YouTube" + (sessionRes.channel ? " (" + sessionRes.channel + ")" : "") + "...", pct: Math.round(offset / file.size * 100), uploaded: offset, total: file.size });
                }
                if (!videoId) { failDirect("YouTube tidak mengembalikan id video setelah seluruh byte terkirim."); return; }
                /* 3. Tandai Published di database. */
                setDirectUploadProgress({ text: "Menandai postingan sebagai Published...", pct: 100, uploaded: file.size, total: file.size });
                let finRes;
                try {
                    await ensureFreshSession();
                    const r = await fetch(apiUrl('/youtube-direct-complete'), {
                        method: 'POST',
                        headers: authHeaders({ 'Content-Type': 'application/json' }),
                        body: JSON.stringify({
                            content_id: payload.content_id,
                            video_id: videoId,
                            title: (payload.content_title || "").trim()
                        })
                    });
                    finRes = await r.json();
                } catch (e) {
                    finRes = { success: false, error: "gagal_menghubungi_server" };
                }
                if (!finRes.success) {
                    /* Video SUDAH terbit — hanya penandaan database yang
                     * gagal. Jangan sembunyikan id video dari pengguna. */
                    composerDirectVideoFile = null;
                    setComposerVideo("");
                    setDirectUploadProgress(null);
                    restoreBtn();
                    showToast("Video sudah terbit di YouTube (id: " + videoId + "), tapi penandaan di database gagal: " + (finRes.publish_error || finRes.error || "Error") + ". Cek videonya di YouTube Studio.", true);
                    await bootstrapApp();
                    return;
                }
                showToast("Terbit di YouTube!");
                composerDirectVideoFile = null;
                setComposerVideo("");
                setDirectUploadProgress(null);
                restoreBtn();
                await bootstrapApp();
            } catch (e) {
                failDirect(e && e.message ? e.message : String(e));
            }
        }

        /* Opsi C — upload resumable langsung ke Google Drive (4 Des 2026).
         * Masalah: body Vercel Functions maks 4,5 MB (efektif ~3,3 MB file
         * asli setelah base64) — video 56 MB gagal cepat dengan
         * FUNCTION_PAYLOAD_TOO_LARGE, padahal MAX_MEDIA_BYTES GAS 25 MB.
         * Routing berdasarkan ukuran (ambang 3 MB, di bawah dinding Vercel
         * dengan margin untuk overhead base64 + JSON):
         *  - file <= 3 MB: jalur base64 lama (upload_asset) — PERILAKU
         *    TIDAK DIUBAH, sudah terbukti jalan (video 2,7 MB OK).
         *  - file > 3 MB: jalur resumable baru, melewati Vercel sepenuhnya:
         *    (a) init_drive_upload via GAS -> session URI + fileId;
         *    (b) chunk 8 MB, PUT langsung ke session URI googleapis.com
         *    (tanpa header Authorization — session URI sendiri yang
         *    mengotorisasi sesi itu; token OAuth GAS TIDAK PERNAH dikirim
         *    ke browser); 308 Resume Incomplete -> lanjut dari byte
         *    terakhir menurut header Range; (c) finalize_drive_upload
         *    via GAS -> tulis baris MEDIA_LIBRARY; (d) sukses -> toast +
         *    bootstrapApp() seperti jalur lama.
         *  Progress: teks persentase ditulis ke <p> di dalam
         *  #upload-loading-state yang sudah ada (TIDAK perlu ubah
         *  index.html). Error: toast memakai pesan persis dari server /
         *  status HTTP chunk, BUKAN pesan generik.
         *  CATATAN: fileId BARU diketahui setelah chunk terakhir (Drive
         *  mengembalikannya di respons PUT final) — init hanya memberi
         *  session URI; placeholder kosong dibuat GAS di init supaya
         *  fileId sudah dikenal di depan dan file langsung lahir di
         *  folder ContentPlan_Assets. Bila upload dibatalkan/gagal di
         *  tengah jalan, placeholder kosong itu tetap ada di Drive
         *  (tanpa baris MEDIA_LIBRARY) — hapus manual bila mengganggu.
         *  RISIKO LIVE YANG BELUM TERUJI: PUT chunk lintas origin ke
         *  googleapis.com memakai header Content-Range (preflight CORS).
         *  Bila preflight ditolak browser, jalur ini gagal total dan
         *  fallback-nya adalah chunk via GAS (lihat DEPLOY-NOTES.md). */
        const DRIVE_UPLOAD_SMALL_MAX_BYTES = 3 * 1024 * 1024; /* 3 MB */
        const DRIVE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; /* 8 MB per PUT */

        function setUploadProgressText(text) {
            const box = document.getElementById('upload-loading-state');
            if (!box) return;
            const p = box.querySelector('p');
            if (p) p.innerText = text;
        }

        function showUploadLoading(show) {
            const idle = document.getElementById('upload-idle-state');
            const loading = document.getElementById('upload-loading-state');
            if (idle) idle.classList.toggle('hidden', show);
            if (loading) loading.classList.toggle('hidden', !show);
        }

        /* Jalur lama, TIDAK DIUBAH perilakunya: FileReader -> base64 ->
         * apiPost('upload_asset'). Dipisah jadi fungsi supaya jalur
         * <= 3 MB di handleDriveFileUpload tetap terbaca sebagai kode
         * lama yang sama. */
        function uploadAssetLegacy(file, brandName) {
            return new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onerror = function() { reject(new Error('Gagal membaca file di browser.')); };
                reader.onload = async function(e) {
                    try {
                        const res = await apiPost('upload_asset', {
                            base64Data: e.target.result,
                            fileName: file.name,
                            mimeType: file.type,
                            brandName: brandName
                        });
                        resolve(res);
                    } catch (err) {
                        reject(err);
                    }
                };
                reader.readAsDataURL(file);
            });
        }

        /* Satu chunk PUT ke session URI. Mengembalikan { done, fileId,
         * nextOffset }. 200/201 = chunk terakhir, body JSON berisi id
         * file. 308 = belum selesai, header Range 'bytes=0-N' menandai
         * byte terakhir yang sudah tersimpan. Status lain = throw
         * dengan status HTTP + badan respons persis. */
        async function putDriveChunk(uploadUrl, file, start, end) {
            /* Chunk lewat proxy Worker same-origin (21 Des 2026):
             * PUT langsung browser -> googleapis.com putus tanpa
             * error terbaca karena sesi dibuka GAS tanpa Origin
             * (respons tanpa CORS). Worker meneruskan stream ke
             * session URI dan mengembalikan status/Range apa adanya. */
            await ensureFreshSession();
            const res = await fetch(apiUrl('/drive-upload-chunk?uploadUrl=' + encodeURIComponent(uploadUrl)), {
                method: 'PUT',
                headers: authHeaders({ 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + file.size }),
                body: file.slice(start, end)
            });
            if (res.status === 200 || res.status === 201) {
                let data = {};
                try { data = await res.json(); } catch (e) { /* badan kosong: fileId diambil dari init/finalize */ }
                return { done: true, fileId: data.id || '', nextOffset: file.size };
            }
            if (res.status === 308) {
                const range = res.headers.get('Range') || res.headers.get('range') || '';
                const m = range.match(/bytes=0-(\d+)/);
                /* Tanpa header Range, anggap chunk ini tersimpan penuh
                 * (perilaku standar Google bila chunk diterima utuh
                 * namun respons 308 tetap dikirim). */
                const nextOffset = m ? (parseInt(m[1], 10) + 1) : end;
                return { done: false, fileId: '', nextOffset: nextOffset };
            }
            let bodyText = '';
            try { bodyText = await res.text(); } catch (e) { /* abaikan */ }
            throw new Error('HTTP ' + res.status + (bodyText ? ': ' + bodyText.slice(0, 200) : ''));
        }

        /* PERBAIKAN 4 Des 2026 (init "Failed to fetch"): panggilan ke GAS
         * bisa melebihi batas ~10 detik fungsi Vercel saat GAS cold start
         * (init = validate_session + init_drive_upload, 2 panggilan GAS
         * berurutan; finalize juga 2). Percobaan pertama menghangatkan
         * GAS walau responsnya hilang, jadi ulangi sampai 3x dengan jeda
         * 2 detik HANYA bila gagal di tingkat jaringan (fetch/timeout/
         * 502/503/504) — error aplikasi GAS (mis. file tidak ditemukan)
         * langsung dilempar tanpa retry. Setiap init membuat satu file
         * placeholder kosong di Drive; yang tidak terpakai dibersihkan
         * manual berkala. */
        async function apiPostWithRetry_(action, body, tries) {
            const maxTries = tries || 3;
            let last = null;
            for (let i = 0; i < maxTries; i++) {
                const res = await apiPost(action, body);
                if (res.success) return res;
                last = res;
                const msg = String(res.error || '');
                if (!/Failed to fetch|timeout|NetworkError|network|502|503|504/i.test(msg)) break;
                if (i < maxTries - 1) await new Promise(r => setTimeout(r, 2000));
            }
            return last;
        }

        async function uploadAssetResumable(file, brandName) {
            setUploadProgressText('Memulai sesi upload...');
            const init = await apiPostWithRetry_('init_drive_upload', {
                fileName: file.name,
                mimeType: file.type,
                fileSize: file.size
            });
            /* apiPost hanya mengembalikan JSON (tanpa status HTTP) —
             * pesan error GAS/proxy ditampilkan verbatim di sini. */
            if (!init.success) throw new Error(init.error || 'init_drive_upload gagal tanpa pesan error.');
            if (!init.uploadUrl || !init.fileId) {
                throw new Error('init_drive_upload tidak mengembalikan uploadUrl/fileId.');
            }
            let fileId = init.fileId;
            let offset = 0;
            while (offset < file.size) {
                const end = Math.min(offset + DRIVE_UPLOAD_CHUNK_BYTES, file.size);
                /* Retry chunk maks 3x hanya gagal jaringan/5xx,
                 * supaya sesi tidak hilang diam-diam di tengah. */
                let step = null;
                let lastErr = null;
                for (let attempt = 0; attempt < 3 && !step; attempt++) {
                    try {
                        step = await putDriveChunk(init.uploadUrl, file, offset, end);
                    } catch (e) {
                        lastErr = e;
                        const msg = String(e && e.message ? e.message : e);
                        if (!/Failed to fetch|NetworkError|network|HTTP 5\d\d/i.test(msg)) throw e;
                        if (attempt < 2) await new Promise(r => setTimeout(r, 2000));
                    }
                }
                if (!step) throw lastErr || new Error('Chunk gagal terkirim.');
                offset = step.nextOffset;
                if (step.done && step.fileId) fileId = step.fileId;
                setUploadProgressText('Mengunggah ke Google Drive... ' + Math.round(offset / file.size * 100) + '%');
            }
            setUploadProgressText('Menyimpan ke Perpustakaan Aset...');
            const fin = await apiPostWithRetry_('finalize_drive_upload', {
                fileId: fileId,
                fileName: file.name,
                mimeType: file.type,
                fileSize: file.size,
                brandName: brandName
            });
            if (!fin.success) throw new Error(fin.error || 'finalize_drive_upload gagal tanpa pesan error.');
            return fin;
        }

        async function handleDriveFileUpload(event) {
            const input = event.target;
            const file = input.files && input.files[0];
            if (!file) return;
            showUploadLoading(true);
            setUploadProgressText('Mengunggah ke Google Drive...');
            try {
                const brandName = state.activeBrand === 'ALL' ? 'General' : state.activeBrand;
                let res;
                if (file.size <= DRIVE_UPLOAD_SMALL_MAX_BYTES) {
                    /* Jalur lama (base64 via Vercel) — perilaku sama
                     * persis seperti sebelum Opsi C. */
                    res = await uploadAssetLegacy(file, brandName);
                } else {
                    /* Jalur baru: resumable langsung ke Drive,
                     * melewati batas body Vercel. */
                    res = await uploadAssetResumable(file, brandName);
                }
                if (res.success) {
                    showToast("Aset berhasil diunggah ke Google Drive!");
                    bootstrapApp();
                } else {
                    showToast("Gagal upload: " + (res.error || "Error"), true);
                }
            } catch (err) {
                /* Pesan persis (status HTTP chunk / error GAS), bukan
                 * pesan generik — supaya diagnosis live bisa dibaca
                 * langsung dari toast. */
                showToast("Gagal upload: " + (err && err.message ? err.message : String(err)), true);
            } finally {
                showUploadLoading(false);
                setUploadProgressText('Mengunggah ke Google Drive...');
                /* Supaya file yang sama bisa dipilih lagi setelah
                 * gagal/berhasil (tanpa ini, change tidak terpicu
                 * untuk file yang sama). */
                if (input) input.value = '';
            }
        }


        /* Ingest link media (adopsi NeuraGrowth/Repliz, 14 Des 2026):
         * tempel URL publik, video masuk pemilih video, gambar masuk
         * thumbnail. URL harus https dan tetap bisa diunduh platform
         * saat jadwal tayang. */
        function applyComposerMediaUrl() {
            const input = document.getElementById('comp-media-url');
            const url = (input ? input.value : '').trim();
            if (!/^https:\/\//i.test(url)) return showToast('Link media harus https publik.', true);
            if (/\.(mp4|mov|webm|mkv|m4v)(\?|#|$)/i.test(url)) {
                setComposerVideo(url);
                showToast('Link video dipakai untuk post ini.');
            } else {
                const thumb = document.getElementById('comp-thumb-url');
                if (thumb) thumb.value = url;
                if (typeof updateLivePreview === 'function') updateLivePreview();
                showToast('Link gambar dipakai sebagai media/thumbnail.');
            }
        }

        /* ============================================================
         * FITUR PRODUK CLIENT-SIDE (2 Jan 2027, tanpa migrasi DB):
         * validasi teknis per platform, repurpose sekali klik,
         * template caption/hashtag per brand (localStorage), dan
         * ringkasan brand kit di composer.
         * Status 'Needs Approval': content_status teks bebas di DB
         * (tanpa CHECK), dispatcher/worker hanya mengklaim
         * Ready/Retry/Uploading-basi (api-worker publish.js
         * decideClaim + filter in.(Ready,Retry)), jadi post Needs
         * Approval tidak pernah auto-publish. Terbitkan Sekarang
         * juga diblokir di publishNowFromComposer.
         * ============================================================ */
        const COMPOSER_PLATFORM_LIMITS = {
            Threads:   { caption: 500,  label: 'Threads' },
            TikTok:    { caption: 2200, label: 'TikTok' },
            Instagram: { caption: 2200, label: 'Instagram' },
            YouTube:   { title: 100, caption: 5000, label: 'YouTube' }
        };

        function composerValidationChecks() {
            const platform = (document.getElementById('comp-platform') || {}).value || '';
            const title = ((document.getElementById('comp-title') || {}).value || '').trim();
            const caption = (document.getElementById('comp-caption') || {}).value || '';
            const lim = COMPOSER_PLATFORM_LIMITS[platform] || {};
            const checks = [];
            if (lim.title) checks.push(title.length > lim.title
                ? { level: 'error', label: `Judul ${title.length}/${lim.title} karakter — melebihi batas ${lim.label}.` }
                : { level: 'ok', label: `Judul ${title.length}/${lim.title} karakter.` });
            if (lim.caption) checks.push(caption.length > lim.caption
                ? { level: 'error', label: `${platform === 'YouTube' ? 'Deskripsi' : 'Caption'} ${caption.length}/${lim.caption} karakter — melebihi batas ${lim.label}.` }
                : { level: 'ok', label: `${platform === 'YouTube' ? 'Deskripsi' : 'Caption'} ${caption.length}/${lim.caption} karakter.` });
            const dur = composerVideoDurationSec;
            if (dur) {
                const d = Math.round(dur);
                if (platform === 'YouTube' && dur > 180) checks.push({ level: 'warn', label: `Durasi video ${d} detik — di atas 3 menit tidak masuk Shorts, tayang sebagai video biasa.` });
                else if (platform === 'Instagram' && dur > 180) checks.push({ level: 'warn', label: `Durasi video ${d} detik — Reels di atas 3 menit jangkauannya terbatas.` });
                else if (platform === 'Threads' && dur > 300) checks.push({ level: 'warn', label: `Durasi video ${d} detik — melebihi batas video Threads 5 menit.` });
                else checks.push({ level: 'ok', label: `Durasi video ${d} detik.` });
            }
            const meta = composerVideoMeta;
            if (meta && meta.width && meta.height) {
                const ratio = meta.width / meta.height;
                const vertical = ['YouTube', 'TikTok', 'Instagram'].indexOf(platform) !== -1;
                if (vertical && ratio > 0.75) checks.push({ level: 'warn', label: `Rasio video ${meta.width}x${meta.height} bukan vertikal 9:16 — ${lim.label || platform} akan memberi bar hitam/crop.` });
                else checks.push({ level: 'ok', label: `Rasio video ${meta.width}x${meta.height}.` });
            }
            const size = meta && meta.size ? meta.size
                : (typeof composerDirectVideoFile !== 'undefined' && composerDirectVideoFile ? composerDirectVideoFile.size : null);
            if (size) {
                const mb = size / (1024 * 1024);
                checks.push(mb > 500
                    ? { level: 'warn', label: `Ukuran file ${mb.toFixed(0)} MB — upload akan lama, pastikan koneksi stabil.` }
                    : { level: 'ok', label: `Ukuran file ${mb.toFixed(1)} MB.` });
            }
            if (!dur && !meta) checks.push({ level: 'warn', label: 'Metadata video (durasi/rasio/ukuran) belum diketahui — pilih file lokal untuk memeriksanya; video dari aset/link tidak bisa dicek di browser.' });
            const status = (document.getElementById('comp-status') || {}).value || '';
            if (status === 'Needs Approval') checks.push({ level: 'warn', label: 'Status Needs Approval: post tidak akan auto-publish sampai diubah ke Ready.' });
            return checks;
        }

        function renderComposerChecks() {
            const box = document.getElementById('comp-checks');
            if (!box) return;
            const icon = { ok: '✓', warn: '⚠', error: '✕' };
            const cls = { ok: 'text-green-700', warn: 'text-amber-700', error: 'text-red-700 font-bold' };
            box.innerHTML = '<p class="text-[11px] font-bold text-gray-500 mb-1">Cek teknis platform</p>' +
                composerValidationChecks().map(c =>
                    `<p class="text-[11px] ${cls[c.level]}">${icon[c.level]} ${esc(c.label)}</p>`).join('');
        }

        /* ---- Repurpose sekali klik: Draft baru, tanpa publish ---- */
        function splitCaptionChunks_(text, max) {
            const chunks = [];
            let rest = String(text || '').trim();
            while (rest.length > max) {
                let cut = rest.lastIndexOf('\n', max);
                if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
                if (cut < max * 0.5) cut = max;
                chunks.push(rest.slice(0, cut).trim());
                rest = rest.slice(cut).trim();
            }
            if (rest) chunks.push(rest);
            return chunks.length ? chunks : [''];
        }
        function truncateWords_(text, max) {
            const t = String(text || '').trim();
            if (t.length <= max) return t;
            const cut = t.lastIndexOf(' ', max - 1);
            return (cut > max * 0.5 ? t.slice(0, cut) : t.slice(0, max - 1)).trim() + '…';
        }

        async function repurposeComposer(target) {
            const brand = document.getElementById('comp-brand').value;
            const title = document.getElementById('comp-title').value.trim();
            const caption = document.getElementById('comp-caption').value.trim();
            if (!brand) return showToast('Pilih brand dulu!', true);
            if (!title && !caption) return showToast('Isi judul/caption dulu untuk di-repurpose.', true);
            const base = {
                brand_name: brand,
                content_pillar: document.getElementById('comp-pillar').value,
                content_status: 'Draft',
                thumbnail_url: document.getElementById('comp-thumb-url').value,
                video_url: selectedComposerVideoUrl(),
                scheduled_date: document.getElementById('comp-date').value,
                scheduled_time: cleanTimeStr(document.getElementById('comp-time').value, '')
            };
            const payloads = [];
            if (target === 'Threads') {
                const full = [title, caption].filter(Boolean).join('\n\n');
                const chunks = splitCaptionChunks_(full, 500);
                chunks.forEach((chunk, i) => payloads.push(Object.assign({}, base, {
                    platform: 'Threads',
                    content_title: truncateWords_(title || chunk, 80) + (chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : ''),
                    caption: chunk
                })));
            } else if (target === 'YouTube') {
                let ytTitle = truncateWords_(title || caption.split('\n')[0], 100);
                if (!/#shorts/i.test(ytTitle) && ytTitle.length + 8 <= 100) ytTitle += ' #Shorts';
                payloads.push(Object.assign({}, base, {
                    platform: 'YouTube',
                    content_title: ytTitle,
                    caption: truncateWords_(caption, 5000),
                    youtube_privacy: 'private',
                    made_for_kids: document.getElementById('comp-made-for-kids').checked
                }));
            } else return;
            let ok = 0;
            for (const payload of payloads) {
                const res = await apiPost('save_composer_post', { payload, autoQueue: false });
                if (res && res.success) ok++;
                else { showToast('Repurpose gagal: ' + ((res && res.error) || 'error'), true); break; }
            }
            if (ok) {
                showToast(`Repurpose ${target}: ${ok} post Draft dibuat (belum diterbitkan). Cek di antrean.`);
                await bootstrapApp();
                renderComposerQueue();
            }
        }

        /* ---- Template caption/hashtag per brand (localStorage) ---- */
        const CAPTION_TPL_KEY = 'contentplanz.captionTemplates.v1';
        let captionTplBrandRendered = null;
        function loadCaptionTemplates_() {
            try { return JSON.parse(localStorage.getItem(CAPTION_TPL_KEY) || '{}') || {}; }
            catch (e) { return {}; }
        }
        function saveCaptionTemplates_(all) {
            try { localStorage.setItem(CAPTION_TPL_KEY, JSON.stringify(all)); } catch (e) { /* storage penuh/diblokir */ }
        }
        function renderCaptionTemplates(force) {
            const sel = document.getElementById('comp-template-select');
            if (!sel) return;
            const brand = (document.getElementById('comp-brand') || {}).value || '';
            if (!force && captionTplBrandRendered === brand) return;
            captionTplBrandRendered = brand;
            const list = loadCaptionTemplates_()[brand] || [];
            sel.innerHTML = '<option value="">Template caption brand ini…</option>' +
                list.map((t, i) => `<option value="${i}">${esc(t.name)}</option>`).join('');
        }
        function applyCaptionTemplate() {
            const sel = document.getElementById('comp-template-select');
            const brand = document.getElementById('comp-brand').value;
            const tpl = (loadCaptionTemplates_()[brand] || [])[Number(sel && sel.value)];
            if (!tpl) return showToast('Pilih template dulu.', true);
            const cap = document.getElementById('comp-caption');
            cap.value = cap.value.trim() ? cap.value.replace(/\s+$/, '') + '\n\n' + tpl.text : tpl.text;
            updateLivePreview();
            showToast(`Template "${tpl.name}" ditambahkan ke caption.`);
        }
        function saveCaptionTemplate() {
            const brand = document.getElementById('comp-brand').value;
            const name = (document.getElementById('comp-template-name').value || '').trim();
            const text = document.getElementById('comp-caption').value.trim();
            if (!brand) return showToast('Pilih brand dulu!', true);
            if (!name) return showToast('Beri nama template dulu.', true);
            if (!text) return showToast('Caption kosong — tidak ada yang disimpan.', true);
            const all = loadCaptionTemplates_();
            all[brand] = (all[brand] || []).filter(t => t.name !== name);
            all[brand].push({ name, text });
            saveCaptionTemplates_(all);
            document.getElementById('comp-template-name').value = '';
            renderCaptionTemplates(true);
            showToast(`Template "${name}" disimpan untuk brand ${brand} (di browser ini).`);
        }
        function deleteCaptionTemplate() {
            const sel = document.getElementById('comp-template-select');
            const brand = document.getElementById('comp-brand').value;
            const all = loadCaptionTemplates_();
            const list = all[brand] || [];
            const tpl = list[Number(sel && sel.value)];
            if (!tpl) return showToast('Pilih template yang mau dihapus.', true);
            all[brand] = list.filter(t => t.name !== tpl.name);
            saveCaptionTemplates_(all);
            renderCaptionTemplates(true);
            showToast(`Template "${tpl.name}" dihapus.`);
        }

        /* ---- Ringkasan brand kit/voice di composer ----
         * Planz AI (ai_caption/generate_ai_content) membaca
         * brand_context yang sama di server (api-worker ai.js
         * getBrandContext: tone_of_voice, guidelines, niche,
         * audiens, hook, learned_patterns), jadi ringkasan ini =
         * konteks yang dipakai AI. */
        let brandKitRendered = null;
        function renderComposerBrandKit() {
            const box = document.getElementById('comp-brand-kit');
            if (!box) return;
            const brand = (document.getElementById('comp-brand') || {}).value || '';
            const b = (state.brands || []).find(x => x.brand_name === brand);
            const sig = brand + '|' + (b ? [b.niche, b.tone_of_voice, b.mood, b.target_audience, b.guidelines, b.product_or_core_hook].join('|') : '');
            if (brandKitRendered === sig) return;
            brandKitRendered = sig;
            if (!b) {
                box.innerHTML = '<p class="text-[11px] text-gray-400">Brand kit belum diisi untuk brand ini — atur di Learning &amp; Brand DNA supaya Planz AI memakai voice brand.</p>';
                return;
            }
            const row = (label, v) => v ? `<p class="text-[11px] text-gray-600"><strong>${label}:</strong> ${esc(truncateWords_(v, 140))}</p>` : '';
            box.innerHTML = '<p class="text-[11px] font-bold text-gray-500 mb-1">Brand kit — dipakai Planz AI</p>' +
                row('Niche', b.niche) + row('Voice', b.tone_of_voice) + row('Suasana', b.mood) +
                row('Audiens', b.target_audience) + row('Panduan', b.guidelines) +
                row('Hook', b.product_or_core_hook || b.hook_formulas);
        }
