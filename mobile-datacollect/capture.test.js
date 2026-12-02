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

function viewFixture(videos, location, setup = {}) {
  let tick;
  const messages = [];
  const window = { ...setup.window, ReactNativeWebView: { postMessage: data => messages.push(JSON.parse(data)) } };
  const document = {
    querySelectorAll: () => videos,
    createElement: setup.createElement || (() => ({
      getContext: () => ({ drawImage() {} }),
      toDataURL: () => 'data:image/jpeg;base64,YQ==',
    })),
  };
  const context = vm.createContext({
    ...setup.globals, window, document, location, innerHeight: 650, innerWidth: 390, AbortController,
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

test('records canvas, seek and audio failures while continuing to later frame points', async () => {
  const location = new URL('https://www.instagram.com/reels/TestReel/');
  const video = mountedVideo();
  video.currentSrc = 'https://cdninstagram.com/example.mp4';
  const copy = new EventTarget();
  Object.assign(copy, { duration: 20, readyState: 4, videoWidth: 216, videoHeight: 384,
    load() {}, removeAttribute() {} });
  let position = 0;
  Object.defineProperties(copy, {
    src: { set() { setTimeout(() => copy.dispatchEvent(new Event('loadedmetadata')), 0); } },
    currentTime: {
      get() { return position; },
      set(value) {
        position = value;
        if (value > 3) setTimeout(() => copy.dispatchEvent(new Event('seeked')), 0);
      },
    },
  });
  const app = viewFixture([video], location, {
    globals: { URL, clearTimeout, performance, fetch: async () => { throw new Error('offline'); },
      setTimeout: (callback, ms) => setTimeout(callback, Math.max(1, ms / 100)) },
    window: { OfflineAudioContext: class {} },
    createElement: name => name === 'video' ? copy : {
      getContext: () => ({ drawImage(source) {
        if (source === video) throw Object.assign(new Error(), { name: 'SecurityError' });
      } }),
      toDataURL: () => 'data:image/jpeg;base64,YQ==',
    },
  });
  app.scan();
  await new Promise(resolve => setTimeout(resolve, 60));
  await app.window.reelRatings.rate({ requestId: 'rating', reelId: 'TestReel', token: 1 });
  const evidence = app.messages.at(-1).evidence;
  assert.deepEqual(evidence.frames.map(frame => frame.fraction), [0.34, 0.58, 0.82]);
  assert.deepEqual(evidence.capture_diagnostics, {
    source_kind: 'https', seek_issue: 'seeked_timeout', playback_issue: 'canvas_security',
    audio_issue: 'audio_fetch', preparation: 'finished', frame_input: 'direct',
  });
  app.window.reelRatings.stop();
});

test('fetches media once and uses the response for both frame seeking and audio', async () => {
  const location = new URL('https://www.instagram.com/reels/TestReel/');
  const video = mountedVideo();
  video.currentSrc = 'https://cdninstagram.com/shared.mp4';
  const copy = new EventTarget();
  Object.assign(copy, { duration: 20, readyState: 4, videoWidth: 216, videoHeight: 384,
    load() {}, removeAttribute() {} });
  let requests = 0;
  let revoked;
  let position = 0;
  Object.defineProperties(copy, {
    src: { set(value) {
      assert.equal(value, 'blob:local-copy');
      setTimeout(() => copy.dispatchEvent(new Event('loadedmetadata')), 0);
    } },
    currentTime: { get() { return position; }, set(value) {
      position = value;
      setTimeout(() => copy.dispatchEvent(new Event('seeked')), 0);
    } },
  });
  class BrowserURL extends URL {
    static createObjectURL(blob) {
      assert.equal(blob.size, 3);
      return 'blob:local-copy';
    }
    static revokeObjectURL(url) { revoked = url; }
  }
  const app = viewFixture([video], location, {
    globals: { URL: BrowserURL, Blob, btoa, clearTimeout, performance, setTimeout,
      fetch: async () => {
        requests++;
        return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'video/mp4' } });
      } },
    window: { OfflineAudioContext: class {
      async decodeAudioData(bytes) {
        assert.equal(bytes.byteLength, 3);
        return { length: 16000, sampleRate: 16000, numberOfChannels: 1,
          getChannelData: () => new Float32Array(16000) };
      }
    } },
    createElement: name => name === 'video' ? copy : {
      getContext: () => ({ drawImage(source) {
        if (source === video) throw Object.assign(new Error(), { name: 'SecurityError' });
      } }),
      toDataURL: () => 'data:image/jpeg;base64,YQ==',
    },
  });
  app.scan();
  await new Promise(resolve => setTimeout(resolve, 75));
  await app.window.reelRatings.rate({ requestId: 'rating', reelId: 'TestReel', token: 1 });
  const evidence = app.messages.at(-1).evidence;
  assert.equal(requests, 1);
  assert.equal(revoked, 'blob:local-copy');
  assert.equal(evidence.frames.length, 4);
  assert.equal(evidence.audio_status, 'captured');
  assert.equal(evidence.capture_diagnostics.frame_input, 'local_blob');
  app.window.reelRatings.stop();
});

test('aborts a prefetch when a different Reel becomes visible', () => {
  const location = new URL('https://www.instagram.com/reels/TestReel/');
  const first = mountedVideo();
  first.currentSrc = 'blob:https://not-instagram.test/not-readable';
  const upcoming = mountedVideo({ offset: 620 });
  upcoming.currentSrc = 'https://cdninstagram.com/prefetch.mp4';
  const videos = [first, upcoming];
  const requests = [];
  const app = viewFixture(videos, location, {
    globals: { URL, clearTimeout, performance, setTimeout,
      fetch: (url, { signal }) => {
        requests.push({ url, signal });
        return new Promise((_, reject) => signal.addEventListener('abort', reject, { once: true }));
      } },
  });
  const replacement = mountedVideo();
  replacement.currentSrc = 'https://cdninstagram.com/active.mp4';
  location.pathname = '/reels/NextReel/';
  videos.splice(0, 1, replacement);
  app.scan();
  assert.deepEqual(requests.map(request => request.url), [
    'https://cdninstagram.com/prefetch.mp4', 'https://cdninstagram.com/active.mp4',
  ]);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal.aborted, false);
  app.window.reelRatings.stop();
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
