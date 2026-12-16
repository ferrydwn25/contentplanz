import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function envCapturing() {
  const seen = [];
  return {
    seen,
    ASSETS: {
      fetch: async (req) => {
        seen.push(new URL(req.url).pathname + new URL(req.url).search);
        return new Response("ok", { status: 200 });
      },
    },
  };
}

test("root tamu menyajikan homepage publik, bukan login", async () => {
  const env = envCapturing();
  const r = await worker.fetch(new Request("https://contentplanz.cv/"), env, {});
  assert.equal(r.status, 200);
  assert.deepEqual(env.seen, ["/home.html"]);
});

test("root pengguna login (cookie cpz_auth) masuk dashboard", async () => {
  const env = envCapturing();
  const r = await worker.fetch(
    new Request("https://contentplanz.cv/", { headers: { cookie: "cpz_auth=1" } }),
    env,
    {}
  );
  assert.equal(r.status, 200);
  assert.deepEqual(env.seen, ["/index.html"]);
});

test("callback OAuth di root tetap masuk dashboard dengan parameternya", async () => {
  const env = envCapturing();
  await worker.fetch(
    new Request("https://contentplanz.cv/?oauth_success=TikTok"),
    env,
    {}
  );
  assert.deepEqual(env.seen, ["/index.html?oauth_success=TikTok"]);
});
