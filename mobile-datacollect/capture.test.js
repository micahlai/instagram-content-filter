const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const captureScript = readFileSync(join(__dirname, 'capture.js'), 'utf8');

function mountedVideo({ offset = 0, now = 2.4, height = 600 } = {}) {
  return {
    currentSrc: 'blob:https://www.instagram.com/fixture',
    currentTime: now, duration: 20, muted: true, volume: 1,
    readyState: 3, videoWidth: 216, videoHeight: 384,
    getBoundingClientRect() { return { width: 350, height, left: 0, right: 350, top: offset, bottom: offset + height }; },
  };
}

function viewFixture(videos, location) {
  let tick;
  const messages = [];
  const window = { ReactNativeWebView: { postMessage: data => messages.push(JSON.parse(data)) } };
  const document = {
    querySelectorAll: () => videos,
    createElement: () => ({
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => 'data:image/jpeg;base64,YQ==',
    }),
  };
  const context = vm.createContext({
    window, document, location, innerHeight: 650, innerWidth: 390, AbortController,
    setInterval(callback) { tick = callback; return 1; }, clearInterval() {},
  });
  const inject = () => vm.runInContext(captureScript, context);
  inject();
  return { window, messages, scan: () => tick(), inject };
}

test('captures rated visible evidence and rejects a stale Reel after a scroll', async () => {
  const location = { hostname: 'www.instagram.com', pathname: '/reels/DjExample/' };
  const videos = [mountedVideo(), mountedVideo({ offset: 620 })];
  const app = viewFixture(videos, location);
  app.scan();
  assert.deepEqual(app.messages, [{ type: 'current', reelId: 'DjExample', token: 1 }]);
  await app.window.reelRatings.rate({ requestId: 'rating', reelId: 'DjExample', token: 1 });
  assert.deepEqual(app.messages.at(-1).evidence.frames, [
    { fraction: 0.12, seconds: 2.4, source: 'playback', jpeg: 'YQ==' },
  ]);
  assert.equal(app.messages.at(-1).evidence.player_muted, true);
  assert.equal(app.messages.at(-1).evidence.audio_status, 'unavailable');

  const replacement = mountedVideo();
  videos.splice(0, 2, replacement);
  app.scan();
  assert.equal(app.messages.at(-1).reelId, null);
  await app.window.reelRatings.rate({ requestId: 'stale', reelId: 'DjExample', token: 1 });
  assert.deepEqual(app.messages.at(-1), { type: 'rating', requestId: 'stale', stale: true });

  location.pathname = '/reels/DjNew/';
  app.scan();
  app.scan();
  assert.deepEqual(app.messages.at(-1), { type: 'current', reelId: 'DjNew', token: 2 });
});

test('reinjects into the same page without resetting the active Reel', () => {
  const location = { hostname: 'www.instagram.com', pathname: '/reels/DjExample/' };
  const app = viewFixture([mountedVideo()], location);
  app.scan();
  const capture = app.window.reelRatings;
  app.inject();
  app.scan();
  assert.equal(app.window.reelRatings, capture);
  assert.deepEqual(app.messages, [{ type: 'current', reelId: 'DjExample', token: 1 }]);
});

test('other Instagram tabs produce no collection messages', () => {
  const app = viewFixture([mountedVideo()], { hostname: 'www.instagram.com', pathname: '/direct/inbox/' });
  app.scan();
  assert.deepEqual(app.messages, []);
});
