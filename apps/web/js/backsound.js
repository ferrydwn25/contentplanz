// ContentPlan — js/backsound.js
// Fitur backsound music composer (2 Jan 2027, perintah Ferry: DWIN
// koki audio, volume backsound default 15% di bawah VO).
//
// Kenapa mixing di browser: YouTube Data API tidak bisa menempelkan
// track Audio Library saat upload (videos.insert hanya file +
// metadata), dan Cloudflare Worker tidak punya ffmpeg. Jadi track
// dicampur ke file video SEBELUM upload, di browser pengguna,
// memakai ffmpeg.wasm single-thread yang dimuat lazy dari CDN hanya
// saat backsound benar-benar dipakai (core ~31 MB, ter-cache browser).
// Stream video di-copy apa adanya (-c:v copy): tidak ada re-encode,
// kualitas video tidak turun, yang diproses hanya audionya.
//
// Batas jujur v1:
// - Hanya jalur "Terbitkan Sekarang" platform YouTube. Publish
//   terjadwal (cron dispatcher/worker) belum me-mix backsound.
// - Video harus bisa diambil byte-nya oleh browser: file lokal, atau
//   URL aset publik/signed yang lolos CORS. Video Drive privat tidak
//   bisa di-fetch browser -> pengguna diminta memilih file lokalnya.
// - File sangat besar dibatasi BACKSOUND_MAX_VIDEO_BYTES karena
//   input+output tinggal di memori browser (wasm FS).
        const BACKSOUND_DEFAULT_VOLUME = 15; /* persen, aturan Ferry 2 Jan 2027 */
        const BACKSOUND_MAX_VIDEO_BYTES = 300 * 1024 * 1024;
        /* Wrapper ffmpeg.wasm + util di-vendor same-origin
         * (js/vendor/, MIT, @ffmpeg/ffmpeg 0.12.10 + @ffmpeg/util
         * 0.12.1): Worker-nya harus same-origin, dan varian
         * classWorkerURL blob terbukti gagal import core saat dites
         * di Chromium 2 Jan 2027. Core wasm (~31 MB) tetap dari CDN
         * jsdelivr lewat toBlobURL (fetch CORS), dimuat lazy. */
        const BACKSOUND_FFMPEG_SRC = '/js/vendor/ffmpeg.js';
        const BACKSOUND_UTIL_SRC = '/js/vendor/ffmpeg-util.js';
        const BACKSOUND_CORE_BASE = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.6/dist/umd';

        let backsoundLocalFile = null;
        let backsoundFfmpeg = null;
        let backsoundFfmpegLoading = null;

        function isAudioAsset_(a) {
            var mt = String((a && a.mime_type) || '');
            if (mt.indexOf('audio/') === 0) return true;
            var t = String((a && a.type) || '').toLowerCase();
            if (t === 'audio' || t.indexOf('audio/') === 0) return true;
            var n = String((a && a.file_name) || '').toLowerCase();
            return /\.(mp3|m4a|wav|ogg|aac|flac)$/.test(n);
        }

        function populateBacksoundDropdown() {
            const sel = document.getElementById('comp-backsound-select');
            if (!sel) return;
            const current = sel.value;
            sel.innerHTML = '<option value="">-- Tanpa backsound --</option>';
            (state.assets || []).forEach(a => {
                if (isAudioAsset_(a)) {
                    sel.innerHTML += `<option value="${esc(a.file_url)}">${esc(a.file_name)}</option>`;
                }
            });
            if (backsoundLocalFile) {
                sel.innerHTML += `<option value="__local__">File lokal — ${esc(backsoundLocalFile.name)}</option>`;
            }
            sel.innerHTML += '<option value="__upload__">+ Unggah track MP3...</option>';
            if (current && Array.from(sel.options).some(o => o.value === current)) sel.value = current;
        }

        function backsoundVolumePct() {
            const el = document.getElementById('comp-backsound-volume');
            let v = el ? parseInt(el.value, 10) : BACKSOUND_DEFAULT_VOLUME;
            if (!Number.isFinite(v)) v = BACKSOUND_DEFAULT_VOLUME;
            return Math.min(100, Math.max(0, v));
        }

        function onBacksoundVolumeInput() {
            const label = document.getElementById('comp-backsound-volume-label');
            if (label) label.innerText = backsoundVolumePct() + '%';
        }

        function setBacksoundStatus(text) {
            const el = document.getElementById('comp-backsound-status');
            if (el) el.innerText = text || '';
        }

        /* Pilihan backsound saat ini: null bila tanpa backsound,
         * { file } untuk file lokal, { url, name } untuk aset library. */
        function selectedBacksound() {
            const sel = document.getElementById('comp-backsound-select');
            if (!sel || !sel.value || sel.value === '__upload__') return null;
            if (sel.value === '__local__') {
                return backsoundLocalFile ? { file: backsoundLocalFile, name: backsoundLocalFile.name } : null;
            }
            const opt = sel.options[sel.selectedIndex];
            return { url: sel.value, name: opt ? opt.textContent : 'backsound' };
        }

        function composerHasBacksound() {
            return !!selectedBacksound();
        }

        function resetBacksoundPanel() {
            backsoundLocalFile = null;
            const sel = document.getElementById('comp-backsound-select');
            if (sel) sel.value = '';
            const vol = document.getElementById('comp-backsound-volume');
            if (vol) vol.value = String(BACKSOUND_DEFAULT_VOLUME);
            onBacksoundVolumeInput();
            setBacksoundStatus('');
            populateBacksoundDropdown();
        }

        function selectBacksoundForComposer() {
            const sel = document.getElementById('comp-backsound-select');
            if (!sel) return;
            if (sel.value === '__upload__') {
                const input = document.getElementById('comp-backsound-input');
                if (input) input.click();
                sel.value = backsoundLocalFile ? '__local__' : '';
                return;
            }
            const picked = selectedBacksound();
            setBacksoundStatus(picked
                ? `Backsound "${picked.name}" akan dicampur ${backsoundVolumePct()}% di bawah suara video saat Terbitkan Sekarang (YouTube).`
                : '');
        }

        /* Track lokal dipilih: simpan File untuk mix langsung, dan
         * bila <= 3 MB sekalian simpan ke Perpustakaan Aset (jalur
         * upload_asset yang sama) supaya bisa dipakai ulang. Gagal
         * simpan ke library tidak menggagalkan mix lokal. */
        async function handleBacksoundPick(event) {
            const input = event.target;
            const file = input.files && input.files[0];
            if (input) input.value = '';
            if (!file) return;
            backsoundLocalFile = file;
            populateBacksoundDropdown();
            const sel = document.getElementById('comp-backsound-select');
            if (sel) sel.value = '__local__';
            setBacksoundStatus(`Backsound "${file.name}" akan dicampur ${backsoundVolumePct()}% di bawah suara video saat Terbitkan Sekarang (YouTube).`);
            if (file.size <= 3 * 1024 * 1024 && typeof uploadAssetLegacy === 'function') {
                try {
                    const brand = (document.getElementById('comp-brand') || {}).value || 'General';
                    const res = await uploadAssetLegacy(file, brand);
                    if (res && res.success && res.file_url) {
                        await bootstrapApp();
                        populateBacksoundDropdown();
                        const sel2 = document.getElementById('comp-backsound-select');
                        if (sel2 && Array.from(sel2.options).some(o => o.value === res.file_url)) {
                            sel2.value = res.file_url;
                            backsoundLocalFile = null;
                            populateBacksoundDropdown();
                            sel2.value = res.file_url;
                        }
                        setBacksoundStatus(`Backsound "${file.name}" tersimpan di Perpustakaan Aset dan akan dicampur ${backsoundVolumePct()}% saat Terbitkan Sekarang (YouTube).`);
                    }
                } catch (e) { /* tetap bisa mix dari file lokal */ }
            }
        }

        function loadScriptOnce_(src) {
            return new Promise((resolve, reject) => {
                if (document.querySelector('script[src="' + src + '"]')) return resolve();
                const s = document.createElement('script');
                s.src = src;
                s.onload = () => resolve();
                s.onerror = () => reject(new Error('Gagal memuat ' + src));
                document.head.appendChild(s);
            });
        }

        async function loadBacksoundFfmpeg(onStatus) {
            if (backsoundFfmpeg) return backsoundFfmpeg;
            if (backsoundFfmpegLoading) return backsoundFfmpegLoading;
            backsoundFfmpegLoading = (async () => {
                if (onStatus) onStatus('Memuat mesin mixing audio (sekali saja, ~31 MB)...');
                await loadScriptOnce_(BACKSOUND_FFMPEG_SRC);
                await loadScriptOnce_(BACKSOUND_UTIL_SRC);
                if (!window.FFmpegWASM || !window.FFmpegUtil) {
                    throw new Error('Mesin mixing audio gagal dimuat.');
                }
                const ffmpeg = new window.FFmpegWASM.FFmpeg();
                const toBlobURL = window.FFmpegUtil.toBlobURL;
                await ffmpeg.load({
                    coreURL: await toBlobURL(BACKSOUND_CORE_BASE + '/ffmpeg-core.js', 'text/javascript'),
                    wasmURL: await toBlobURL(BACKSOUND_CORE_BASE + '/ffmpeg-core.wasm', 'application/wasm')
                });
                backsoundFfmpeg = ffmpeg;
                return ffmpeg;
            })();
            try {
                return await backsoundFfmpegLoading;
            } catch (e) {
                backsoundFfmpegLoading = null;
                throw e;
            }
        }

        function probeMediaDurationSec(file) {
            return new Promise((resolve) => {
                const url = URL.createObjectURL(file);
                const v = document.createElement('video');
                v.preload = 'metadata';
                v.onloadedmetadata = () => {
                    const d = v.duration;
                    URL.revokeObjectURL(url);
                    resolve(Number.isFinite(d) && d > 0 ? d : 0);
                };
                v.onerror = () => { URL.revokeObjectURL(url); resolve(0); };
                v.src = url;
            });
        }

        /* Argumen ffmpeg untuk mix. Dipisah sebagai fungsi murni
         * supaya bisa dites di Node (test/backsound.test.js) tanpa
         * browser. volumePct 15 -> volume=0.15 (-16,5 dB). Fade in
         * 0,5 detik, fade out 1 detik terakhir, track di-loop bila
         * lebih pendek dari video, amix normalize=0 supaya level VO
         * tidak ikut turun. hasVideoAudio=false -> backsound jadi
         * satu-satunya audio. */
        function buildBacksoundMixArgs(opts) {
            const volume = (Math.min(100, Math.max(0, Number(opts.volumePct) || 0)) / 100).toFixed(3);
            const duration = Number(opts.durationSec) || 0;
            const fadeOutStart = duration > 1.5 ? (duration - 1).toFixed(2) : '0';
            const fadeOutDur = duration > 1.5 ? '1' : Math.max(0.1, duration / 2).toFixed(2);
            const bgChain = '[1:a]volume=' + volume +
                ',afade=t=in:st=0:d=0.5,afade=t=out:st=' + fadeOutStart + ':d=' + fadeOutDur + '[bg]';
            const filter = opts.hasVideoAudio
                ? bgChain + ';[0:a][bg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]'
                : bgChain.replace('[bg]', '[a]');
            const args = ['-i', opts.videoName, '-stream_loop', '-1', '-i', opts.trackName,
                '-filter_complex', filter, '-map', '0:v', '-map', '[a]',
                '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k'];
            if (duration > 0) args.push('-t', duration.toFixed(2));
            args.push('-movflags', '+faststart', opts.outputName);
            return args;
        }

        /* Campur backsound ke file video. Mengembalikan File MP4 baru.
         * Melempar Error dengan pesan jujur bila gagal — publish
         * TIDAK boleh lanjut diam-diam tanpa backsound. */
        async function mixBacksoundIntoVideo(videoFile, trackBlob, volumePct, onStatus) {
            if (videoFile.size > BACKSOUND_MAX_VIDEO_BYTES) {
                throw new Error('Video ' + (videoFile.size / (1024 * 1024)).toFixed(0) +
                    ' MB terlalu besar untuk mixing backsound di browser (maks ' +
                    (BACKSOUND_MAX_VIDEO_BYTES / (1024 * 1024)) + ' MB).');
            }
            const ffmpeg = await loadBacksoundFfmpeg(onStatus);
            const duration = await probeMediaDurationSec(videoFile);
            const videoExt = (String(videoFile.name || '').match(/\.(mp4|mov|webm|mkv|m4v)$/i) || [null, 'mp4'])[1].toLowerCase();
            const videoName = 'input.' + videoExt;
            const trackName = 'track.audio';
            const outputName = 'output.mp4';
            if (onStatus) onStatus('Mencampur backsound ' + volumePct + '% ke video...');
            await ffmpeg.writeFile(videoName, new Uint8Array(await videoFile.arrayBuffer()));
            await ffmpeg.writeFile(trackName, new Uint8Array(await trackBlob.arrayBuffer()));
            const base = { videoName, trackName, outputName, volumePct, durationSec: duration };
            let code = await ffmpeg.exec(buildBacksoundMixArgs({ ...base, hasVideoAudio: true }));
            if (code !== 0) {
                /* Kemungkinan video tanpa stream audio: coba lagi
                 * dengan backsound sebagai satu-satunya audio. */
                code = await ffmpeg.exec(buildBacksoundMixArgs({ ...base, hasVideoAudio: false }));
            }
            if (code !== 0) {
                throw new Error('Mixing backsound gagal (ffmpeg exit ' + code + '). Video tidak diterbitkan tanpa backsound.');
            }
            const data = await ffmpeg.readFile(outputName);
            try { await ffmpeg.deleteFile(videoName); } catch (e) { /* abaikan */ }
            try { await ffmpeg.deleteFile(trackName); } catch (e) { /* abaikan */ }
            try { await ffmpeg.deleteFile(outputName); } catch (e) { /* abaikan */ }
            const outName = String(videoFile.name || 'video.mp4').replace(/\.[^.]+$/, '') + '-backsound.mp4';
            return new File([data.buffer], outName, { type: 'video/mp4' });
        }

        async function fetchBacksoundTrackBlob(picked) {
            if (picked.file) return picked.file;
            const res = await fetch(picked.url);
            if (!res.ok) throw new Error('Track backsound gagal diambil (HTTP ' + res.status + ').');
            return await res.blob();
        }

        /* Ambil byte video untuk di-mix: file lokal direct-path, atau
         * fetch URL aset. Drive privat akan gagal CORS/403 di sini —
         * itu dilaporkan apa adanya, bukan diterbitkan tanpa mix. */
        async function fetchComposerVideoFileForMix(payload) {
            if (typeof composerHasDirectVideo === 'function' && composerHasDirectVideo()) {
                return composerDirectVideoFile;
            }
            const url = payload.video_url || '';
            if (!url) throw new Error('Pilih video dulu untuk backsound.');
            let res;
            try {
                res = await fetch(url);
            } catch (e) {
                throw new Error('Byte video tidak bisa diambil browser (kemungkinan Drive privat/CORS). Pilih file videonya langsung dari perangkat lewat "+ Unggah video baru...", lalu Terbitkan Sekarang lagi.');
            }
            if (!res.ok) {
                throw new Error('Byte video gagal diambil (HTTP ' + res.status + '). Pilih file videonya langsung dari perangkat, lalu coba lagi.');
            }
            const blob = await res.blob();
            if (!blob.size) throw new Error('File video kosong saat diambil untuk mixing.');
            const name = (url.split('/').pop() || 'video.mp4').split('?')[0];
            return new File([blob], /\.(mp4|mov|webm|mkv|m4v)$/i.test(name) ? name : 'video.mp4',
                { type: blob.type || 'video/mp4' });
        }
