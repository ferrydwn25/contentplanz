const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const web = path.join(__dirname, '..');

test('root index.html adalah homepage publik, bukan login', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  assert.match(html, /Sign in to the dashboard/);
  assert.match(html, /How the TikTok integration works/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);
  assert.doesNotMatch(html, /id="login-form"/);
});

test('pengguna login diarahkan dari homepage ke dashboard', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  assert.match(html, /contentplanz_auth_session/);
  assert.match(html, /location\.replace\('\/dashboard'\)/);
});

test('dashboard.html memuat form login dan aplikasi', () => {
  const html = fs.readFileSync(path.join(web, 'dashboard.html'), 'utf8');
  assert.match(html, /id="login-form"/);
  assert.match(html, /id="sidebar"/);
});
