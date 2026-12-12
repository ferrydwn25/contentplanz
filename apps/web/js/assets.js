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

        function renderAssetsGallery() {
            const grid = document.getElementById('assets-gallery-grid');
            if (!grid) return;
            grid.innerHTML = state.assets.length === 0 ? `<div class="col-span-full apple-card p-8 text-center"><i class="ph ph-image text-4xl text-gray-300 mb-2"></i><h4 class="font-bold text-base text-gray-900">Belum ada aset</h4><p class="text-xs text-gray-500 mt-1">Unggah foto pertama kamu ke Google Drive, lalu pakai sebagai thumbnail di Buat Post.</p><p class="mt-4 flex flex-wrap justify-center gap-2"><button type="button" onclick="document.getElementById('drive-file-input').click()" class="apple-btn px-4 py-2 text-xs">Unggah aset pertama</button><button type="button" onclick="openNewComposerPost()" class="apple-btn-secondary px-4 py-2 text-xs">Buat Post</button></p></div>` : '';
            state.assets.forEach(a => {
                grid.innerHTML += `
                    <div class="apple-card overflow-hidden">
                        <img src="${esc(a.file_url)}" alt="${esc(a.file_name)}" onerror="assetThumbFailed(this)" class="w-full aspect-square object-cover bg-gray-100">
                        <div class="p-3 space-y-2">
                            <p class="text-xs font-bold truncate">${esc(a.file_name)}</p>
                            <button type="button" onclick="useAssetInComposer(this)" data-url="${esc(a.file_url)}" class="apple-btn-secondary w-full py-1.5 text-[11px]">Pakai di Post</button>
                        </div>
                    </div>
                `;
            });
        }

