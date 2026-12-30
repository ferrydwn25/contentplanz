import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  normalizeTikTokOptions,
  publishTikTok,
  publishTikTokVideo,
  shapeTikTokCreatorInfo,
  validateTikTokOptions,
} from "../src/publish/tiktok.js";
import { tiktokCreatorInfo } from "../src/actions/publish.js";
import { actions as dataActions } from "../src/actions/data.js";

/* Kepatuhan TikTok Direct Post Content Sharing Guidelines:
 * privacy manual tanpa default, Allow Comment/Duet/Stitch,
 * commercial disclosure Your brand/Branded content, branded
 * tidak boleh private, creator_info tanpa token bocor, dan
 * baris lama tanpa tiktok_options tetap jalur legacy. */

const CREATOR = {
  creator_nickname: "Daily Mind",
  creator_username: "dailymind",
  creator_avatar_url: "https://example.com/avatar.jpg",
  privacy_level_options: [
    "PUBLIC_TO_EVERYONE",
    "MUTUAL_FOLLOW_FRIENDS",
    "SELF_ONLY",
  ],
  comment_disabled: false,
  duet_disabled: false,
  stitch_disabled: false,
  max_video_post_duration_sec: 600,
};

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Stub fetch TikTok + sumber video; menangkap body video/init. */
function stubTikTokFetch(creator = CREATOR) {
  const calls = { initBodies: [], creatorInfo: 0 };
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes("/v2/post/publish/creator_info/query/")) {
      calls.creatorInfo += 1;
      return jsonRes({ data: creator, error: { code: "ok" } });
    }
    if (u.includes("/v2/post/publish/video/init/")) {
      calls.initBodies.push(JSON.parse(options.body));
      return jsonRes({
        data: { publish_id: "pub-1", upload_url: "https://upload.example/abc" },
        error: { code: "ok" },
      });
    }
    if (u.startsWith("https://upload.example/")) {
      return new Response(null, { status: 201 });
    }
    if (u.includes("/v2/post/publish/status/fetch/")) {
      return jsonRes({
        data: {
          status: "PUBLISH_COMPLETE",
          publicaly_available_post_id: ["12345"],
        },
        error: { code: "ok" },
      });
    }
    if (u === "https://example.com/video.mp4") {
      const range = (options.headers && options.headers.Range) || "";
      if (range === "bytes=0-0") {
        return new Response(new Uint8Array([1]), {
          status: 206,
          headers: {
            "content-type": "video/mp4",
            "content-range": "bytes 0-0/4",
          },
        });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: {
          "content-type": "video/mp4",
          "content-range": "bytes 0-3/4",
        },
      });
    }
    throw new Error("fetch tak terduga: " + u);
  };
  return { calls, fetchImpl };
}

async function withFetch(fetchImpl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

test("normalizeTikTokOptions: kosong = null (legacy), field dikenal saja", () => {
  assert.equal(normalizeTikTokOptions(null), null);
  assert.equal(normalizeTikTokOptions(undefined), null);
  assert.equal(normalizeTikTokOptions({}), null);
  assert.equal(normalizeTikTokOptions(""), null);
  const o = normalizeTikTokOptions({
    privacy_level: "SELF_ONLY",
    allow_comment: true,
    brand_organic: true,
    conn_id: "tt1",
    video_duration_sec: 42.4,
    token: "jangan-ikut",
    access_token: "jangan-ikut",
  });
  assert.equal(o.privacy_level, "SELF_ONLY");
  assert.equal(o.allow_comment, true);
  assert.equal(o.allow_duet, false);
  assert.equal(o.commercial_disclosure, true);
  assert.equal(o.brand_organic, true);
  assert.equal(o.brand_content, false);
  assert.equal(o.conn_id, "tt1");
  assert.equal(o.video_duration_sec, 42);
  assert.equal("token" in o, false);
  assert.equal("access_token" in o, false);
  const fromString = normalizeTikTokOptions(
    JSON.stringify({ privacyLevel: "PUBLIC_TO_EVERYONE", allowDuet: true })
  );
  assert.equal(fromString.privacy_level, "PUBLIC_TO_EVERYONE");
  assert.equal(fromString.allow_duet, true);
});

test("validateTikTokOptions: privacy wajib, commercial wajib pilihan, branded bukan private", () => {
  assert.equal(validateTikTokOptions(null), null);
  assert.match(
    validateTikTokOptions(normalizeTikTokOptions({ allow_comment: true })),
    /belum dipilih/
  );
  assert.match(
    validateTikTokOptions(
      normalizeTikTokOptions({
        privacy_level: "PUBLIC_TO_EVERYONE",
        commercial_disclosure: true,
      })
    ),
    /promotes yourself, a third party, or both/
  );
  assert.match(
    validateTikTokOptions(
      normalizeTikTokOptions({
        privacy_level: "SELF_ONLY",
        commercial_disclosure: true,
        brand_content: true,
      })
    ),
    /cannot be set to private/
  );
  assert.equal(
    validateTikTokOptions(
      normalizeTikTokOptions({
        privacy_level: "MUTUAL_FOLLOW_FRIENDS",
        commercial_disclosure: true,
        brand_content: true,
      })
    ),
    null
  );
  assert.equal(
    validateTikTokOptions(
      normalizeTikTokOptions({ privacy_level: "SELF_ONLY" })
    ),
    null
  );
});

test("shapeTikTokCreatorInfo: hanya field aman panel, can_post bila ada", () => {
  const shaped = shapeTikTokCreatorInfo(
    { ...CREATOR, access_token: "rahasia", open_id: "open1" },
    { conn_id: "tt1", brand_name: "Clipper Indo", username: "dailymind" }
  );
  assert.equal(shaped.creator_nickname, "Daily Mind");
  assert.deepEqual(shaped.privacy_level_options, CREATOR.privacy_level_options);
  assert.equal(shaped.max_video_post_duration_sec, 600);
  assert.equal(shaped.can_post, null);
  assert.equal(JSON.stringify(shaped).includes("rahasia"), false);
  assert.equal(
    shapeTikTokCreatorInfo({ ...CREATOR, can_post: false }, null).can_post,
    false
  );
});

function fakeCreatorDb() {
  const conns = [
    {
      conn_id: "tt1",
      brand_name: "Clipper Indo",
      platform: "TikTok",
      platform_user_id: "open1",
      username: "dailymind",
      status: "Connected",
    },
    {
      conn_id: "tt2",
      brand_name: "Clipper Indo",
      platform: "TikTok",
      platform_user_id: "open2",
      username: "akun-kedua",
      status: "Connected",
    },
    {
      conn_id: "yt1",
      brand_name: "Clipper Indo",
      platform: "YouTube",
      platform_user_id: "chan1",
      username: "Channel",
      status: "Connected",
    },
  ];
  return {
    async selectOne(table, query) {
      if (table === "oauth_connections") {
        const m = query.match(/conn_id=eq\.([^&]+)/);
        return conns.find((c) => c.conn_id === decodeURIComponent(m[1])) || null;
      }
      if (table === "oauth_tokens") {
        return {
          connection_id: "tt1",
          access_token: "token-rahasia",
          refresh_token: "refresh-rahasia",
          expires_at: new Date(Date.now() + 3600e3).toISOString(),
        };
      }
      return null;
    },
    async select(table, query) {
      if (table !== "oauth_connections") return [];
      return conns.filter((c) => {
        const brand = query.match(/brand_name=eq\.([^&]+)/);
        const platform = query.match(/platform=eq\.([^&]+)/);
        return (
          (!brand || c.brand_name === decodeURIComponent(brand[1])) &&
          (!platform || c.platform === decodeURIComponent(platform[1]))
        );
      });
    },
  };
}

test("tiktok_creator_info: nickname/opsi dari akun terpilih, token tidak keluar", async () => {
  const { fetchImpl } = stubTikTokFetch();
  const res = await withFetch(fetchImpl, () =>
    tiktokCreatorInfo(
      { env: {}, db: fakeCreatorDb() },
      { brand_name: "Clipper Indo", conn_id: "tt1" }
    )
  );
  assert.equal(res.success, true);
  assert.equal(res.creator_nickname, "Daily Mind");
  assert.equal(res.creator_avatar_url, CREATOR.creator_avatar_url);
  assert.deepEqual(res.privacy_level_options, CREATOR.privacy_level_options);
  assert.equal(res.comment_disabled, false);
  assert.equal(res.max_video_post_duration_sec, 600);
  assert.equal(res.conn_id, "tt1");
  assert.equal(JSON.stringify(res).includes("token-rahasia"), false);
  assert.equal(JSON.stringify(res).includes("refresh-rahasia"), false);
});

test("tiktok_creator_info: ambigu/non-TikTok/brand lain ditolak jelas", async () => {
  const ctx = { env: {}, db: fakeCreatorDb() };
  const ambiguous = await tiktokCreatorInfo(ctx, {
    brand_name: "Clipper Indo",
  });
  assert.equal(ambiguous.success, false);
  assert.match(ambiguous.error, /lebih dari satu koneksi TikTok/);
  const notTikTok = await tiktokCreatorInfo(ctx, {
    brand_name: "Clipper Indo",
    conn_id: "yt1",
  });
  assert.equal(notTikTok.success, false);
  assert.match(notTikTok.error, /bukan akun TikTok/);
  const otherBrand = await tiktokCreatorInfo(ctx, {
    brand_name: "Brand Lain",
    conn_id: "tt1",
  });
  assert.equal(otherBrand.success, false);
  assert.match(otherBrand.error, /bukan milik brand/);
  const noConn = await tiktokCreatorInfo(ctx, { brand_name: "Kosong" });
  assert.equal(noConn.success, false);
  assert.match(noConn.error, /belum terhubung/);
});

test("publishTikTokVideo eksplisit: post_info persis pilihan user", async () => {
  const { calls, fetchImpl } = stubTikTokFetch({
    ...CREATOR,
    stitch_disabled: true,
  });
  const out = await withFetch(fetchImpl, () =>
    publishTikTokVideo({
      accessToken: "token-rahasia",
      openId: "open1",
      title: "Caption",
      privacyLevel: "SELF_ONLY",
      privacyExplicit: true,
      disableComment: false,
      disableDuet: true,
      disableStitch: false,
      brandOrganicToggle: true,
      brandContentToggle: false,
      videoBytes: new Uint8Array([1, 2, 3, 4]),
    })
  );
  assert.equal(out.status, "Published");
  assert.equal(calls.initBodies.length, 1);
  const postInfo = calls.initBodies[0].post_info;
  assert.equal(postInfo.privacy_level, "SELF_ONLY");
  assert.equal(postInfo.disable_comment, false);
  assert.equal(postInfo.disable_duet, true);
  /* Kreator menonaktifkan stitch: tetap disable walau user Allow. */
  assert.equal(postInfo.disable_stitch, true);
  assert.equal(postInfo.brand_organic_toggle, true);
  assert.equal(postInfo.brand_content_toggle, false);
});

test("publishTikTokVideo eksplisit: privacy tak ditawarkan = error, bukan fallback", async () => {
  const { calls, fetchImpl } = stubTikTokFetch({
    ...CREATOR,
    privacy_level_options: ["FOLLOWER_OF_CREATOR", "SELF_ONLY"],
  });
  await withFetch(fetchImpl, async () => {
    await assert.rejects(
      publishTikTokVideo({
        accessToken: "token-rahasia",
        openId: "open1",
        title: "Caption",
        privacyLevel: "PUBLIC_TO_EVERYONE",
        privacyExplicit: true,
        videoBytes: new Uint8Array([1]),
      }),
      /tidak lagi tersedia/
    );
  });
  assert.equal(calls.initBodies.length, 0);
});

test("publishTikTokVideo legacy: privacy publik jatuh ke opsi terpublik kreator", async () => {
  const { calls, fetchImpl } = stubTikTokFetch({
    ...CREATOR,
    privacy_level_options: ["FOLLOWER_OF_CREATOR", "SELF_ONLY"],
  });
  const out = await withFetch(fetchImpl, () =>
    publishTikTokVideo({
      accessToken: "token-rahasia",
      openId: "open1",
      title: "Caption lama",
      privacyLevel: "PUBLIC_TO_EVERYONE",
      videoBytes: new Uint8Array([1, 2, 3, 4]),
    })
  );
  assert.equal(out.status, "Published");
  assert.equal(calls.initBodies[0].post_info.privacy_level, "FOLLOWER_OF_CREATOR");
  assert.equal(calls.initBodies[0].post_info.brand_organic_toggle, false);
  assert.equal(calls.initBodies[0].post_info.brand_content_toggle, false);
});

test("publishTikTokVideo: branded private, durasi lewat batas, kreator tak bisa post", async () => {
  const { calls, fetchImpl } = stubTikTokFetch();
  await withFetch(fetchImpl, async () => {
    await assert.rejects(
      publishTikTokVideo({
        accessToken: "token-rahasia",
        openId: "open1",
        title: "Caption",
        privacyLevel: "SELF_ONLY",
        privacyExplicit: true,
        brandContentToggle: true,
        videoBytes: new Uint8Array([1]),
      }),
      /cannot be set to private/
    );
    await assert.rejects(
      publishTikTokVideo({
        accessToken: "token-rahasia",
        openId: "open1",
        title: "Caption",
        privacyLevel: "PUBLIC_TO_EVERYONE",
        privacyExplicit: true,
        videoDurationSec: 601,
        videoBytes: new Uint8Array([1]),
      }),
      /max_video_post_duration_sec/
    );
  });
  assert.equal(calls.initBodies.length, 0);

  const blocked = stubTikTokFetch({ ...CREATOR, can_post: false });
  await withFetch(blocked.fetchImpl, async () => {
    await assert.rejects(
      publishTikTokVideo({
        accessToken: "token-rahasia",
        openId: "open1",
        title: "Caption",
        privacyLevel: "PUBLIC_TO_EVERYONE",
        privacyExplicit: true,
        videoBytes: new Uint8Array([1]),
      }),
      /tidak bisa membuat postingan/
    );
  });
  assert.equal(blocked.calls.initBodies.length, 0);
});

test("publishTikTok wrapper: opsi tanpa privacy ditolak, baris lama tetap jalan", async () => {
  const conn = { conn_id: "tt1", platform_user_id: "open1" };
  const invalid = await publishTikTok(
    { env: {} },
    {
      content_id: "c1",
      platform: "TikTok",
      caption: "Caption",
      video_url: "https://example.com/video.mp4",
      tiktok_options: { allow_comment: true },
    },
    { conn, accessToken: "token-rahasia" }
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "tiktok_options_tidak_valid");
  assert.match(invalid.detail, /belum dipilih/);

  const { calls, fetchImpl } = stubTikTokFetch();
  const legacy = await withFetch(fetchImpl, () =>
    publishTikTok(
      { env: {} },
      {
        content_id: "c2",
        platform: "TikTok",
        caption: "Caption lama",
        video_url: "https://example.com/video.mp4",
        tiktok_options: null,
      },
      { conn, accessToken: "token-rahasia" }
    )
  );
  assert.equal(legacy.ok, true);
  assert.equal(calls.initBodies[0].post_info.privacy_level, "PUBLIC_TO_EVERYONE");

  const explicit = await withFetch(fetchImpl, () =>
    publishTikTok(
      { env: {} },
      {
        content_id: "c3",
        platform: "TikTok",
        caption: "Caption baru",
        video_url: "https://example.com/video.mp4",
        tiktok_options: {
          privacy_level: "MUTUAL_FOLLOW_FRIENDS",
          allow_comment: true,
          allow_duet: false,
          allow_stitch: false,
          commercial_disclosure: true,
          brand_organic: false,
          brand_content: true,
          conn_id: "tt1",
        },
      },
      { conn, accessToken: "token-rahasia" }
    )
  );
  assert.equal(explicit.ok, true);
  const postInfo = calls.initBodies[1].post_info;
  assert.equal(postInfo.privacy_level, "MUTUAL_FOLLOW_FRIENDS");
  assert.equal(postInfo.disable_comment, false);
  assert.equal(postInfo.disable_duet, true);
  assert.equal(postInfo.brand_organic_toggle, false);
  assert.equal(postInfo.brand_content_toggle, true);
});

test("save_composer_post: opsi TikTok divalidasi + dinormalisasi, tanpa opsi legacy", async () => {
  const inserted = [];
  const ctx = {
    env: {},
    db: {
      async insert(table, rows) {
        inserted.push({ table, rows });
        return rows;
      },
      async update(table, filter, patch) {
        inserted.push({ table, rows: [patch] });
        return [patch];
      },
      async select() {
        return [];
      },
    },
  };
  const save = dataActions.save_composer_post;
  const invalid = await save(ctx, {
    payload: {
      brand_name: "Clipper Indo",
      platform: "TikTok",
      content_title: "Judul",
      tiktok_options: { commercial_disclosure: true },
    },
  });
  assert.equal(invalid.success, false);
  assert.match(invalid.error, /belum dipilih/);

  const valid = await save(ctx, {
    payload: {
      brand_name: "Clipper Indo",
      platform: "TikTok",
      content_title: "Judul",
      tiktok_options: {
        privacy_level: "SELF_ONLY",
        allow_comment: true,
        commercial_disclosure: false,
        brand_organic: false,
        brand_content: false,
        conn_id: "tt1",
        token: "jangan-ikut",
      },
    },
  });
  assert.equal(valid.success, true);
  const stored = inserted[inserted.length - 1].rows[0].tiktok_options;
  assert.equal(stored.privacy_level, "SELF_ONLY");
  assert.equal(stored.allow_comment, true);
  assert.equal("token" in stored, false);

  const legacy = await save(ctx, {
    payload: {
      brand_name: "Clipper Indo",
      platform: "TikTok",
      content_title: "Judul lama",
    },
  });
  assert.equal(legacy.success, true);

  const otherPlatform = await save(ctx, {
    payload: {
      brand_name: "Clipper Indo",
      platform: "YouTube",
      content_title: "Judul YT",
      tiktok_options: { privacy_level: "SELF_ONLY" },
    },
  });
  assert.equal(otherPlatform.success, true);
  assert.equal(
    inserted[inserted.length - 1].rows[0].tiktok_options,
    null
  );
});

test("panel composer: deklarasi, label, dan default guideline ada di file live", () => {
  const dashboard = readFileSync(
    new URL("../../web/dashboard.html", import.meta.url),
    "utf8"
  );
  const composer = readFileSync(
    new URL("../../web/js/composer.js", import.meta.url),
    "utf8"
  );
  assert.match(dashboard, /id="comp-tiktok-panel"/);
  assert.match(dashboard, /Allow Comment/);
  assert.match(dashboard, /Allow Duet/);
  assert.match(dashboard, /Allow Stitch/);
  assert.match(dashboard, /Commercial content disclosure/);
  assert.match(dashboard, /Your brand/);
  assert.match(dashboard, /Branded content/);
  assert.match(
    dashboard,
    /By posting, you agree to TikTok's <a href="https:\/\/www\.tiktok\.com\/legal\/page\/global\/music-usage-confirmation\/en"/
  );
  assert.match(
    dashboard,
    /may take a few minutes for your content to process and be visible on your profile/
  );
  /* Tidak ada checkbox panel yang tercentang default di HTML. */
  for (const id of [
    "comp-tiktok-allow-comment",
    "comp-tiktok-allow-duet",
    "comp-tiktok-allow-stitch",
    "comp-tiktok-commercial",
    "comp-tiktok-brand-organic",
    "comp-tiktok-brand-content",
  ]) {
    const tag = dashboard.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(tag, id);
    assert.equal(/\bchecked\b/.test(tag[0]), false, id);
  }
  /* Dropdown privasi mulai dari placeholder kosong. */
  assert.match(
    dashboard,
    /id="comp-tiktok-privacy"[^>]*>\s*<option value="">Pilih privasi\.\.\.<\/option>/
  );
  assert.match(composer, /tiktok_creator_info/);
  assert.match(composer, /Promotional content/);
  assert.match(composer, /Paid partnership/);
  assert.match(
    composer,
    /https:\/\/www\.tiktok\.com\/legal\/page\/global\/bc-policy\/en/
  );
  assert.match(composer, /Branded content visibility cannot be set to private/);
  assert.match(
    composer,
    /You need to indicate if your content promotes yourself, a third party, or both/
  );
});
