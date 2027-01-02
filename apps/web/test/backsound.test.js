// Tes argumen mixing backsound (2 Jan 2027): volume default Ferry
// 15%, fade in/out, loop track, VO tidak ikut turun (normalize=0),
// stream video di-copy tanpa re-encode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../js/backsound.js', import.meta.url), 'utf8');
const ctx = vm.createContext({ console });
vm.runInContext(src, ctx);

test('default volume backsound 15 persen', () => {
  assert.equal(vm.runInContext('BACKSOUND_DEFAULT_VOLUME', ctx), 15);
});

test('mix 15%: volume 0.150, fade, loop, normalize=0, video copy', () => {
  const args = vm.runInContext(`buildBacksoundMixArgs({
    videoName: 'input.mp4', trackName: 'track.audio',
    outputName: 'output.mp4', volumePct: 15,
    durationSec: 40, hasVideoAudio: true })`, ctx);
  const joined = args.join(' ');
  assert.match(joined, /volume=0\.150/);
  assert.match(joined, /afade=t=in:st=0:d=0\.5/);
  assert.match(joined, /afade=t=out:st=39\.00:d=1/);
  assert.match(joined, /-stream_loop -1/);
  assert.match(joined, /amix=inputs=2:duration=first:dropout_transition=0:normalize=0/);
  assert.match(joined, /-c:v copy/);
  assert.match(joined, /-t 40\.00/);
});

test('video tanpa audio: backsound jadi satu-satunya audio', () => {
  const args = vm.runInContext(`buildBacksoundMixArgs({
    videoName: 'input.mp4', trackName: 'track.audio',
    outputName: 'output.mp4', volumePct: 15,
    durationSec: 10, hasVideoAudio: false })`, ctx);
  const joined = args.join(' ');
  assert.doesNotMatch(joined, /amix/);
  assert.match(joined, /\[a\]/);
});

test('volume di-clamp 0-100', () => {
  const hi = vm.runInContext(`buildBacksoundMixArgs({
    videoName: 'i.mp4', trackName: 't', outputName: 'o.mp4',
    volumePct: 250, durationSec: 5, hasVideoAudio: true }).join(' ')`, ctx);
  assert.match(hi, /volume=1\.000/);
});
