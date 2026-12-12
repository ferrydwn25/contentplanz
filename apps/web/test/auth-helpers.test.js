// Tes helper murni frontend Fase 3 migrasi (12 Des 2026):
// parsing hash undangan/reset Supabase Auth, kedaluwarsa sesi,
// normalisasi boolean/null/jsonb Postgres, dan penggabungan apiUrl.
// Tanpa DOM, tanpa panggilan live: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');

const { parseAuthHash, isSessionExpired } = require('../js/auth.js');
const { apiUrl, isTruthyDb, asIdArray, asJsonObject, CONTENTPLANZ_CONFIG } = require('../js/config.js');

/* ---------- parseAuthHash ---------- */

test('hash undangan terbaca lengkap', () => {
    const r = parseAuthHash('#access_token=tok123&expires_in=3600&refresh_token=ref456&type=invite');
    assert.equal(r.type, 'invite');
    assert.equal(r.accessToken, 'tok123');
    assert.equal(r.refreshToken, 'ref456');
    assert.equal(r.expiresIn, 3600);
    assert.equal(r.error, '');
});

test('hash recovery terbaca', () => {
    const r = parseAuthHash('#access_token=abc&type=recovery');
    assert.equal(r.type, 'recovery');
    assert.equal(r.accessToken, 'abc');
});

test('hash error kedaluwarsa terbaca', () => {
    const r = parseAuthHash('#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired');
    assert.equal(r.error, 'access_denied');
    assert.match(r.errorDescription, /invalid or has expired/);
    assert.equal(r.accessToken, '');
});

test('hash kosong / bukan hash auth -> null', () => {
    assert.equal(parseAuthHash(''), null);
    assert.equal(parseAuthHash('#'), null);
    assert.equal(parseAuthHash(null), null);
    assert.equal(parseAuthHash('#section-2'), null);
});

/* ---------- isSessionExpired ---------- */

const NOW = 1_800_000_000_000; // ms tetap supaya deterministik
const session = (expSec) => ({ access_token: 'x', refresh_token: 'y', expires_at: expSec });

test('sesi segar tidak kedaluwarsa', () => {
    assert.equal(isSessionExpired(session(NOW / 1000 + 3600), NOW), false);
});

test('sesi lewat waktu kedaluwarsa', () => {
    assert.equal(isSessionExpired(session(NOW / 1000 - 10), NOW), true);
});

test('sesi dalam jendela skew 60 detik dianggap kedaluwarsa (refresh duluan)', () => {
    assert.equal(isSessionExpired(session(NOW / 1000 + 30), NOW), true);
    assert.equal(isSessionExpired(session(NOW / 1000 + 120), NOW), false);
});

test('sesi rusak/kosong kedaluwarsa', () => {
    assert.equal(isSessionExpired(null, NOW), true);
    assert.equal(isSessionExpired({}, NOW), true);
    assert.equal(isSessionExpired({ access_token: 'x' }, NOW), true);
    assert.equal(isSessionExpired(session('bukan-angka'), NOW), true);
    assert.equal(isSessionExpired(session(0), NOW), true);
});

/* ---------- isTruthyDb ---------- */

test('boolean Postgres asli', () => {
    assert.equal(isTruthyDb(true), true);
    assert.equal(isTruthyDb(false), false);
});

test('string Sheets lama tetap terbaca', () => {
    assert.equal(isTruthyDb('TRUE'), true);
    assert.equal(isTruthyDb('true'), true);
    assert.equal(isTruthyDb(' FALSE '), false);
    assert.equal(isTruthyDb('1'), true);
    assert.equal(isTruthyDb('0'), false);
    assert.equal(isTruthyDb(1), true);
    assert.equal(isTruthyDb(0), false);
});

test('null/kosong -> false', () => {
    assert.equal(isTruthyDb(null), false);
    assert.equal(isTruthyDb(undefined), false);
    assert.equal(isTruthyDb(''), false);
});

/* ---------- asIdArray / asJsonObject ---------- */

test('asIdArray: jsonb array asli', () => {
    assert.deepEqual(asIdArray(['a', 'b']), ['a', 'b']);
    assert.deepEqual(asIdArray([1, 2]), ['1', '2']);
    assert.deepEqual(asIdArray([]), []);
});

test('asIdArray: string JSON lama + nilai rusak', () => {
    assert.deepEqual(asIdArray('["x","y"]'), ['x', 'y']);
    assert.deepEqual(asIdArray(''), []);
    assert.deepEqual(asIdArray(null), []);
    assert.deepEqual(asIdArray('bukan json'), []);
    assert.deepEqual(asIdArray('{"a":1}'), []);
});

test('asJsonObject: objek jsonb, string JSON, rusak', () => {
    assert.deepEqual(asJsonObject({ Edukasi: 'x' }), { Edukasi: 'x' });
    assert.deepEqual(asJsonObject('{"Edukasi":"x"}'), { Edukasi: 'x' });
    assert.deepEqual(asJsonObject(null), {});
    assert.deepEqual(asJsonObject(''), {});
    assert.deepEqual(asJsonObject('rusak'), {});
    assert.deepEqual(asJsonObject('[1,2]'), {});
});

/* ---------- apiUrl + config ---------- */

test('apiUrl menggabung basis default /api', () => {
    assert.equal(apiUrl('/publish'), '/api/publish');
    assert.equal(apiUrl('publish'), '/api/publish');
    assert.equal(apiUrl('/gas-proxy?api=bootstrap'), '/api/gas-proxy?api=bootstrap');
});

test('config: publishable key placeholder kosong, bukan key asli', () => {
    assert.equal(CONTENTPLANZ_CONFIG.apiBase, '/api');
    assert.equal(CONTENTPLANZ_CONFIG.supabasePublishableKey, '');
    assert.match(CONTENTPLANZ_CONFIG.supabaseUrl, /^https:\/\//);
});
