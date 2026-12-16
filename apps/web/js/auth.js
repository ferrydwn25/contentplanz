// ContentPlan — js/auth.js
// Fase 3 migrasi (12 Des 2026): login pindah ke Supabase Auth (keputusan
// Ferry: kata sandi baru sekali, bukan mode kompatibilitas; hash SHA-256
// lama tidak bisa diimpor). Sesi {access_token, refresh_token,
// expires_at, user} disimpan di localStorage dan di-refresh otomatis
// sebelum kedaluwarsa. Semua panggilan API membawa
// Authorization: Bearer <access_token>; session_token lama dibuang.
// Tautan undangan/reset kata sandi Supabase (hash type=invite|recovery)
// membuka form atur kata sandi baru — jalur Ferry membuat kata sandi
// barunya sekali.
// Script klasik (bukan ES module) supaya fungsi global tetap bisa
// dipanggil inline onclick di index.html. Konfigurasi di js/config.js.
const AUTH_SESSION_KEY = 'contentplanz_auth_session';
const AUTH_REFRESH_SKEW_MS = 60 * 1000; /* refresh bila sisa umur < 60 dtk */

function _authConfig() {
    return (typeof window !== 'undefined' && window.CONTENTPLANZ_CONFIG) || {};
}

function getAuthSession() {
    try {
        const raw = localStorage.getItem(AUTH_SESSION_KEY);
        if (!raw) return null;
        const s = JSON.parse(raw);
        if (!s || !s.access_token || !s.refresh_token) return null;
        return s;
    } catch (e) { return null; }
}

function saveAuthSession(session) {
    try { localStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(session)); } catch (e) {}
    /* Cookie penanda (bukan token): Worker memakai ini untuk menyajikan
     * dashboard di root bagi pengguna login, homepage bagi tamu. */
    try { document.cookie = 'cpz_auth=1; path=/; max-age=2592000; SameSite=Lax'; } catch (e) {}
}

function clearAuthSession() {
    try { localStorage.removeItem(AUTH_SESSION_KEY); } catch (e) {}
    try { document.cookie = 'cpz_auth=; path=/; max-age=0; SameSite=Lax'; } catch (e) {}
    /* Sisa sesi lama (GAS) tidak berlaku lagi; bersihkan supaya tidak
     * membingungkan flash-fix / gate. */
    try { sessionStorage.removeItem('contentplan_session'); } catch (e) {}
}

/* Murni, untuk tes: sesi dianggap kedaluwarsa bila tidak ada, expires_at
 * tidak valid, atau sisa umurnya di bawah skew. expires_at epoch detik
 * (format Supabase). */
function isSessionExpired(session, nowMs, skewMs) {
    if (!session || !session.access_token) return true;
    const expMs = Number(session.expires_at) * 1000;
    if (!Number.isFinite(expMs) || expMs <= 0) return true;
    const skew = (typeof skewMs === 'number') ? skewMs : AUTH_REFRESH_SKEW_MS;
    return (expMs - skew) <= (typeof nowMs === 'number' ? nowMs : Date.now());
}

function _sessionFromTokenResponse(data) {
    if (!data || !data.access_token || !data.refresh_token) return null;
    const expiresAt = Number(data.expires_at) > 0
        ? Number(data.expires_at)
        : Math.floor(Date.now() / 1000) + (Number(data.expires_in) || 3600);
    return {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: expiresAt,
        user: data.user ? { id: data.user.id || '', email: data.user.email || '' } : null
    };
}

async function _supabaseAuthFetch(path, options) {
    const cfg = _authConfig();
    const headers = Object.assign(
        { 'Content-Type': 'application/json', apikey: cfg.supabasePublishableKey || '' },
        (options && options.headers) || {}
    );
    const res = await fetch(String(cfg.supabaseUrl || '').replace(/\/+$/, '') + path,
        Object.assign({}, options, { headers }));
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    return { ok: res.ok, status: res.status, data };
}

let _refreshInFlight = null;

/* Pastikan access_token masih segar; refresh via refresh_token bila
 * perlu. Mengembalikan sesi valid atau null (sesi dibersihkan bila
 * refresh ditolak server). Kegagalan jaringan TIDAK menghapus sesi —
 * token lama mungkin masih diterima API; panggilan berikutnya mencoba
 * refresh lagi. */
async function ensureFreshSession() {
    const session = getAuthSession();
    if (!session) return null;
    if (!isSessionExpired(session)) return session;
    if (_refreshInFlight) return _refreshInFlight;
    _refreshInFlight = (async () => {
        try {
            const r = await _supabaseAuthFetch('/auth/v1/token?grant_type=refresh_token', {
                method: 'POST',
                body: JSON.stringify({ refresh_token: session.refresh_token })
            });
            const fresh = _sessionFromTokenResponse(r.data);
            if (r.ok && fresh) {
                if (!fresh.user && session.user) fresh.user = session.user;
                saveAuthSession(fresh);
                return fresh;
            }
            /* Refresh ditolak (token dicabut/kedaluwarsa): sesi selesai. */
            clearAuthSession();
            return null;
        } catch (e) {
            return session;
        } finally {
            _refreshInFlight = null;
        }
    })();
    return _refreshInFlight;
}

/* Header Authorization untuk panggilan API. Panggil ensureFreshSession()
 * dulu (apiGet/apiPost melakukannya) supaya token tidak kedaluwarsa. */
function authHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const session = getAuthSession();
    if (session && session.access_token) {
        headers.Authorization = 'Bearer ' + session.access_token;
    }
    return headers;
}

function _displayName(session, profile) {
    if (profile && profile.username) return profile.username;
    const email = (session && session.user && session.user.email) || '';
    return email ? email.split('@')[0] : '';
}

/* Mengembalikan username bila sesi valid, '' bila tidak. Token
 * diverifikasi ke Supabase Auth; username tampilan diambil dari action
 * get_profile (tabel profiles) secara best-effort. */
async function validateSession() {
    const session = await ensureFreshSession();
    if (!session) return '';
    try {
        const r = await _supabaseAuthFetch('/auth/v1/user', {
            method: 'GET',
            headers: { Authorization: 'Bearer ' + session.access_token }
        });
        if (r.status === 401 || r.status === 403) {
            clearAuthSession();
            return '';
        }
        if (!r.ok) return _displayName(session, null);
        if (r.data && r.data.email && (!session.user || !session.user.email)) {
            session.user = { id: r.data.id || '', email: r.data.email };
            saveAuthSession(session);
        }
    } catch (e) {
        /* Jaringan gagal: jangan kunci pengguna keluar; bootstrap akan
         * menampilkan status sinkronisasi gagal + tombol coba lagi. */
        return _displayName(session, null);
    }
    let profile = null;
    try {
        const res = await fetch(apiUrl('/gas-proxy'), {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'get_profile' })
        }).then(r => r.json());
        if (res && res.success) profile = res.profile || res.data || null;
    } catch (e) { /* profil opsional; email cukup untuk chip header */ }
    return _displayName(session, profile);
}

function showLogin(noticeText) {
    document.getElementById('view-loading').classList.add('hidden');
    document.getElementById('view-login').classList.remove('hidden');
    const setPw = document.getElementById('view-set-password');
    if (setPw) setPw.classList.add('hidden');
    document.getElementById('app-header').classList.add('hidden');
    document.getElementById('sidebar').classList.add('hidden');
    document.querySelectorAll('.view-section:not(#view-login)')
        .forEach(el => el.classList.add('hidden'));
    document.getElementById('logout-btn').classList.add('hidden');
    document.getElementById('header-username').classList.add('hidden');
    const actions = document.getElementById('header-actions');
    if (actions) actions.classList.add('hidden');
    const notice = document.getElementById('login-notice');
    if (notice) {
        if (noticeText) { notice.textContent = noticeText; notice.classList.remove('hidden'); }
        else notice.classList.add('hidden');
    }
}

function showApp(username) {
    try { document.cookie = 'cpz_auth=1; path=/; max-age=2592000; SameSite=Lax'; } catch (e) {}
    document.getElementById('view-loading').classList.add('hidden');
    document.getElementById('view-login').classList.add('hidden');
    const setPw = document.getElementById('view-set-password');
    if (setPw) setPw.classList.add('hidden');
    document.getElementById('app-header').classList.remove('hidden');
    document.getElementById('sidebar').classList.remove('hidden');
    document.getElementById('logout-btn').classList.remove('hidden');
    const chip = document.getElementById('header-username');
    chip.textContent = username || '';
    chip.classList.remove('hidden');
    const actions = document.getElementById('header-actions');
    if (actions) actions.classList.remove('hidden');
    navigate('calendar');
    bootstrapApp();
}

/* ---------- Tautan undangan / reset kata sandi ---------- */

/* Murni, untuk tes: parse hash URL Supabase Auth. Mengembalikan
 * {type, accessToken, refreshToken, expiresIn, error, errorDescription}
 * atau null bila hash bukan hash auth. */
function parseAuthHash(hash) {
    const raw = String(hash || '').replace(/^#/, '');
    if (!raw) return null;
    const params = new URLSearchParams(raw);
    const type = params.get('type') || '';
    const accessToken = params.get('access_token') || '';
    const error = params.get('error') || params.get('error_code') || '';
    if (!type && !accessToken && !error) return null;
    return {
        type: type,
        accessToken: accessToken,
        refreshToken: params.get('refresh_token') || '',
        expiresIn: Number(params.get('expires_in')) || 0,
        error: error,
        errorDescription: params.get('error_description') || ''
    };
}

let _setPasswordToken = '';

function showSetPassword(accessToken) {
    _setPasswordToken = accessToken || '';
    document.getElementById('view-loading').classList.add('hidden');
    document.getElementById('view-login').classList.add('hidden');
    document.getElementById('app-header').classList.add('hidden');
    document.getElementById('sidebar').classList.add('hidden');
    document.querySelectorAll('.view-section:not(#view-set-password)')
        .forEach(el => el.classList.add('hidden'));
    document.getElementById('logout-btn').classList.add('hidden');
    document.getElementById('header-username').classList.add('hidden');
    const actions = document.getElementById('header-actions');
    if (actions) actions.classList.add('hidden');
    const view = document.getElementById('view-set-password');
    if (view) view.classList.remove('hidden');
}

/* Dipanggil gate sebelum validateSession. Mengembalikan true bila hash
 * auth ditangani (form atur kata sandi / pesan error), sehingga gate
 * tidak lanjut ke login/app. Hash selalu dibersihkan dari URL supaya
 * token tidak tertinggal di riwayat browser. */
function checkAuthHash() {
    const parsed = parseAuthHash(window.location.hash);
    if (!parsed) return false;
    try { window.history.replaceState({}, document.title, window.location.pathname + window.location.search); } catch (e) {}
    if ((parsed.type === 'invite' || parsed.type === 'recovery') && parsed.accessToken) {
        showSetPassword(parsed.accessToken);
        return true;
    }
    if (parsed.error) {
        showLogin('Tautan tidak berlaku atau sudah kedaluwarsa. Minta tautan baru, lalu coba lagi.');
        return true;
    }
    return false;
}

let _setPasswordInFlight = false;

async function handleSetPasswordSubmit(event) {
    event.preventDefault();
    if (_setPasswordInFlight) return;
    const errEl = document.getElementById('set-password-error');
    errEl.classList.add('hidden');
    const password = document.getElementById('set-password-new').value;
    const confirm = document.getElementById('set-password-confirm').value;
    const fail = (msg) => { errEl.textContent = msg; errEl.classList.remove('hidden'); };
    if (!_setPasswordToken) return fail('Tautan tidak berlaku. Minta tautan baru, lalu coba lagi.');
    if (password.length < 8) return fail('Kata sandi minimal 8 karakter.');
    if (password !== confirm) return fail('Konfirmasi kata sandi tidak sama.');
    const btn = document.getElementById('set-password-submit-btn');
    _setPasswordInFlight = true;
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span> Menyimpan...'; }
    try {
        const r = await _supabaseAuthFetch('/auth/v1/user', {
            method: 'PUT',
            headers: { Authorization: 'Bearer ' + _setPasswordToken },
            body: JSON.stringify({ password: password })
        });
        if (!r.ok) {
            return fail('Gagal menyimpan kata sandi. Tautan mungkin sudah kedaluwarsa; minta tautan baru.');
        }
        _setPasswordToken = '';
        clearAuthSession();
        showLogin('Kata sandi tersimpan. Masuk dengan kata sandi baru Anda.');
    } catch (e) {
        fail('Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.');
    } finally {
        _setPasswordInFlight = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Simpan kata sandi'; }
    }
}

/* ---------- Login / logout ---------- */

/* Pola umpan balik sama seperti login lama (BUG 6, 2026-11-29): tombol
 * di-disable + spinner sejak klik pertama, klik ganda dicegah, timeout
 * 30 detik, error jaringan dibedakan dari kredensial salah, pesan
 * kredensial selalu umum. */
const LOGIN_TIMEOUT_MS = 30000;
let _loginInFlight = false;

async function handleLoginSubmit(event) {
    event.preventDefault();
    if (_loginInFlight) return;
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    const notice = document.getElementById('login-notice');
    if (notice) notice.classList.add('hidden');
    const btn = document.getElementById('login-submit-btn');
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    _loginInFlight = true;
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span> Memeriksa...'; }
    try {
        const cfg = _authConfig();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS);
        let r;
        try {
            const res = await fetch(
                String(cfg.supabaseUrl || '').replace(/\/+$/, '') + '/auth/v1/token?grant_type=password',
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', apikey: cfg.supabasePublishableKey || '' },
                    body: JSON.stringify({ email: email, password: password }),
                    signal: controller.signal
                });
            let data = null;
            try { data = await res.json(); } catch (e) { data = null; }
            r = { ok: res.ok, status: res.status, data: data };
        } catch (fetchErr) {
            errEl.textContent = (fetchErr && fetchErr.name === 'AbortError')
                ? 'Login terlalu lama (waktu habis). Periksa koneksi lalu coba lagi.'
                : 'Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.';
            errEl.classList.remove('hidden');
            document.getElementById('login-password').value = '';
            return;
        } finally {
            clearTimeout(timer);
        }
        const session = _sessionFromTokenResponse(r.data);
        if (!r.ok || !session) {
            /* Pesan selalu umum — jangan bedakan email salah / kata sandi salah. */
            errEl.textContent = 'Email atau kata sandi salah.';
            errEl.classList.remove('hidden');
            document.getElementById('login-password').value = '';
            return;
        }
        saveAuthSession(session);
        const username = await validateSession();
        showApp(username || _displayName(session, null));
    } finally {
        _loginInFlight = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Masuk'; }
    }
}

async function handleLogout() {
    const session = getAuthSession();
    clearAuthSession();
    if (session && session.access_token) {
        _supabaseAuthFetch('/auth/v1/logout', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + session.access_token }
        }).catch(() => {});
    }
    showLogin();
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        parseAuthHash: parseAuthHash,
        isSessionExpired: isSessionExpired,
        AUTH_SESSION_KEY: AUTH_SESSION_KEY,
        AUTH_REFRESH_SKEW_MS: AUTH_REFRESH_SKEW_MS
    };
}
