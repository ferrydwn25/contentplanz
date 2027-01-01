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

test('homepage adalah landing page dengan screenshot fitur', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  for (const img of ['calendar', 'composer', 'analytics', 'automation', 'aiassistant']) {
    assert.match(html, new RegExp('/img/landing/' + img + '\\.webp'));
    assert.ok(fs.existsSync(path.join(web, 'img', 'landing', img + '.webp')), img + '.webp ada');
  }
  assert.match(html, /sample data/);
});

test('homepage pricing jujur: gratis beta, Pro coming soon tanpa harga berbayar', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  assert.match(html, /id="pricing"/);
  assert.match(html, /Free during beta/);
  assert.match(html, /Coming soon/);
  assert.doesNotMatch(html, /\$\s?[1-9]/); // tidak invent harga berbayar
  assert.match(html, /id="faq"/);
  assert.match(html, /id="how"/);
  assert.match(html, /Request access/);
});

test('transparansi integrasi semua platform + batasan jujur', () => {
  const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
  for (const s of ['video.publish','youtube.upload','yt-analytics.readonly',
    'instagram_content_publish','pages_show_list','threads_content_publish','threads_manage_insights']) {
    assert.ok(html.includes(s), 'scope ' + s);
  }
  assert.match(html, /pending TikTok's Content Posting API audit/);
  assert.match(html, /linked to a Facebook Page/);
  assert.match(html, /does not offer direct messages/);
  assert.match(html, /reconnect the channel/);
});

test('halaman data-deletion ada dan terlink di footer semua halaman publik', () => {
  const dd = fs.readFileSync(path.join(web, 'data-deletion.html'), 'utf8');
  assert.match(dd, /Data Deletion Request/);
  assert.match(dd, /ferrydwn25@gmail\.com/);
  assert.match(dd, /30 days/);
  for (const f of ['index.html','about.html','privacy.html','terms.html','data-deletion.html']) {
    assert.match(fs.readFileSync(path.join(web, f), 'utf8'), /href="\/data-deletion"/, f);
  }
});
