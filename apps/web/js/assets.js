// ContentPlan — js/assets.js
// Dipecah dari public/index.html baris 1534-1550, dipindah VERBATIM tanpa perubahan
// nama fungsi, id elemen, urutan, atau endpoint. Script klasik (bukan ES module)
// supaya fungsi global tetap bisa dipanggil inline onclick di index.html.
        /* Bug 8: thumbnail aset dari Drive/CDN bisa mati — ganti <img> yang
         * gagal dengan placeholder abu-abu, jangan biarkan kartu kosong. */
        function assetThumbFailed(img) {
            const d = document.createElement('div');
            d.className = 'w-full aspect-square bg-gray-100 flex items-center justify-center';
            d.innerHTML = '<i class="ph ph-image text-3xl text-gray-300"></i>';
            img.replaceWith(d);
        }

        /* Pakai aset di Composer tanpa menyisipkan URL ke string JS inline
         * (URL dengan ' akan merusak handler). Nilai dibaca dari data-url. */
        function useAssetInComposer(btn) {
            openNewComposerPost();
            document.getElementById('comp-thumb-url').value = btn.getAttribute('data-url') || '';
            updateLivePreview();
        }

        /* ============================================================
         * MEDIA LIBRARY (2 Jan 2027): filter per brand, pencarian,
         * tag dari nama file, arsip media terpakai dari contents.
         * Aset media_library punya kolom brand_name, tapi baris lama
         * bisa kosong: brand ditebak HANYA bila nama brand muncul
         * di nama file, selain itu jujur masuk 'Tanpa brand'.
         * ============================================================ */
        function assetBrandOf(a) {
            if (a && String(a.brand_name || '').trim()) return String(a.brand_name).trim();
            const name = String((a && a.file_name) || '').toLowerCase();
            const hit = (state.brands || []).find(b => b.brand_name &&
                name.indexOf(String(b.brand_name).toLowerCase()) !== -1);
            return hit ? hit.brand_name : 'Tanpa brand';
        }
        function assetTagsOf(name) {
            const stop = { img: 1, image: 1, video: 1, vid: 1, final: 1, copy: 1, file: 1, upload: 1 };
            return [...new Set(String(name || '').toLowerCase()
                .replace(/\.[a-z0-9]+$/, '').split(/[^a-z0-9]+/)
                .filter(t => t.length >= 3 && !/^\d+$/.test(t) && !stop[t]))].slice(0, 6);
        }
        function assetIsVideo(a) {
            const t = String((a && (a.type || a.mime_type)) || '').toLowerCase();
            return t.indexOf('video') !== -1 || /\.(mp4|mov|webm|mkv|m4v)$/i.test(String((a && a.file_name) || ''));
        }
        function assetIsAudio(a) {
            const t = String((a && (a.type || a.mime_type)) || '').toLowerCase();
            return t.indexOf('audio') !== -1 || /\.(mp3|m4a|wav|ogg|aac|flac)$/i.test(String((a && a.file_name) || ''));
        }
        /* Arsip terpakai: thumbnail/video yang sudah nempel di post. */
        function usedMediaArchive() {
            const seen = {};
            const out = [];
            (state.contents || []).forEach(c => {
                [['thumbnail_url', 'Gambar'], ['video_url', 'Video']].forEach(([field, kind]) => {
                    const url = String(c[field] || '').trim();
                    if (!url || seen[url]) return;
                    seen[url] = true;
                    out.push({
                        file_url: url, kind: kind,
                        file_name: c.content_title || url,
                        brand_name: c.brand_name || 'Tanpa brand',
                        platform: c.platform || '', status: c.content_status || '',
                        thumb: c.thumbnail_url || ''
                    });
                });
            });
            return out;
        }
        function useUsedMediaInComposer(btn) {
            openNewComposerPost();
            const url = btn.getAttribute('data-url') || '';
            if (btn.getAttribute('data-kind') === 'Video') setComposerVideo(url);
            else document.getElementById('comp-thumb-url').value = url;
            updateLivePreview();
        }

        function renderAssetsGallery() {
            const grid = document.getElementById('assets-gallery-grid');
            if (!grid) return;
            const q = ((document.getElementById('assets-search') || {}).value || '').toLowerCase().trim();
            const brandSel = document.getElementById('assets-brand-filter');
            const typeSel = document.getElementById('assets-type-filter');
            const sourceSel = document.getElementById('assets-source-filter');
            const type = typeSel ? typeSel.value : 'ALL';
            const source = sourceSel ? sourceSel.value : 'library';

            const library = (state.assets || []).map(a => Object.assign({}, a, {
                _brand: assetBrandOf(a), _tags: assetTagsOf(a.file_name),
                _video: assetIsVideo(a), _audio: assetIsAudio(a), _used: false
            }));
            const used = usedMediaArchive().map(u => Object.assign({}, u, {
                _brand: u.brand_name, _tags: assetTagsOf(u.file_name),
                _video: u.kind === 'Video', _used: true
            }));
            const pool = source === 'used' ? used : source === 'all' ? library.concat(used) : library;

            /* Opsi brand dari data yang ada; pilihan dipertahankan. */
            if (brandSel) {
                const brands = [...new Set(library.concat(used).map(x => x._brand))].sort();
                const sig = brands.join('|');
                if (brandSel.dataset.sig !== sig) {
                    const prev = brandSel.value || 'ALL';
                    brandSel.dataset.sig = sig;
                    brandSel.innerHTML = '<option value="ALL">Semua brand</option>' +
                        brands.map(b => `<option value="${esc(b)}">${esc(b)}</option>`).join('');
                    brandSel.value = brands.indexOf(prev) !== -1 ? prev : 'ALL';
                }
            }
            const brand = brandSel ? brandSel.value : 'ALL';
            const list = pool.filter(x =>
                (brand === 'ALL' || x._brand === brand) &&
                (type === 'ALL' || (type === 'Video') === x._video) &&
                (!q || String(x.file_name || '').toLowerCase().indexOf(q) !== -1 ||
                    x._tags.join(' ').indexOf(q) !== -1 || x._brand.toLowerCase().indexOf(q) !== -1));

            const note = document.getElementById('assets-filter-note');
            if (note) note.innerText = `${list.length} media tampil` +
                (source !== 'used' ? ` · ${library.filter(x => x._brand === 'Tanpa brand').length} aset belum punya brand (dikelompokkan Tanpa brand)` : ' · dari thumbnail/video post yang sudah ada');

            if (!list.length) {
                grid.innerHTML = `<div class="col-span-full apple-card p-8 text-center"><i class="ph ph-image text-4xl text-gray-300 mb-2"></i><h4 class="font-bold text-base text-gray-900">${pool.length ? 'Tidak ada media yang cocok' : 'Belum ada aset'}</h4><p class="text-xs text-gray-500 mt-1">${pool.length ? 'Coba longgarkan filter brand/jenis atau kata pencarian.' : 'Unggah foto pertama kamu ke Google Drive, lalu pakai sebagai thumbnail di Buat Post.'}</p>${pool.length ? '' : '<p class="mt-4 flex flex-wrap justify-center gap-2"><button type="button" onclick="document.getElementById(\'drive-file-input\').click()" class="apple-btn px-4 py-2 text-xs">Unggah aset pertama</button><button type="button" onclick="openNewComposerPost()" class="apple-btn-secondary px-4 py-2 text-xs">Buat Post</button></p>'}</div>`;
                return;
            }
            grid.innerHTML = list.map(a => `
                    <div class="apple-card overflow-hidden">
                        ${a._audio
                            ? `<div class="w-full aspect-square bg-gray-900 flex items-center justify-center"><i class="ph-fill ph-music-notes text-4xl text-white/80"></i></div>`
                            : a._video && !(a._used && a.thumb)
                            ? `<div class="w-full aspect-square bg-gray-900 flex items-center justify-center"><i class="ph-fill ph-play-circle text-4xl text-white/80"></i></div>`
                            : `<img src="${esc(a._used && a.thumb ? a.thumb : a.file_url)}" alt="${esc(a.file_name)}" onerror="assetThumbFailed(this)" class="w-full aspect-square object-cover bg-gray-100">`}
                        <div class="p-3 space-y-2">
                            <p class="text-xs font-bold truncate" title="${esc(a.file_name)}">${esc(a.file_name)}</p>
                            <div class="flex flex-wrap gap-1">
                                <span class="text-[9px] font-bold bg-blue-50 text-blue-700 px-1.5 py-0.5 rounded-full">${esc(a._brand)}</span>
                                <span class="text-[9px] font-bold bg-gray-100 text-gray-600 px-1.5 py-0.5 rounded-full">${a._audio ? 'Audio' : a._video ? 'Video' : 'Gambar'}</span>
                                ${a._used ? `<span class="text-[9px] font-bold bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded-full">Terpakai${a.platform ? ' · ' + esc(a.platform) : ''}${a.status ? ' · ' + esc(a.status) : ''}</span>` : ''}
                                ${a._tags.map(t => `<span class="text-[9px] font-bold bg-gray-50 text-gray-500 px-1.5 py-0.5 rounded-full">#${esc(t)}</span>`).join('')}
                            </div>
                            <button type="button" onclick="${a._used ? 'useUsedMediaInComposer(this)' : 'useAssetInComposer(this)'}" data-url="${esc(a.file_url)}" data-kind="${a._video ? 'Video' : 'Gambar'}" class="apple-btn-secondary w-full py-1.5 text-[11px]">Pakai di Post</button>
                        </div>
                    </div>`).join('');
        }
