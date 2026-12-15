// ContentPlanz — js/automation.js
// Otomasi keyword komentar dua level (per akun / per postingan),
// adopsi NeuraGrowth/Repliz 15 Des 2026. Script klasik, fungsi global.
        let automationState = { rules: [], connections: [], log: [], publishedPosts: [] };

        async function renderAutomationView() {
            const listEl = document.getElementById('automation-rules-list');
            if (!listEl) return;
            listEl.innerHTML = 'Memuat...';
            const res = await apiPost('list_comment_automations', {});
            if (!res || !res.success) {
                listEl.innerHTML = 'Gagal memuat otomasi: ' + esc((res && res.error) || 'tidak diketahui');
                return;
            }
            automationState = res;
            renderAutomationConnections();
            renderAutomationPosts();
            renderAutomationRules();
            renderAutomationLog();
        }

        function renderAutomationConnections() {
            const sel = document.getElementById('auto-connection');
            if (!sel) return;
            sel.innerHTML = automationState.connections.map(c => {
                const cap = c.capability || {};
                const disabled = !cap.commentReply || String(c.status || '').toLowerCase() === 'disconnected';
                const label = `${c.platform} @${c.username || '-'} (${c.brand_name})` +
                    (disabled ? ' — tidak bisa otomasi komentar' : '');
                return `<option value="${esc(c.conn_id)}" ${disabled ? 'disabled' : ''}>${esc(label)}</option>`;
            }).join('');
            const notes = automationState.connections
                .map(c => `<div><b>${esc(c.platform)} @${esc(c.username || '-')}:</b> ${esc((c.capability || {}).note || '')}</div>`)
                .join('');
            document.getElementById('automation-platform-notes').innerHTML = notes;
            onAutomationConnectionChange();
        }

        function onAutomationConnectionChange() {
            const sel = document.getElementById('auto-connection');
            const conn = automationState.connections.find(c => c.conn_id === sel.value);
            const dmWrap = document.getElementById('auto-dm-wrap');
            const canDm = conn && conn.capability && conn.capability.commentDm;
            dmWrap.classList.toggle('hidden', !canDm);
            if (!canDm) document.getElementById('auto-send-dm').checked = false;
            renderAutomationPosts();
        }

        function onAutomationScopeChange() {
            const scope = document.getElementById('auto-scope').value;
            document.getElementById('auto-post-wrap').classList.toggle('hidden', scope !== 'post');
        }

        function renderAutomationPosts() {
            const sel = document.getElementById('auto-post');
            if (!sel) return;
            const connSel = document.getElementById('auto-connection');
            const conn = automationState.connections.find(c => c.conn_id === connSel.value);
            const posts = (automationState.publishedPosts || [])
                .filter(p => !conn || (p.platform === conn.platform && p.brand_name === conn.brand_name));
            sel.innerHTML = posts.length
                ? posts.map(p => `<option value="${esc(p.platform_post_id)}" data-content-id="${esc(p.content_id)}">${esc((p.content_title || p.caption || p.platform_post_id).slice(0, 60))}</option>`).join('')
                : '<option value="">Belum ada postingan tayang tercatat untuk akun ini</option>';
        }

        function renderAutomationRules() {
            const el = document.getElementById('automation-rules-list');
            if (!automationState.rules.length) {
                el.innerHTML = 'Belum ada aturan. Buat aturan pertama di form atas, default-nya nonaktif sampai kamu aktifkan.';
                return;
            }
            el.innerHTML = automationState.rules.map(r => `
                <div class="flex flex-col md:flex-row md:items-center gap-3 border-b border-gray-50 pb-3">
                    <div class="flex-1">
                        <b class="text-gray-900">${esc(r.name || r.keyword || 'Aturan')}</b>
                        <span class="text-gray-400">${esc(r.platform)} · ${r.scope_level === 'post' ? 'per postingan' : 'per akun'} · ${esc(r.brand_name)}</span><br>
                        <span>Keyword <b>${esc(r.keyword || '(semua komentar)')}</b> (${r.match_type === 'exact' ? 'persis' : 'memuat'}) → ${esc(((r.replies || [])[0] || r.fallback_reply || '').slice(0, 80))}</span>
                        ${r.send_dm ? '<span class="text-emerald-600 font-bold">+ DM</span>' : ''}
                    </div>
                    <label class="flex items-center gap-2 text-xs font-bold cursor-pointer">
                        <input type="checkbox" ${r.is_active ? 'checked' : ''} onchange="toggleAutomationRule('${r.automation_id}', this.checked)" class="w-4 h-4 accent-emerald-600 cursor-pointer">
                        ${r.is_active ? 'Aktif' : 'Nonaktif'}
                    </label>
                    <button type="button" onclick="deleteAutomationRule('${r.automation_id}')" class="text-red-500 cursor-pointer text-xs font-bold">Hapus</button>
                </div>`).join('');
        }

        function renderAutomationLog() {
            const el = document.getElementById('automation-log-list');
            if (!automationState.log.length) {
                el.innerHTML = 'Belum ada eksekusi tercatat.';
                return;
            }
            el.innerHTML = automationState.log.map(l => {
                const when = l.created_at ? new Date(l.created_at).toLocaleString('id-ID') : '';
                return `<div class="flex items-start gap-2 border-b border-gray-50 pb-2">
                    <span class="font-bold ${l.status === 'replied' || l.status === 'dm_sent' ? 'text-emerald-600' : l.status === 'failed' ? 'text-red-600' : 'text-gray-400'}">${esc(l.status)}</span>
                    <span class="flex-1"><b class="text-gray-800">${esc(l.platform)}</b> @${esc(l.commenter_username || '-')} : ${esc((l.comment_text || '').slice(0, 80))}<br>${esc(l.reply_text || l.detail || '')}</span>
                    <span class="text-gray-400 whitespace-nowrap">${esc(when)}</span>
                </div>`;
            }).join('');
        }

        async function saveAutomationRule() {
            const postSel = document.getElementById('auto-post');
            const scope = document.getElementById('auto-scope').value;
            const body = {
                name: document.getElementById('auto-name').value,
                connection_id: document.getElementById('auto-connection').value,
                scope_level: scope,
                platform_post_id: scope === 'post' ? postSel.value : '',
                content_id: scope === 'post' && postSel.selectedOptions[0]
                    ? postSel.selectedOptions[0].dataset.contentId : '',
                keyword: document.getElementById('auto-keyword').value,
                match_type: document.getElementById('auto-match').value,
                replies: document.getElementById('auto-replies').value,
                fallback_reply: document.getElementById('auto-fallback').value,
                fallback_enabled: document.getElementById('auto-fallback-enabled').checked,
                send_dm: document.getElementById('auto-send-dm').checked,
                dm_reply: document.getElementById('auto-dm-reply').value,
                skip_words: document.getElementById('auto-skip').value,
                delay_seconds: Number(document.getElementById('auto-delay').value || 0),
                max_per_person: Number(document.getElementById('auto-max-person').value || 1),
                is_active: document.getElementById('auto-active').checked,
            };
            const res = await apiPost('save_comment_automation', body);
            if (!res || !res.success) return showToast((res && res.error) || 'Gagal menyimpan aturan', true);
            showToast(body.is_active ? 'Aturan tersimpan dan aktif.' : 'Aturan tersimpan (nonaktif).');
            renderAutomationView();
        }

        async function toggleAutomationRule(id, isActive) {
            const res = await apiPost('toggle_comment_automation', { automation_id: id, is_active: isActive });
            if (!res || !res.success) showToast((res && res.error) || 'Gagal mengubah aturan', true);
            renderAutomationView();
        }

        async function deleteAutomationRule(id) {
            if (!await confirmDialog('Hapus aturan otomasi ini? Log eksekusinya ikut terhapus.')) return;
            await apiPost('delete_comment_automation', { automation_id: id });
            showToast('Aturan dihapus.');
            renderAutomationView();
        }

        async function testAutomationRule() {
            const res = await apiPost('test_comment_automation', {
                rule: {
                    keyword: document.getElementById('auto-keyword').value,
                    match_type: document.getElementById('auto-match').value,
                    replies: document.getElementById('auto-replies').value,
                    fallback_reply: document.getElementById('auto-fallback').value,
                    fallback_enabled: document.getElementById('auto-fallback-enabled').checked,
                    skip_words: document.getElementById('auto-skip').value,
                },
                comment_text: document.getElementById('auto-test-text').value,
                commenter_name: 'contoh',
            });
            const el = document.getElementById('automation-test-result');
            if (!res || !res.success) { el.innerText = 'Tes gagal: ' + ((res && res.error) || ''); return; }
            el.innerText = res.action === 'reply'
                ? `Dry-run: AKAN membalas "${res.replyText}" (${res.reason})`
                : `Dry-run: tidak membalas (${res.reason})`;
        }

        async function runAutomationNow(dryRun) {
            const res = await apiPost('run_comment_automations', { dry_run: !!dryRun });
            if (!res || !res.success) return showToast((res && res.error) || 'Engine gagal jalan', true);
            showToast(`${dryRun ? 'Dry-run' : 'Engine'} selesai: ${res.rules} aturan aktif, ${res.checked} komentar dicek, ${res.replied} balasan, ${res.skipped} dilewati, ${res.failed} gagal.`);
            renderAutomationView();
        }
