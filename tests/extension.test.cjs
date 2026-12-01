const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(path.join(__dirname, "../extension/filter.js"), "utf8");

function setup(verdicts, { lazy = false, fail = false, motion = false } = {}) {
  const events = new Map();
  const elements = new Map();
  const attrs = new Set();
  let current = 0;
  let polls = 0;
  let classified = [];
  const origin = "http://127.0.0.1:8765";
  const candidates = verdicts.map((verdict, index) => {
    const video = {
      paused: true, readyState: 2, attrs: new Set(),
      pause() { this.paused = true; },
      async play() { this.paused = false; },
      scrollIntoView() { assert.equal(elements.get("shield").hidden, false); current = index; },
      setAttribute(name) { this.attrs.add(name); },
      removeAttribute(name) { this.attrs.delete(name); },
    };
    return { key: `reel-${index}`, video, src: `sample-${index}.mp4`, text: String(index), verdict };
  });
  const root = {
    set innerHTML(_) {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener(_, cb) { this.click = cb; } });
      return elements.get(id);
    },
    querySelector() { return this.getElementById("output"); },
  };
  const loc = { origin, pathname: "/fixture/" };
  const document = {
    documentElement: { append() {}, setAttribute: name => attrs.add(name), removeAttribute: name => attrs.delete(name) },
    createElement: () => ({ attachShadow: () => root, remove() {} }),
    querySelectorAll: () => candidates.map(item => item.video),
    addEventListener() {},
  };
  vm.runInNewContext(script, {
    ReelCandidates: {
      discover: () => lazy ? candidates.slice(current, current + 1) : candidates,
      currentIndex: () => lazy ? 0 : current,
      nextNative: () => {
        assert.equal(elements.get("shield").hidden, false);
        if (current + 1 === candidates.length) return false;
        current++;
        return true;
      },
      sample: async ({ text }, _signal, withNativePlayback) => {
        const frames = ["image"];
        if (motion && withNativePlayback) await withNativePlayback(() => {
          assert.equal(elements.get("shield").hidden, false);
          frames.push("image-2", "image-3");
        });
        return { text, frames, poster: "", issues: [] };
      },
    },
    browser: { runtime: { sendMessage: async message => {
      if (message.type === "health") return { engine: "fixture" };
      const index = Number(message.evidence.text);
      classified.push(index);
      const verdict = motion && message.evidence.frames.length === 1 ? "skip" : candidates[index].verdict;
      return fail ? { error: "local classifier unavailable" } : { verdict };
    } } },
    document, location: loc, window: { addEventListener(name, cb) { events.set(name, cb); } },
    performance: { now: () => ++polls * 20 }, setTimeout: cb => setImmediate(cb),
    setInterval: cb => { events.set("tick", cb); }, AbortController, TextEncoder,
  });
  return { look: id => elements.get(id), get current() { return current; }, attrs, candidates, events, classified };
}

const flush = async times => {
  for (let step = 0; step < times; step++) await new Promise(resolve => setImmediate(resolve));
};

for (const lazy of [false, true]) {
  test(`skips rejected Reels and reveals only approved video (${lazy ? "gated scan" : "preloaded"})`, async () => {
    const fixture = setup(["skip", "allow", "uncertain", "allow"], { lazy });
    await fixture.look("start").click();
    await flush(15);
    assert.equal(fixture.current, 1);
    assert.equal(fixture.look("shield").hidden, true);
    assert.deepEqual(fixture.candidates.map(item => !item.video.paused), [false, true, false, false]);
    for (let index = 0; index < 3; index++) { fixture.events.get("tick")(); await flush(3); }
    await fixture.look("next").click();
    assert.equal(fixture.current, 3);
    assert.equal(fixture.candidates[3].video.attrs.has("data-reels-filter-approved"), true);
    assert.equal(fixture.candidates[1].video.attrs.has("data-reels-filter-approved"), false);
    fixture.look("stop").click();
    assert.equal(fixture.attrs.has("data-reels-filter-lab"), false);
    assert.equal(fixture.candidates[3].video.attrs.has("data-reels-filter-approved"), false);
  });
}

test("classifier failure leaves the feed covered and Stop releases it", async () => {
  const fixture = setup(["allow", "allow"], { fail: true });
  await fixture.look("start").click();
  await flush(5);
  assert.equal(fixture.look("shield").hidden, false);
  assert.match(fixture.look("output").value, /unavailable/);
  fixture.look("stop").click();
  assert.equal(fixture.look("shield").hidden, true);
});

test("measurement mode never covers or advances the feed", async () => {
  const fixture = setup(["skip", "allow", "allow"]);
  await fixture.look("observe").click();
  await flush(5);
  assert.equal(fixture.current, 0);
  assert.equal(fixture.look("shield").hidden, true);
  assert.ok(fixture.classified.includes(1));
  assert.equal(fixture.attrs.size, 0);
});

test("a single-frame skip is re-rated under cover when the Reel becomes current", async () => {
  const fixture = setup(["allow", "allow", "allow"], { motion: true });
  await fixture.look("start").click();
  await flush(10);
  assert.equal(fixture.current, 0);
  assert.equal(fixture.look("shield").hidden, true);
  assert.equal(fixture.classified.filter(index => index === 1).length, 1);
  await fixture.look("next").click();
  assert.equal(fixture.current, 1);
  assert.equal(fixture.classified.filter(index => index === 1).length, 2);
  assert.equal(fixture.look("shield").hidden, true);
  assert.equal(fixture.candidates[1].video.attrs.has("data-reels-filter-sampling"), false);
});

const sampler = fs.readFileSync(path.join(__dirname, "../extension/candidates.js"), "utf8");

function loadSampler(blocked) {
  let copiedVideo;
  const document = {
    createElement(tag) {
      if (tag === "canvas") return {
        getContext() { return { drawImage(media) { this.owner.frame = media.currentTime; }, owner: this }; },
        toDataURL() { return `data:image/jpeg;base64,frame-at-${this.frame}`; },
      };
      copiedVideo = new EventTarget();
      Object.assign(copiedVideo, { duration: 10, videoWidth: 216, videoHeight: 384, readyState: 4,
        removeAttribute() { this.released = true; }, load() {} });
      let time = 0;
      Object.defineProperties(copiedVideo, {
        src: { set() { queueMicrotask(() => this.dispatchEvent(new Event(blocked ? "error" : "loadedmetadata"))); } },
        currentTime: {
          get() { return time; },
          set(value) { time = value; queueMicrotask(() => this.dispatchEvent(new Event("seeked"))); },
        },
      });
      return copiedVideo;
    },
  };
  const capture = vm.runInNewContext(`${sampler}\nReelCandidates.sample`, {
    location: { origin: "https://www.instagram.com" }, document, URL, AbortSignal, setTimeout, clearTimeout,
  });
  return { capture, get copiedVideo() { return copiedVideo; } };
}

test("evidence sampler seeks across readable media without changing native playback", async () => {
  const setup = loadSampler(false);
  const video = { readyState: 1, currentTime: 0 };
  const evidence = await setup.capture({ video, text: "Caption", src: "https://media.example/sample.mp4" },
    new AbortController().signal);
  assert.equal(evidence.frames.length, 4);
  assert.equal(new Set(evidence.frames).size, 4);
  assert.equal(video.currentTime, 0);
  assert.equal(setup.copiedVideo.crossOrigin, "anonymous");
  assert.equal(setup.copiedVideo.released, true);
});

test("media blocked by browser rules is measurable as a capture failure", async () => {
  const setup = loadSampler(true);
  const evidence = await setup.capture({ video: { readyState: 1 }, text: "Caption", src: "https://media.example/video" },
    new AbortController().signal);
  assert.equal(evidence.frames.length, 0);
  assert.equal(evidence.issues[0], "detached-video-unreadable-or-timeout");
  assert.equal(setup.copiedVideo.released, true);
});

test("a non-reloadable Reel can be sampled in its mounted player without leaving it unmuted", async () => {
  const setup = loadSampler(false);
  let time = 0;
  let playing = false;
  const video = { muted: false, readyState: 4, videoWidth: 100, videoHeight: 150,
    get currentTime() { if (playing) time += 0.15; return time; },
    set currentTime(value) { time = value; },
    seekable: { length: 1, start: () => 0, end: () => 5 },
    async play() { assert.equal(this.muted, true); playing = true; },
    pause() { playing = false; },
  };
  const result = await setup.capture({ video, text: "Caption", src: "blob:https://www.instagram.com/video" },
    new AbortController().signal, async capture => { await capture(); return true; });
  assert.equal(result.frames.length, 4);
  assert.ok(result.issues.includes("non-reloadable-source"));
  assert.equal(setup.copiedVideo, undefined);
  assert.equal(video.currentTime, 0);
  assert.equal(video.muted, false);
  assert.equal(playing, false);
});
