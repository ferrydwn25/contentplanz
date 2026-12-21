import { test } from "node:test";
import assert from "node:assert/strict";
import {
  driveUploadChunk,
  isDriveUploadSessionUrl,
} from "../src/actions/drive-upload.js";

const SESSION =
  "https://www.googleapis.com/upload/drive/v3/files/abc?uploadType=resumable&upload_id=x";

test("session URL Drive valid, host/path lain ditolak", () => {
  assert.equal(isDriveUploadSessionUrl(SESSION), true);
  assert.equal(isDriveUploadSessionUrl("https://evil.example/upload/drive/v3/files/abc"), false);
  assert.equal(isDriveUploadSessionUrl("https://www.googleapis.com/drive/v3/files/abc"), false);
  assert.equal(isDriveUploadSessionUrl(""), false);
  assert.equal(
    isDriveUploadSessionUrl(
      "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=x"
    ),
    true
  );
  assert.equal(
    isDriveUploadSessionUrl("https://www.googleapis.com/upload/youtube/v3/videos/abc"),
    false
  );
  assert.equal(
    isDriveUploadSessionUrl("https://www.googleapis.com/upload/gmail/v1/users/me/messages"),
    false
  );
});

test("proxy chunk meneruskan Content-Range dan mengembalikan 308 + Range", async () => {
  let seen = null;
  const ctx = {
    fetchImpl: async (url, opts) => {
      seen = { url, opts };
      return new Response(null, {
        status: 308,
        headers: { Range: "bytes=0-8388607" },
      });
    },
  };
  const req = new Request(
    "https://contentplanz.cv/api/drive-upload-chunk?uploadUrl=" +
      encodeURIComponent(SESSION),
    {
      method: "PUT",
      headers: { "Content-Range": "bytes 0-8388607/10485760" },
      body: new Uint8Array(8),
    }
  );
  const res = await driveUploadChunk(ctx, req);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get("range"), "bytes=0-8388607");
  assert.equal(seen.url, SESSION);
  assert.equal(seen.opts.headers["Content-Range"], "bytes 0-8388607/10485760");
});

test("proxy menolak uploadUrl tidak valid tanpa fetch", async () => {
  const ctx = {
    fetchImpl: async () => {
      throw new Error("tidak boleh dipanggil");
    },
  };
  const req = new Request(
    "https://contentplanz.cv/api/drive-upload-chunk?uploadUrl=" +
      encodeURIComponent("https://evil.example/x"),
    {
      method: "PUT",
      headers: { "Content-Range": "bytes 0-7/8" },
      body: new Uint8Array(8),
    }
  );
  const res = await driveUploadChunk(ctx, req);
  assert.equal(res.status, 400);
});
