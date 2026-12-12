// ContentPlan — js/auth.js
// Login & sesi (aktif sejak 2026-11-27, GAS v8). Token sesi disimpan di
// sessionStorage (hilang saat tab/browser ditutup), BUKAN localStorage
// permanen. GAS memvalidasi sesi (Auth.gs); gas-proxy memvalidasi ulang
// tiap panggilan server-ke-server sebelum meneruskannya ke GAS.
// Script klasik (bukan ES module) supaya fungsi global tetap bisa
// dipanggil inline onclick di index.html.
const SESSION_KEY = 'contentplan_session';

function getSessionToken() {
    try { return sessionStorage.getItem(SESSION_KEY) || ''; } catch (e) { return ''; }
}

/* Mengembalikan username bila sesi valid, '' bila tidak. */
async function validateSession() {
    const token = getSessionToken();
    if (!token) return '';
    const res = await fetch('/api/gas-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'validate_session', session_token: token })
    }).then(r => r.json()).catch(() => ({ success: false }));
    return (res && res.success === true) ? (res.username || '') : '';
}

function showLogin() {
    document.getElementById('view-loading').classList.add('hidden');
    document.getElementById('view-login').classList.remove('hidden');
    document.getElementById('app-header').classList.add('hidden');
    document.getElementById('sidebar').classList.add('hidden');
    document.querySelectorAll('.view-section:not(#view-login)')
        .forEach(el => el.classList.add('hidden'));
    document.getElementById('logout-btn').classList.add('hidden');
    document.getElementById('header-username').classList.add('hidden');
    const actions = document.getElementById('header-actions');
    if (actions) actions.classList.add('hidden');
}

function showApp(username) {
    document.getElementById('view-loading').classList.add('hidden');
    document.getElementById('view-login').classList.add('hidden');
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

/* BUG 6 (2026-11-29): klik Masuk dulu tanpa umpan balik apa pun selama
 * gas-proxy/GAS memvalidasi (cold-start bisa belasan detik) — tombol tidak
 * di-disable, tidak ada spinner, dan fetch tanpa timeout sehingga bila
 * jaringan macet tidak ada error yang pernah muncul. Sekarang: tombol
 * di-disable + spinner "Memeriksa..." sejak klik pertama, klik ganda
 * dicegah, timeout 30 detik, dan error jaringan/timeout dibedakan dari
 * kredensial salah. TIDAK mengubah logika sesi/hash: pesan kredensial
 * tetap umum (tidak membedakan username/password salah), dan gate
 * flash-fix (view-loading / showLogin / showApp) tidak disentuh. */
const LOGIN_TIMEOUT_MS = 30000;
let _loginInFlight = false;

async function handleLoginSubmit(event) {
    event.preventDefault();
    if (_loginInFlight) return;
    const errEl = document.getElementById('login-error');
    errEl.classList.add('hidden');
    const btn = document.getElementById('login-submit-btn');
    const username = document.getElementById('login-username').value.trim();
    const password = document.getElementById('login-password').value;
    _loginInFlight = true;
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="btn-spinner" aria-hidden="true"></span> Memeriksa...'; }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS);
        let res;
        try {
            res = await fetch('/api/gas-proxy', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'login', username, password }),
                signal: controller.signal
            }).then(r => r.json());
        } catch (fetchErr) {
            /* Jaringan putus / timeout: BUKAN kredensial salah. */
            errEl.textContent = (fetchErr && fetchErr.name === 'AbortError')
                ? 'Login terlalu lama (waktu habis). Periksa koneksi lalu coba lagi.'
                : 'Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.';
            errEl.classList.remove('hidden');
            document.getElementById('login-password').value = '';
            return;
        } finally {
            clearTimeout(timer);
        }
        if (!res || !res.success || !res.session_token) {
            /* Pesan selalu umum — jangan bedakan username salah / password salah. */
            errEl.textContent = 'Username atau password salah.';
            errEl.classList.remove('hidden');
            document.getElementById('login-password').value = '';
            return;
        }
        try { sessionStorage.setItem(SESSION_KEY, res.session_token); } catch (e) {}
        showApp(res.username);
    } finally {
        _loginInFlight = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Masuk'; }
    }
}

async function handleLogout() {
    const token = getSessionToken();
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
    if (token) {
        fetch('/api/gas-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'logout', session_token: token })
        }).catch(() => {});
    }
    showLogin();
}
