/**
 * Fungsi yang dipulihkan verbatim dari GAS v17 (ter-deploy
 * 8 Des 2026 11:12 WIB), dibaca 12 Des 2026 dari histori proyek.
 * Sumber: BleamFeatures.gs v17 (506 baris, 24 fungsi).
 * Fungsi-fungsi ini dipanggil router HEAD tapi tidak terdefinisi
 * di salinan editor HEAD mana pun.
 */

/* BleamFeatures.gs v17 baris 113-122 */
function getBrandContext(brandName) {
  var rows = DB_getAll(SHEET_NAMES.brandContext);
  var row = rows.filter(function (r) { return String(r.brand_name) === String(brandName); })[0];
  if (!row) return null;
  var parsed = {};
  try { parsed = JSON.parse(row.context_json || '{}'); } catch (e) { parsed = {}; }
  parsed.brand_name = row.brand_name;
  parsed.updated_at = row.updated_at;
  return parsed;
}

/* BleamFeatures.gs v17 baris 124-140 */
function saveBrandContext(brandName, context) {
  try {
    var payload = {
      brand_name: brandName,
      context_json: JSON.stringify(context || {}),
      updated_at: new Date().toISOString()
    };
    var existing = DB_getById(SHEET_NAMES.brandContext, brandName, 'brand_name');
    var res = existing
      ? DB_update(SHEET_NAMES.brandContext, brandName, 'brand_name', payload)
      : DB_add(SHEET_NAMES.brandContext, payload);
    return res.success ? { success: true } : res;
  } catch (e) {
    return { success: false, error: 'Simpan konteks brand gagal: ' + e.message };
  }
}

/* BleamFeatures.gs v17 baris 142-149 */
function learnBrandStyle(brandName, sampleText) {
  /* Aslinya memanggil Claude untuk merangkum gaya brand dari contoh
   * tulisan, lalu menyimpannya lewat saveBrandContext. Belum ada
   * implementasi terverifikasi di draft ini — jujur gagal, bukan
   * diam-diam tidak menyimpan apa pun. */
  return { success: false, error: 'learnBrandStyle belum diimplementasikan di draft ini.' };
}

/* BleamFeatures.gs v17 baris 153-190 */
function generateAIContent(params) {
  params = params || {};
  var type = params.type || 'caption';
  var platform = params.platform || 'Instagram';
  var topic = params.topic || '';
  var brandName = params.brandName || '';
  var tone = params.tone || 'profesional';
  var brandContext = '';
  if (brandName) {
    var ctx = getBrandContext(brandName);
    if (ctx) {
      var parts = [];
      if (ctx.voice) parts.push('Voice: ' + ctx.voice);
      if (ctx.audience) parts.push('Audience: ' + ctx.audience);
      if (ctx.do) parts.push('Do: ' + ctx.do);
      if (ctx.dont) parts.push('Dont: ' + ctx.dont);
      if (ctx.examples) parts.push('Contoh: ' + ctx.examples);
      brandContext = parts.join('\n');
    }
  }
  var context = brandContext ? '\n\nKonteks brand:\n' + brandContext : '';
  var prompts = {
    caption: 'Buat caption ' + platform + ' yang menarik tentang "' + topic + '" dengan tone ' + tone + '.' + context,
    hook: 'Buat 5 hook pembuka untuk konten ' + platform + ' tentang "' + topic + '".' + context,
    script: 'Buat script video pendek ' + platform + ' tentang "' + topic + '" dengan tone ' + tone + '.' + context,
    idea: 'Berikan 5 ide konten ' + platform + ' tentang "' + topic + '".' + context,
    hashtag: 'Berikan 20 hashtag relevan untuk konten ' + platform + ' tentang "' + topic + '".' + context
  };
  var prompt = prompts[type] || prompts.caption;
  var result = callGemini(prompt);
  if (result && result.success) {
    return { success: true, content: result.text, type: type, platform: platform };
  }
  return { success: false, error: (result && result.error) || 'Gagal generate konten AI.' };
}

/* BleamFeatures.gs v17 baris 271-292 */
function publishContent(contentId, platform) {
  var content = DB_getById(SHEET_NAMES.contents, contentId, 'content_id');
  if (!content) return { success: false, error: 'Konten tidak ditemukan.' };
  var brand = content.brand_name;
  var accountId = (platform === 'TikTok') ? content.tiktok_account_id
    : (platform === 'YouTube') ? content.youtube_account_id
    : content.instagram_account_id;
  if (platform === 'Instagram' || platform === 'Meta' || platform === 'Threads') {
    return publishToMeta_(content, brand, accountId);
  }
  if (platform === 'YouTube') {
    return publishToYouTube_(content, brand, content.youtube_conn_id || accountId);
  }
  if (platform === 'TikTok') {
    return { success: false, simulated: true, error: 'Publikasi TikTok via GAS belum diimplementasikan di draft ini — konten TIDAK ditandai Published. Implementasikan upload video TikTok (init upload + publish) dan uji sebelum dipakai.' };
  }
  return { success: false, simulated: true, error: 'Platform ' + platform + ' belum didukung publishContent di draft ini — konten TIDAK ditandai Published.' };
}

/* BleamFeatures.gs v17 baris 456-461 */
function getUnifiedInbox(brandName) {
  var all = DB_getAll(SHEET_NAMES.inbox);
  return brandName
    ? all.filter(function (m) { return String(m.brand_name) === String(brandName); })
    : all;
}

/* BleamFeatures.gs v17 baris 468-472 */
function getNotifications(brandName) {
  /* Kolom live NOTIFICATIONS (notif_id, date, message, is_read) tidak
   * punya brand_name, jadi tidak bisa disaring per brand. */
  return DB_getAll(SHEET_NAMES.notifications);
}

/* BleamFeatures.gs v17 baris 491-493 */
function getCampaigns() {
  return DB_getAll(SHEET_NAMES.campaigns);
}

/* BleamFeatures.gs v17 baris 495-506 */
function saveCampaign(campaign) {
  if (!campaign) return { success: false, error: 'Data campaign kosong.' };
  if (!campaign.campaign_id) {
    campaign.campaign_id = 'CMP-' + Date.now();
    campaign.created_at = new Date().toISOString();
    var added = DB_add(SHEET_NAMES.campaigns, campaign);
    return added.success ? { success: true, campaign_id: campaign.campaign_id } : added;
  }
  return DB_getById(SHEET_NAMES.campaigns, campaign.campaign_id, 'campaign_id')
    ? (DB_update(SHEET_NAMES.campaigns, campaign.campaign_id, 'campaign_id', campaign).success ? { success: true, campaign_id: campaign.campaign_id } : { success: false, error: 'Campaign tidak ditemukan.' })
    : { success: false, error: 'Campaign tidak ditemukan.' };
}
