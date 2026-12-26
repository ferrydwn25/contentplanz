import test from "node:test";
import assert from "node:assert/strict";
import { parseIsoDuration, swipeAwayFromCurve, ytAnalyticsUrl } from "../src/actions/social.js";

test("parseIsoDuration", () => {
  assert.equal(parseIsoDuration("PT45S"), 45);
  assert.equal(parseIsoDuration("PT1M30S"), 90);
  assert.equal(parseIsoDuration("PT1H2M3S"), 3723);
  assert.equal(parseIsoDuration(""), null);
});
test("swipeAwayFromCurve turunan ~3 detik pertama", () => {
  const rows = [
    { elapsedVideoTimeRatio: 0, audienceWatchRatio: 1 },
    { elapsedVideoTimeRatio: 0.05, audienceWatchRatio: 0.7 },
    { elapsedVideoTimeRatio: 0.5, audienceWatchRatio: 0.4 },
  ];
  const out = swipeAwayFromCurve(rows, 60); // target 0.05
  assert.equal(out.stayedPct, 70);
  assert.equal(out.swipeAwayPct, 30);
  assert.equal(swipeAwayFromCurve([], 60), null);
  assert.equal(swipeAwayFromCurve(rows, null), null);
});
test("ytAnalyticsUrl channel + filters", () => {
  const u = ytAnalyticsUrl({ channelId: "UCx", metrics: "averageViewPercentage", dimensions: "video", filters: "video==abc,def", maxResults: 2 });
  assert.match(u, /youtubeanalytics\.googleapis\.com\/v2\/reports/);
  assert.match(u, /channel%3D%3DUCx/);
});
import { contentPrivacy } from "../src/actions/social.js";
test("contentPrivacy apa adanya per platform", () => {
  assert.equal(contentPrivacy("YouTube", { status: { privacyStatus: "private" } }).privacy, "private");
  assert.equal(contentPrivacy("YouTube", { status: { privacyStatus: "unlisted" } }).privacy, "unlisted");
  assert.equal(contentPrivacy("YouTube", { status: { privacyStatus: "private", publishAt: "2999-01-01T00:00:00Z" } }).privacy, "scheduled");
  assert.equal(contentPrivacy("YouTube", {}).privacy, null);
  assert.equal(contentPrivacy("TikTok", { privacy_level: "SELF_ONLY" }).privacy, "private");
  assert.equal(contentPrivacy("TikTok", {}).privacy, "public");
  assert.equal(contentPrivacy("Instagram", {}).privacy, null);
  assert.equal(contentPrivacy("Threads", {}).privacy, null);
});
