/**
 * AI ContentPlanz — port AiAgent.gs (Planz AI: ai_chat, ai_improve,
 * riwayat percakapan, kuota), generateAIContent v17
 * (generate_ai_content), generateAICaptionDraft (ai_caption),
 * generateBatchFromPillars (generate_batch), learn_brand_style
 * (Fase 6: pola gaya dari caption brand di Supabase; stub v17
 * diganti implementasi nyata), inboxAiDraft Inbox.gs
 * (inbox_ai_draft) ke Worker + Supabase.
 *
 * Gemini: env GEMINI_API_KEY (wajib; kosong = error jelas, tidak ada
 * fallback template yang berpura-pura hasil AI), env GEMINI_MODEL
 * (default gemini-3.5-flash, nilai live GAS). Endpoint sama seperti
 * AiAgent: generativelanguage.googleapis.com/v1beta/models/<model>
 * :generateContent; key dikirim via header x-goog-api-key (bukan
 * query string supaya tidak bocor ke log URL — deviasi kecil dari
 * GAS yang memakai ?key=).
 *
 * Kuota: 60 request / jendela rolling 24 jam per pengguna, dipakai
 * bersama ai_chat + ai_improve + inbox_ai_draft (tabel ai_quota,
 * PK username). generate_ai_content/ai_caption/generate_batch tidak
 * memakai kuota (sama seperti GAS). Username diambil server-side
 * dari JWT Supabase (ctx.user), bukan dari body. Deviasi: key
 * Gemini kosong dicek SEBELUM kuota dipotong, supaya salah
 * konfigurasi server tidak membakar kuota pengguna; kegagalan
 * Gemini setelah kuota dipotong tetap memotong (semantik GAS).
 *
 * Percakapan: ai_conversations + ai_messages (tool_data jsonb;
 * pesan tanpa tool = NULL, bukan '' seperti Sheets).
 */
import { fail, fetchWithTimeout, jakartaParts, newId, normalizeTime, pick } from "../lib/util.js";
import { eq } from "../lib/supabase.js";

export const AI_QUOTA_LIMIT = 60;
const AI_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";

/* ------------------------------ identitas ------------------------------ */

/** Username pemilik request dari JWT; body tidak dipercaya. */
export function usernameFromCtx(ctx, body = {}) {
  const user = (ctx && ctx.user) || null;
  if (user) {
    return String(
      user.email ||
        (user.user_metadata && user.user_metadata.username) ||
        user.id ||
        ""
    );
  }
  if (ctx && ctx.authType === "server") {
    return String(body.username || "server");
  }
  return "";
}

/* ------------------------------ Gemini ------------------------------ */

export function geminiKeyError(env) {
  if (!env || !env.GEMINI_API_KEY) {
    return "AI belum tersedia — GEMINI_API_KEY belum diisi di env Worker.";
  }
  return null;
}

/** Satu-satunya jalur Gemini. Melempar Error jelas bila gagal. */
export async function callGemini(env, prompt) {
  const keyErr = geminiKeyError(env);
  if (keyErr) throw new Error(keyErr);
  const model = String(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
  const res = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.7 },
      }),
    },
    30000
  );
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg =
      (data && data.error && data.error.message) || `HTTP ${res.status}`;
    throw new Error(`Gemini gagal (${model}): ${String(msg).slice(0, 200)}`);
  }
  const parts =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts;
  const text = Array.isArray(parts)
    ? parts.map((p) => p.text || "").join("")
    : "";
  if (!text) throw new Error("Gemini tidak mengembalikan teks jawaban.");
  return text;
}

function parseJsonReply(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    /* cari substring JSON */
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.substring(start, end + 1));
  } catch {
    return null;
  }
}

/* ------------------------------ kuota ------------------------------ */

/** Cek + catat 1 pemakaian (rolling 24 jam). Port AiAgent.gs. */
export async function checkAndConsumeQuota(db, username) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const row = await db.selectOne("ai_quota", `username=${eq(username)}`);
  if (!row) {
    await db.upsert(
      "ai_quota",
      [{ username, window_start: nowIso, request_count: 1, updated_at: nowIso }],
      "username",
      { returning: false }
    );
    return { allowed: true, used: 1, remaining: AI_QUOTA_LIMIT - 1, limit: AI_QUOTA_LIMIT };
  }
  const start = new Date(row.window_start).getTime();
  if (Number.isNaN(start) || now - start >= AI_QUOTA_WINDOW_MS) {
    await db.update("ai_quota", `username=${eq(username)}`, {
      window_start: nowIso,
      request_count: 1,
      updated_at: nowIso,
    });
    return { allowed: true, used: 1, remaining: AI_QUOTA_LIMIT - 1, limit: AI_QUOTA_LIMIT };
  }
  const used = Number(row.request_count || 0);
  if (used >= AI_QUOTA_LIMIT) {
    return { allowed: false, used, remaining: 0, limit: AI_QUOTA_LIMIT };
  }
  await db.update("ai_quota", `username=${eq(username)}`, {
    request_count: used + 1,
    updated_at: nowIso,
  });
  return {
    allowed: true,
    used: used + 1,
    remaining: AI_QUOTA_LIMIT - (used + 1),
    limit: AI_QUOTA_LIMIT,
  };
}

export async function quotaStatus(db, username) {
  const row = await db
    .selectOne("ai_quota", `username=${eq(username)}`)
    .catch(() => null);
  if (!row) return { used: 0, remaining: AI_QUOTA_LIMIT, limit: AI_QUOTA_LIMIT };
  const start = new Date(row.window_start).getTime();
  if (Number.isNaN(start) || Date.now() - start >= AI_QUOTA_WINDOW_MS) {
    return { used: 0, remaining: AI_QUOTA_LIMIT, limit: AI_QUOTA_LIMIT };
  }
  const used = Number(row.request_count || 0);
  return { used, remaining: Math.max(0, AI_QUOTA_LIMIT - used), limit: AI_QUOTA_LIMIT };
}

const QUOTA_EXHAUSTED =
  "Kuota Planz AI habis (60 request per 24 jam). Coba lagi besok.";

/* --------------------------- konteks brand --------------------------- */

/**
 * Baris brand_context digabung context_json (kolom terstruktur
 * menang bila terisi; context_json membawa voice/audience/do/dont/
 * examples gaya v17). null bila brand tidak dikenal.
 */
export async function getBrandContext(db, brandName) {
  if (!brandName) return null;
  const row = await db
    .selectOne("brand_context", `brand_name=${eq(brandName)}`)
    .catch(() => null);
  if (!row) return null;
  const ctxJson =
    row.context_json && typeof row.context_json === "object"
      ? row.context_json
      : {};
  return { ...ctxJson, ...row, context_json: ctxJson };
}

/** Ringkasan Brand DNA + rencana 14 hari + analitik untuk prompt. */
export async function buildAiContext(db, brand) {
  const parts = [];
  try {
    const ctx = brand ? await getBrandContext(db, brand) : null;
    if (ctx) {
      parts.push(
        `BRAND DNA — brand: ${ctx.brand_name || brand}` +
          `; niche: ${ctx.niche || "-"}` +
          `; audiens: ${ctx.target_audience || ctx.audience || "-"}` +
          `; tone: ${ctx.tone_of_voice || ctx.voice || "-"}` +
          `; hook/produk: ${ctx.product_or_core_hook || "-"}` +
          `; guidelines: ${ctx.guidelines || ctx.do || "-"}` +
          `; gaya narasi: ${ctx.narrative_style || "-"}` +
          `; rumus hook: ${ctx.hook_formulas || "-"}` +
          `; pola yang dipelajari: ${ctx.learned_patterns || "-"}`
      );
    } else {
      parts.push(
        `BRAND DNA — belum ada data Brand DNA untuk brand "${brand || "ALL"}".`
      );
    }
  } catch {
    /* konteks best-effort */
  }
  try {
    const today = jakartaParts().date;
    const in14 = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    const filters = [
      "select=brand_name,platform,content_title,content_status,scheduled_date,scheduled_time",
      `scheduled_date=gte.${today}`,
      `scheduled_date=lte.${in14}`,
      "order=scheduled_date.asc,scheduled_time.asc",
      "limit=100",
    ];
    if (brand) filters.push(`brand_name=${eq(brand)}`);
    const contents = (await db.select("contents", filters.join("&"))) || [];
    const upcoming = contents.map(
      (c) =>
        `${c.scheduled_date || ""} ${c.scheduled_time || ""} [${c.platform || ""}] ` +
        `${c.content_title || "(tanpa judul)"} — ${c.content_status || ""}`
    );
    parts.push(
      `RENCANA 14 HARI KE DEPAN (${upcoming.length} post):\n` +
        (upcoming.slice(0, 15).join("\n") || "(belum ada post terjadwal)")
    );
  } catch {
    /* best-effort */
  }
  try {
    const filters = ["select=views,likes,comments,shares", "limit=1000"];
    if (brand) filters.push(`brand_name=${eq(brand)}`);
    const metrics = (await db.select("content_metrics", filters.join("&"))) || [];
    if (metrics.length) {
      const sum = (k) => metrics.reduce((a, m) => a + (Number(m[k]) || 0), 0);
      const views = sum("views");
      const likes = sum("likes");
      const comments = sum("comments");
      const shares = sum("shares");
      const er = views > 0 ? (((likes + comments + shares) / views) * 100).toFixed(2) : "0.00";
      parts.push(
        `ANALITIK — total views: ${views}; likes: ${likes}; komentar: ${comments}; ` +
          `shares: ${shares}; engagement rate: ${er}%.`
      );
    }
  } catch {
    /* best-effort */
  }
  return parts.join("\n\n");
}

/* ------------------------- generate_ai_content ------------------------- */

/** Port generateAIContent v17 (prompt caption/hook/script/idea/hashtag). */
async function generateAIContent(ctx, params) {
  const p = params || {};
  const type = p.type || "caption";
  const platform = p.platform || "Instagram";
  const topic = p.topic || "";
  const brandName = pick(p, "brandName", "brand_name", "brand") || "";
  const tone = p.tone || "profesional";
  let brandContext = "";
  if (brandName) {
    const bc = await getBrandContext(ctx.db, brandName);
    if (bc) {
      const parts = [];
      const voice = bc.voice || bc.tone_of_voice;
      const audience = bc.audience || bc.target_audience;
      const doList = bc.do || bc.guidelines;
      if (voice) parts.push("Voice: " + voice);
      if (audience) parts.push("Audience: " + audience);
      if (doList) parts.push("Do: " + doList);
      if (bc.dont) parts.push("Dont: " + bc.dont);
      if (bc.examples) parts.push("Contoh: " + bc.examples);
      if (bc.niche) parts.push("Niche: " + bc.niche);
      brandContext = parts.join("\n");
    }
  }
  const context = brandContext ? "\n\nKonteks brand:\n" + brandContext : "";
  const prompts = {
    caption: `Buat caption ${platform} yang menarik tentang "${topic}" dengan tone ${tone}.${context}`,
    hook: `Buat 5 hook pembuka untuk konten ${platform} tentang "${topic}".${context}`,
    script: `Buat script video pendek ${platform} tentang "${topic}" dengan tone ${tone}.${context}`,
    idea: `Berikan 5 ide konten ${platform} tentang "${topic}".${context}`,
    hashtag: `Berikan 20 hashtag relevan untuk konten ${platform} tentang "${topic}".${context}`,
  };
  const text = await callGemini(ctx.env, prompts[type] || prompts.caption);
  return { success: true, content: text, type, platform };
}

/* ------------------------------ ai_chat ------------------------------ */

async function aiChat(ctx, body) {
  const username = usernameFromCtx(ctx, body);
  if (!username) return fail("Sesi tidak valid. Silakan login lagi.");
  const message = String(body.message || "").trim();
  if (!message) return fail("Pesan tidak boleh kosong.");
  if (message.length > 4000) {
    return fail("Pesan terlalu panjang (maks. 4000 karakter).");
  }
  const keyErr = geminiKeyError(ctx.env);
  if (keyErr) return fail(keyErr);
  const brand = String(pick(body, "brand", "brand_name", "brandName") || "").trim();
  const conversationId =
    String(pick(body, "conversationId", "conversation_id") || "").trim() || newId();

  const quota = await checkAndConsumeQuota(ctx.db, username);
  if (!quota.allowed) return { success: false, error: QUOTA_EXHAUSTED, quota };

  const nowIso = new Date().toISOString();
  let conv = await ctx.db
    .selectOne("ai_conversations", `conversation_id=${eq(conversationId)}`)
    .catch(() => null);
  if (conv && String(conv.username) !== String(username)) {
    return { success: false, error: "Percakapan ini milik pengguna lain.", quota };
  }
  if (!conv) {
    const title = message.length > 60 ? message.substring(0, 60) + "…" : message;
    await ctx.db.insert(
      "ai_conversations",
      [
        {
          conversation_id: conversationId,
          username,
          brand_name: brand || null,
          title,
          created_at: nowIso,
          updated_at: nowIso,
        },
      ],
      { returning: false }
    );
    conv = { conversation_id: conversationId, username };
  }
  // Pesan pengguna disimpan sebelum Gemini dipanggil (frontend
  // mengandalkan ini saat balasan gagal).
  await ctx.db.insert(
    "ai_messages",
    [
      {
        message_id: newId(),
        conversation_id: conversationId,
        role: "user",
        content: message,
        tool: null,
        tool_data: null,
        created_at: nowIso,
      },
    ],
    { returning: false }
  );

  const historyRows =
    (await ctx.db
      .select(
        "ai_messages",
        `select=role,content&conversation_id=${eq(conversationId)}` +
          "&order=created_at.asc&limit=50"
      )
      .catch(() => [])) || [];
  const historyLines = historyRows
    .slice(-8)
    .map(
      (m) =>
        `${m.role === "user" ? "Pengguna" : "Planz AI"}: ` +
        String(m.content || "").substring(0, 800)
    );

  const context = await buildAiContext(ctx.db, brand);
  const prompt =
    "Kamu adalah Planz AI, asisten konten di dalam aplikasi ContentPlanz. " +
    `Jawab dalam Bahasa Indonesia yang natural dan ringkas. Brand aktif: ${brand || "semua brand"}.\n\n` +
    "KONTEKS DATA PENGGUNA (pakai angka/fakta ini bila relevan; jangan mengarang angka lain):\n" +
    context +
    "\n\nRIWAYAT PERCAKAPAN:\n" +
    (historyLines.join("\n") || "(percakapan baru)") +
    "\n\nPESAN TERBARU PENGGUNA: " +
    message +
    "\n\nTUGAS: jawab pesan di atas, dan tentukan SATU tool yang paling cocok:\n" +
    '- "draft_post": pengguna minta dibuatkan draf postingan. Isi "draft": {title, caption, platform (Instagram/TikTok/YouTube/Threads/Facebook), pillar}.\n' +
    '- "content_ideas": pengguna minta ide konten. Isi "ideas": array 5-8 string judul/ide.\n' +
    '- "write_caption": pengguna minta caption. Tulis caption lengkap di "reply".\n' +
    '- "write_script": pengguna minta skrip/naskah video. Tulis skrip lengkap di "reply".\n' +
    '- "find_reference": pengguna minta referensi/tren contoh. Isi "query": kata kunci pencarian (Bahasa Indonesia/Inggris, singkat). Balasan "reply" menjelaskan apa yang akan dicari.\n' +
    '- "explain_analytics": pengguna minta penjelasan analitik. Jelaskan angka di KONTEKS DATA di "reply" dengan bahasa sederhana + 2-3 saran konkret.\n' +
    '- "content_plan": pengguna minta content plan. Isi "plan": array 7 item {day, platform, title, caption_hint}.\n' +
    '- null: obrolan biasa / pertanyaan lain. Jawab langsung di "reply".\n' +
    "ATURAN: jawab HANYA dengan satu objek JSON valid, tanpa teks di luar JSON, dengan kunci: " +
    '{"reply": "...", "tool": null | "draft_post" | "content_ideas" | "write_caption" | "write_script" | "find_reference" | "explain_analytics" | "content_plan", ' +
    '"draft": null | {...}, "ideas": null | [...], "query": null | "...", "plan": null | [...]}.' +
    "Jangan mengarang angka performa, tanggal posting, atau akun referensi spesifik.";

  let raw;
  try {
    raw = await callGemini(ctx.env, prompt);
  } catch (err) {
    return { success: false, error: err.message, quota, conversationId };
  }
  const parsed = parseJsonReply(raw);
  const reply = parsed && parsed.reply ? String(parsed.reply) : raw;
  let tool = parsed && parsed.tool ? String(parsed.tool) : null;
  const allowedTools = [
    "draft_post",
    "content_ideas",
    "write_caption",
    "write_script",
    "find_reference",
    "explain_analytics",
    "content_plan",
  ];
  if (!allowedTools.includes(tool)) tool = null;
  const toolData = {};
  if (tool === "draft_post" && parsed.draft) toolData.draft = parsed.draft;
  if (tool === "content_ideas" && parsed.ideas) toolData.ideas = parsed.ideas;
  if (tool === "find_reference" && parsed.query) toolData.query = parsed.query;
  if (tool === "content_plan" && parsed.plan) toolData.plan = parsed.plan;

  await ctx.db.insert(
    "ai_messages",
    [
      {
        message_id: newId(),
        conversation_id: conversationId,
        role: "assistant",
        content: reply,
        tool: tool || null,
        tool_data: Object.keys(toolData).length ? toolData : null,
        created_at: new Date().toISOString(),
      },
    ],
    { returning: false }
  );
  await ctx.db
    .update("ai_conversations", `conversation_id=${eq(conversationId)}`, {
      updated_at: new Date().toISOString(),
    })
    .catch(() => {});

  const out = { success: true, conversationId, reply, tool, quota };
  if (toolData.draft) out.draft = toolData.draft;
  if (toolData.ideas) out.ideas = toolData.ideas;
  if (toolData.query) out.query = toolData.query;
  if (toolData.plan) out.plan = toolData.plan;
  return out;
}

/* ----------------------------- ai_improve ----------------------------- */

async function aiImprove(ctx, body) {
  const username = usernameFromCtx(ctx, body);
  if (!username) return fail("Sesi tidak valid. Silakan login lagi.");
  const text = String(body.text || "").trim();
  if (!text) return fail("Teks caption masih kosong.");
  if (text.length > 4000) return fail("Teks terlalu panjang (maks. 4000 karakter).");
  const keyErr = geminiKeyError(ctx.env);
  if (keyErr) return fail(keyErr);
  const mode = String(body.mode || "engaging");
  const custom = String(
    pick(body, "customInstruction", "custom_instruction") || ""
  ).trim();
  const brand = String(pick(body, "brand", "brand_name", "brandName") || "").trim();

  const quota = await checkAndConsumeQuota(ctx.db, username);
  if (!quota.allowed) return { success: false, error: QUOTA_EXHAUSTED, quota };

  const modeInstr = {
    shorter: "Buat lebih singkat dan padat, tanpa menghilangkan pesan utama.",
    longer: "Buat lebih panjang dan kaya detail, tetap enak dibaca.",
    formal: "Buat lebih formal dan profesional.",
    casual: "Buat lebih santai dan akrab, seperti ngobrol dengan teman.",
    engaging: "Buat lebih menarik dan memancing interaksi (pertanyaan/ajakan).",
    custom: custom
      ? "Ikuti instruksi ini: " + custom
      : "Perbaiki tulisan ini agar lebih baik.",
  };
  const instruction = modeInstr[mode] || modeInstr.engaging;
  let dnaLine = "";
  if (brand) {
    const bc = await getBrandContext(ctx.db, brand).catch(() => null);
    if (bc) {
      dnaLine =
        ` Tone brand: ${bc.tone_of_voice || bc.voice || "-"}.` +
        ` Audiens: ${bc.target_audience || bc.audience || "-"}.`;
    }
  }
  const prompt =
    "Kamu membantu menulis caption media sosial dalam Bahasa Indonesia." +
    dnaLine +
    " " +
    instruction +
    "\n\nTeks asli:\n" +
    text +
    "\n\nJawab HANYA dengan teks hasil perbaikan, tanpa penjelasan tambahan, tanpa tanda kutip pembungkus.";
  try {
    const improved = await callGemini(ctx.env, prompt);
    return { success: true, text: improved.trim(), quota };
  } catch (err) {
    return { success: false, error: err.message, quota };
  }
}

/* -------------------------- riwayat percakapan -------------------------- */

async function ownConversation(ctx, body) {
  const username = usernameFromCtx(ctx, body);
  if (!username) return { error: "Sesi tidak valid. Silakan login lagi." };
  const conversationId = String(
    pick(body, "conversationId", "conversation_id") || ""
  ).trim();
  if (!conversationId) return { error: "conversationId wajib diisi." };
  const conv = await ctx.db
    .selectOne("ai_conversations", `conversation_id=${eq(conversationId)}`)
    .catch(() => null);
  if (!conv) return { error: "Percakapan tidak ditemukan." };
  if (String(conv.username) !== String(username)) {
    return { error: "Percakapan ini milik pengguna lain." };
  }
  return { username, conversationId, conv };
}

/* ---------------------------- generate_batch ---------------------------- */

function slotDayOn(slot, dayKey) {
  const v = slot[dayKey];
  if (v === true) return true;
  return String(v).toUpperCase() === "TRUE";
}

function slotIsActive(slot) {
  const v = slot.is_active;
  if (v === true) return true;
  if (v === false || v === null || v === undefined || v === "") return false;
  return String(v).toUpperCase() !== "FALSE";
}

/**
 * Port generateBatchFromPillars GAS: slot aktif brand + konten
 * existing menentukan tanggal/jam bebas (mulai hari ini Asia/Jakarta,
 * maks 60 hari ke depan), sisipkan baris Planned, kembalikan
 * {success, count, data:{suggestions}}. Judul/caption template dari
 * pillar + niche Brand DNA (bukan Gemini — sama seperti GAS).
 * Deviasi: insert satu batch (GAS insert per baris; kegagalan di
 * tengah meninggalkan batch separuh) dan count dibatasi 100.
 */
async function generateBatch(ctx, body) {
  const brandName = String(pick(body, "brandName", "brand_name", "brand") || "").trim();
  if (!brandName) return fail("brandName wajib diisi.");
  const platform = String(body.platform || "");
  const pillars = Array.isArray(body.pillars) && body.pillars.length
    ? body.pillars
    : ["Edukasi"];
  const total = Math.min(100, Math.max(1, Number(body.count) || 5));

  const bc = await getBrandContext(ctx.db, brandName).catch(() => null);
  const slots = (
    (await ctx.db.select(
      "schedule_slots",
      `brand_name=${eq(brandName)}&order=time_slot.asc`
    )) || []
  ).filter(slotIsActive);

  const occupied = new Set();
  const contents =
    (await ctx.db.select(
      "contents",
      "select=scheduled_date,scheduled_time,content_status" +
        `&brand_name=${eq(brandName)}&scheduled_date=not.is.null&limit=2000`
    )) || [];
  for (const c of contents) {
    if (String(c.content_status || "") === "Cancelled") continue;
    occupied.add(
      `${String(c.scheduled_date || "").slice(0, 10)}|` +
        `${String(c.scheduled_time || "").slice(0, 5)}`
    );
  }

  const dayKeys = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const [y, mo, d] = jakartaParts().date.split("-").map(Number);
  const suggestions = [];
  let made = 0;
  for (let guard = 0; made < total && guard < 60; guard++) {
    const cursor = new Date(Date.UTC(y, mo - 1, d + guard));
    const dateStr = cursor.toISOString().slice(0, 10);
    const dk = dayKeys[cursor.getUTCDay()];
    const daySlots = slots.filter((s) => slotDayOn(s, dk));
    for (const slot of daySlots) {
      if (made >= total) break;
      const timeStr = normalizeTime(slot.time_slot);
      if (!timeStr || occupied.has(`${dateStr}|${timeStr}`)) continue;
      const pillar = String(pillars[made % pillars.length]);
      const title =
        (bc && bc.niche ? bc.niche + ": " : "") +
        pillar +
        " — " +
        (platform || "konten") +
        " #" +
        (made + 1);
      const caption =
        `Ide konten ${pillar} untuk ${brandName}: ${title}. ` +
        "Buka dengan hook 3 detik, sampaikan satu poin utama, tutup dengan ajakan interaksi.";
      const now = new Date().toISOString();
      suggestions.push({
        content_id: newId(),
        brand_name: brandName,
        account_id: null,
        platform: platform || null,
        campaign_id: null,
        content_title: title,
        content_description: caption,
        content_pillar: pillar,
        content_type: null,
        content_format: null,
        content_category: null,
        caption,
        hashtag: null,
        script: caption,
        content_reference: null,
        production_date: null,
        scheduled_date: dateStr,
        scheduled_time: timeStr,
        published_date: null,
        content_status: "Planned",
        priority: null,
        responsible_person: null,
        video_url: null,
        thumbnail_url: null,
        notes: null,
        created_at: now,
        updated_at: now,
      });
      occupied.add(`${dateStr}|${timeStr}`);
      made++;
    }
  }
  if (made === 0) {
    return fail(
      "Tidak ada slot aktif yang bebas untuk brand ini — tambah slot dulu."
    );
  }
  await ctx.db.insert("contents", suggestions, { returning: false });
  return { success: true, count: made, data: { suggestions } };
}

/* --------------------------- inbox_ai_draft --------------------------- */

/** Port inboxAiDraft Inbox.gs: draf balasan, kuota bersama Planz AI. */
async function inboxAiDraft(ctx, body) {
  const username = usernameFromCtx(ctx, body);
  if (!username) return fail("Sesi tidak valid. Silakan login lagi.");
  const msgId = String(pick(body, "msgId", "msg_id") || "").trim();
  if (!msgId) return fail("msgId wajib diisi.");
  const keyErr = geminiKeyError(ctx.env);
  if (keyErr) return fail(keyErr);

  const item = await ctx.db
    .selectOne("unified_inbox", `msg_id=${eq(msgId)}`)
    .catch(() => null);
  if (!item) return fail("Pesan tidak ditemukan.");

  const threadLines = [];
  if (item.parent_id) {
    const parent = await ctx.db
      .selectOne("unified_inbox", `msg_id=${eq(item.parent_id)}`)
      .catch(() => null);
    if (parent) {
      threadLines.push(
        `Komentar induk oleh ${parent.sender_username}: "${parent.comment_text}"`
      );
    }
  }
  threadLines.push(
    `Komentar oleh ${item.sender_username} di ${item.platform} ` +
      `(postingan: ${item.post_title || item.post_id || "-"}): "${item.comment_text}"`
  );
  if (item.reply_text) {
    threadLines.push(`Balasan kita sebelumnya: "${item.reply_text}"`);
  }
  const brand = String(
    pick(body, "brand", "brand_name") || item.brand_name || ""
  ).trim();
  const tone = String(body.tone || "ramah").trim();
  const context = await buildAiContext(ctx.db, brand).catch(() => "");
  const prompt =
    `Kamu adalah social media specialist brand "${brand || "ContentPlan"}" ` +
    `yang membalas komentar audiens dengan nada ${tone} dan tetap sopan. ` +
    "Buatkan SATU draf balasan singkat (maksimal 2 kalimat, maksimal 280 karakter) " +
    "untuk percakapan berikut. Jangan sertakan penjelasan, jangan sertakan " +
    "tanda kutip pembuka, jangan menawarkan hal di luar konteks.\n\n" +
    (context ? "KONTEKS BRAND:\n" + context + "\n\n" : "") +
    "PERCAKAPAN:\n" +
    threadLines.join("\n");

  const quota = await checkAndConsumeQuota(ctx.db, username);
  if (!quota.allowed) return { success: false, error: QUOTA_EXHAUSTED, quota };
  try {
    const draft = (await callGemini(ctx.env, prompt))
      .trim()
      .replace(/^["']|["']$/g, "")
      .trim();
    return { success: true, draft, quota };
  } catch (err) {
    return {
      success: false,
      error: `Gagal membuat draf balasan (${err.message}). Kuota tetap terpakai 1 request.`,
      quota,
    };
  }
}


/* --------------------------- learn_brand_style --------------------------- */

/**
 * Ringkasan statistik jujur dari caption nyata (tanpa Gemini):
 * jumlah sampel, panjang caption rata-rata, hashtag teratas, dan
 * contoh hook pembuka persis dari caption. Tidak ada pola karangan.
 * rows: [{caption, hashtag}]. Diekspor untuk tes.
 */
export function summarizeCaptionStyle(rows) {
  const captions = (rows || [])
    .map((r) => String((r && r.caption) || "").trim())
    .filter(Boolean);
  const sampleSize = captions.length;
  const avgChars = sampleSize
    ? Math.round(captions.reduce((a, c) => a + c.length, 0) / sampleSize)
    : 0;
  const avgWords = sampleSize
    ? Math.round(
        captions.reduce((a, c) => a + c.split(/\s+/).filter(Boolean).length, 0) /
          sampleSize
      )
    : 0;
  const tagCounts = new Map();
  for (const r of rows || []) {
    const text = `${(r && r.caption) || ""} ${(r && r.hashtag) || ""}`;
    for (const m of text.matchAll(/#[\p{L}\p{N}_]+/gu)) {
      const tag = m[0].toLowerCase();
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }
  const topHashtags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([tag, count]) => ({ tag, count }));
  const hookExamples = captions
    .map((c) => c.split(/\r?\n/)[0].trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 3);
  const lines = [
    `Ringkasan statistik gaya caption (${sampleSize} caption terbaru/published):`,
    `- Panjang caption rata-rata ${avgChars} karakter (~${avgWords} kata).`,
    topHashtags.length
      ? `- Hashtag teratas: ${topHashtags.map((t) => `${t.tag} (${t.count}x)`).join(", ")}.`
      : "- Hashtag: tidak ada hashtag pada sampel caption.",
    hookExamples.length
      ? `- Contoh hook pembuka: ${hookExamples.map((h) => `"${h}"`).join(" | ")}`
      : "- Contoh hook pembuka: tidak ada.",
  ];
  return {
    sampleSize,
    avgChars,
    avgWords,
    topHashtags,
    hookExamples,
    summary: lines.join("\n"),
  };
}

/**
 * learn_brand_style (Fase 6): pelajari pola gaya brand dari caption
 * kontennya sendiri di Supabase (published diutamakan, lalu terbaru,
 * maks 50). <3 caption = gagal jujur belum cukup data. Cukup data:
 * ringkas via Gemini bila GEMINI_API_KEY ada (hasil terstruktur
 * disimpan ke learned_patterns + tone_of_voice/narrative_style/
 * hook_formulas bila terisi); Gemini tidak tersedia/gagal = simpan
 * ringkasan statistik sederhana yang jujur. Baris brand_context
 * dibuat bila belum ada. Sukses hanya bila simpanan berhasil.
 */
async function learnBrandStyle(ctx, body) {
  const brandName = String(
    pick(body, "brandName", "brand_name", "brand") || ""
  ).trim();
  if (!brandName) return fail("brandName wajib diisi.");
  let rows;
  try {
    rows = (await ctx.db.select(
      "contents",
      "select=caption,hashtag,content_status,published_date,created_at" +
        `&brand_name=${eq(brandName)}&caption=not.is.null` +
        "&order=created_at.desc&limit=50"
    )) || [];
  } catch (err) {
    return fail(`Gagal membaca caption brand: ${err.message || err}`);
  }
  const withCaption = rows.filter((r) => String(r.caption || "").trim());
  // Published dulu, sisanya terbaru (urutan query sudah desc).
  const samples = [
    ...withCaption.filter((r) => String(r.content_status) === "Published"),
    ...withCaption.filter((r) => String(r.content_status) !== "Published"),
  ].slice(0, 50);
  if (samples.length < 3) {
    return fail(
      `Belum cukup data untuk mempelajari gaya brand "${brandName}": ` +
        `baru ${samples.length} caption (minimal 3). ` +
        "Terbitkan/isi caption beberapa konten dulu, lalu coba lagi."
    );
  }

  const stats = summarizeCaptionStyle(samples);
  let source = "statistik";
  let learnedPatterns = stats.summary;
  const structured = {};
  let geminiWarning = null;
  if (ctx.env && ctx.env.GEMINI_API_KEY) {
    const examples = samples
      .slice(0, 20)
      .map((r, i) => `${i + 1}. ${String(r.caption).trim().slice(0, 500)}`)
      .join("\n");
    const prompt =
      `Analisis pola gaya bahasa caption media sosial brand "${brandName}" ` +
      `dari ${samples.length} caption nyata berikut. Jangan mengarang fakta ` +
      "di luar caption. Jawab HANYA satu objek JSON valid dengan kunci: " +
      '{"learned_patterns": "ringkasan pola gaya (hook, struktur, CTA, ' +
      'panjang, hashtag) dalam Bahasa Indonesia", "tone_of_voice": "...", ' +
      '"narrative_style": "...", "hook_formulas": "..."}.\n\nCAPTION:\n' +
      examples;
    try {
      const raw = await callGemini(ctx.env, prompt);
      const parsed = parseJsonReply(raw);
      if (parsed && String(parsed.learned_patterns || "").trim()) {
        learnedPatterns = String(parsed.learned_patterns).trim();
        for (const key of ["tone_of_voice", "narrative_style", "hook_formulas"]) {
          const v = String(parsed[key] || "").trim();
          if (v) structured[key] = v;
        }
      } else if (String(raw || "").trim()) {
        learnedPatterns = String(raw).trim();
      }
      source = "gemini";
    } catch (err) {
      geminiWarning = `Gemini gagal (${String(err.message || err).slice(0, 200)}); disimpan ringkasan statistik.`;
    }
  }

  const nowIso = new Date().toISOString();
  const patch = {
    learned_patterns: learnedPatterns,
    ...structured,
    updated_at: nowIso,
  };
  try {
    const existing = await ctx.db.selectOne(
      "brand_context",
      `brand_name=${eq(brandName)}`
    );
    if (existing) {
      await ctx.db.update(
        "brand_context",
        `brand_id=${eq(existing.brand_id)}`,
        patch,
        { returning: false }
      );
    } else {
      await ctx.db.insert(
        "brand_context",
        [{
          brand_id: newId(),
          brand_name: brandName,
          ...patch,
          created_at: nowIso,
        }],
        { returning: false }
      );
    }
  } catch (err) {
    return fail(
      `Pola gaya berhasil diringkas tapi gagal disimpan ke brand_context: ${err.message || err}`
    );
  }
  return {
    success: true,
    brand_name: brandName,
    sample_size: samples.length,
    source,
    summary: learnedPatterns,
    learned_patterns: learnedPatterns,
    ...(structured.tone_of_voice
      ? { tone_of_voice: structured.tone_of_voice }
      : {}),
    ...(geminiWarning ? { warning: geminiWarning } : {}),
  };
}

/* ------------------------------ actions ------------------------------ */

export const actions = {
  /**
   * Caption composer. GAS lama mengembalikan success:true + caption
   * kosong + source 'template' bila AI gagal — itu pura-pura; di sini
   * kegagalan Gemini/key kosong = success:false dengan error jelas.
   */
  async ai_caption(ctx, body) {
    const prompt = String(pick(body, "prompt", "topic") || "").trim();
    const brandName = pick(body, "brandName", "brand_name", "brand") || "";
    const platform = body.platform || "";
    let res;
    try {
      res = await generateAIContent(ctx, {
        type: "caption",
        topic: prompt,
        brandName,
        platform: platform || "Instagram",
      });
    } catch (err) {
      return fail(err.message);
    }
    const caption = res.content || "";
    const title = prompt || "Ide konten";
    return {
      success: true,
      title,
      caption,
      script: caption,
      source: "gemini",
      data: { title, caption, script: caption, content: caption, source: "gemini" },
    };
  },

  ai_chat: aiChat,
  ai_improve: aiImprove,

  async ai_list_conversations(ctx, body) {
    const username = usernameFromCtx(ctx, body);
    if (!username) return fail("Sesi tidak valid. Silakan login lagi.");
    const rows =
      (await ctx.db.select(
        "ai_conversations",
        `username=${eq(username)}&order=updated_at.desc&limit=30`
      )) || [];
    return {
      success: true,
      conversations: rows.map((r) => ({
        conversationId: r.conversation_id,
        title: r.title || "(tanpa judul)",
        brand: r.brand_name || "",
        updatedAt: r.updated_at || "",
      })),
      quota: await quotaStatus(ctx.db, username),
    };
  },

  async ai_get_conversation(ctx, body) {
    const own = await ownConversation(ctx, body);
    if (own.error) return fail(own.error);
    const msgs =
      (await ctx.db.select(
        "ai_messages",
        `conversation_id=${eq(own.conversationId)}&order=created_at.asc&limit=200`
      )) || [];
    return {
      success: true,
      conversationId: own.conversationId,
      title: own.conv.title || "",
      messages: msgs.map((m) => {
        let td = m.tool_data;
        if (typeof td === "string") {
          try {
            td = td ? JSON.parse(td) : null;
          } catch {
            td = null;
          }
        }
        return {
          role: m.role,
          content: m.content || "",
          tool: m.tool || "",
          toolData: td || null,
          createdAt: m.created_at || "",
        };
      }),
      quota: await quotaStatus(ctx.db, own.username),
    };
  },

  async ai_delete_conversation(ctx, body) {
    const own = await ownConversation(ctx, body);
    if (own.error) return fail(own.error);
    // ai_messages ikut terhapus via FK ON DELETE CASCADE.
    await ctx.db.delete(
      "ai_conversations",
      `conversation_id=${eq(own.conversationId)}`
    );
    return { success: true, deleted: true };
  },

  async generate_ai_content(ctx, body) {
    try {
      return await generateAIContent(ctx, body.payload || body);
    } catch (err) {
      return fail(err.message);
    }
  },

  generate_batch: generateBatch,

  learn_brand_style: learnBrandStyle,

  inbox_ai_draft: inboxAiDraft,
};
