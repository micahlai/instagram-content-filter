const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const script = fs.readFileSync(path.join(__dirname, "../extension/filter.js"), "utf8");

function setup(verdicts, { lazy = false, fail = false, motion = false, captionCandidate = null, waitForRating, livePath, reelHost, clock = Date.now, referrer = "" } = {}) {
  const events = new Map();
  const elements = new Map();
  const attrs = new Set();
  const exports = [];
  let current = 0;
  let polls = 0;
  let classified = [];
  const origin = livePath ? "https://www.instagram.com" : "http://127.0.0.1:8765";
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
      if (!elements.has(id)) elements.set(id, {
        addEventListener(_, cb) { this.click = cb; },
        setAttribute(name, value) { this[name] = value; },
      });
      return elements.get(id);
    },
  };
  const loc = { origin, pathname: livePath ?? "/fixture/", assign(pathname) { this.pathname = pathname; } };
  const document = {
    referrer,
    documentElement: { append() {}, setAttribute: name => attrs.add(name), removeAttribute: name => attrs.delete(name) },
    createElement: tag => tag === "a" ? { click() {} } : { attachShadow: () => root, remove() {} },
    querySelectorAll: () => candidates.map(item => item.video),
    addEventListener() {},
  };
  vm.runInNewContext(script, {
    ReelCandidates: {
      discover: () => lazy ? candidates.slice(current, current + 1) : candidates,
      currentIndex: () => lazy ? 0 : current,
      nextNative: (direction = 1) => {
        assert.equal(elements.get("shield").hidden, false);
        const next = current + direction;
        if (next < 0 || next >= candidates.length) return false;
        current = next;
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
      if (message.type === "health") return { engine: livePath ? "MobileCLIP-S2" : "fixture" };
      const index = Number(message.evidence.text);
      classified.push(index);
      if (waitForRating) await waitForRating();
      if (index === captionCandidate && message.evidence.frames.length === 1) {
        return { verdict: "uncertain", text_only: "allow" };
      }
      const verdict = motion && captionCandidate === null && message.evidence.frames.length === 1
        ? "skip" : candidates[index].verdict;
      return fail ? { error: "local classifier unavailable" } : {
        verdict, topic: "art", reason: "desired_topic", queue_ms: 0, model_ms: 84, batch_size: 2,
      };
    } } },
    reelHost, document, location: loc, window: { addEventListener(name, cb) { events.set(name, cb); } },
    Date: { now: clock }, performance: { now: () => ++polls * 20 }, setTimeout: cb => setImmediate(cb),
    setInterval: cb => { events.set("tick", cb); }, AbortController, TextEncoder, Blob,
    URL: class extends URL {
      static createObjectURL(blob) { exports.push(blob); return "blob:metrics"; }
      static revokeObjectURL() {}
    },
  });
  return {
    look: id => elements.get(id), get current() { return current; }, visit(index) { current = index; events.get("tick")(); },
    attrs, candidates, events, classified, exports, loc,
    navigate(pathname) { loc.pathname = pathname; events.get("tick")(); },
  };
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
  assert.match(fixture.look("feed-status").value, /unavailable/);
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

test("Measure mode shows current metrics and confirms the label written to the export", async () => {
  const fixture = setup(["allow", "allow", "skip"]);
  assert.equal(fixture.look("measure").hidden, true);
  await fixture.look("observe").click();
  await flush(5);
  assert.equal(fixture.look("measure").hidden, false);
  assert.equal(fixture.look("controls")["data-mode"], "observe");
  assert.match(fixture.look("feed-status").value, /Measuring Reel 1/);
  assert.equal(fixture.look("model-decision").textContent, "Keep · Art");
  assert.equal(fixture.look("evidence").textContent, "1 frame · caption captured");
  assert.equal(fixture.look("queue").textContent, "0 ms");
  assert.equal(fixture.look("batch").textContent, "84 ms · 2 Reels");
  fixture.look("want").click();
  assert.equal(fixture.look("want")["aria-pressed"], "true");
  assert.equal(fixture.look("skip")["aria-pressed"], "false");
  assert.equal(fixture.look("label-receipt").textContent, "Reel 1 labeled Keep");
  assert.equal(fixture.look("label-count").textContent, "1 keep · 0 skip");
  fixture.look("skip").click();
  assert.equal(fixture.look("want")["aria-pressed"], "false");
  assert.equal(fixture.look("skip")["aria-pressed"], "true");
  assert.equal(fixture.look("label-receipt").textContent, "Reel 1 labeled Skip");
  fixture.visit(1);
  assert.equal(fixture.look("skip")["aria-pressed"], "false");
  assert.match(fixture.look("label-receipt").textContent, /Last labeled Reel 1 as Skip/);
  fixture.look("want").click();
  assert.equal(fixture.look("label-count").textContent, "1 keep · 1 skip");
  fixture.look("export").click();
  const metrics = JSON.parse(await fixture.exports[0].text());
  assert.deepEqual(metrics.rows.map(row => row.userVerdict), ["skip", "allow", undefined]);
  fixture.visit(0);
  assert.equal(fixture.look("skip")["aria-pressed"], "true");
  fixture.look("stop").click();
  assert.equal(fixture.look("measure").hidden, true);
});

test("the current Reel and three mounted previews can be rated concurrently", async () => {
  let finishRatings;
  const blocked = new Promise(resolve => { finishRatings = resolve; });
  const fixture = setup(Array(6).fill("skip"), { waitForRating: () => blocked });
  try {
    await fixture.look("observe").click();
    await flush(3);
    assert.deepEqual(fixture.classified, [0, 1, 2, 3]);
  } finally {
    finishRatings();
  }
  await flush(3);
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

test("a strong caption gets a full check before jumping to a later approved Reel", async () => {
  const fixture = setup(["allow", "allow", "allow"], { motion: true, captionCandidate: 1 });
  await fixture.look("start").click();
  await flush(10);
  fixture.events.get("tick")();
  await flush(5);
  assert.match(fixture.look("feed-status").value, /1\/3 ready/);
  await fixture.look("next").click();
  assert.equal(fixture.current, 1);
  assert.equal(fixture.classified.filter(index => index === 1).length, 2);
  assert.equal(fixture.look("shield").hidden, true);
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

test("measurement can collect frames without controlling native playback", async () => {
  const setup = loadSampler(false);
  let time = 0;
  const src = "blob:https://www.instagram.com/video";
  const video = { paused: false, muted: false, currentSrc: src, readyState: 4, videoWidth: 100, videoHeight: 150,
    get currentTime() { time += 0.15; return time; },
  };
  const result = await setup.capture({ video, text: "Caption", src }, new AbortController().signal, undefined, () => true);
  assert.equal(result.frames.length, 4);
  assert.equal(video.muted, false);
});


test("Instagram direct Reel links stay native and leaving the feed clears the filter", async () => {
  const instagram = setup(["allow", "allow"], { livePath: "/reel/shared-id/" });
  assert.equal(instagram.look("start"), undefined);
  assert.deepEqual(instagram.classified, []);
  instagram.navigate("/reels/");
  await instagram.look("start").click();
  assert.equal(instagram.attrs.has("data-reels-filter-lab"), true);
  instagram.navigate("/reel/shared-id/");
  assert.equal(instagram.attrs.has("data-reels-filter-lab"), false);
});

test("embedded Reels checks limits before moving and records only admitted clips", async () => {
  const calls = [];
  let blocked = false;
  const host = {
    settings: { limitEnabled: true, delayEnabled: true, filterEnabled: false },
    revision: 0,
    async request({ type }) {
      calls.push(type);
      return type === "check" && blocked ? { error: "Wait between Reels." } : { ok: true };
    },
  };
  const live = setup(["skip", "allow"], { livePath: "/reels/", reelHost: host });
  await flush(8);
  assert.deepEqual(calls, ["check", "record"]);
  assert.equal(live.candidates[0].video.paused, false);
  blocked = true;
  await live.look("next").click();
  assert.equal(live.current, 0);
  assert.equal(live.candidates[0].video.paused, false);
  assert.match(live.look("feed-status").value, /Wait between Reels/);
  blocked = false;
  await live.look("next").click();
  assert.equal(live.current, 1);
  assert.deepEqual(calls, ["check", "record", "check", "check", "record"]);
});

test("a shared Reel remains native until an upward swipe opens the controlled feed", () => {
  const host = { settings: { filterEnabled: true }, revision: 0, request() { assert.fail("unexpected admission"); } };
  const live = setup(["allow"], { livePath: "/reel/shared-id/", reelHost: host });
  assert.equal(live.look("start"), undefined);
  live.events.get("touchstart")({ touches: [{ clientY: 200 }] });
  live.events.get("touchend")({
    changedTouches: [{ clientY: 100 }], preventDefault() {}, stopImmediatePropagation() {},
  });
  assert.equal(live.loc.pathname, "/reels/");
});

test("embedded ML rejects the first clip and records only the classifier-approved one", async () => {
  let admitted = 0;
  const host = {
    settings: { filterEnabled: true },
    revision: 0,
    async request(message) {
      if (message.type === "record") admitted++;
      if (message.type === "classify") return {
        verdict: message.evidence.text === "1" ? "allow" : "skip", topic: "art",
      };
      return { ok: true };
    },
  };
  const live = setup(["skip", "allow"], { livePath: "/reels/", reelHost: host });
  await flush(15);
  assert.equal(admitted, 1);
  assert.deepEqual(live.candidates.map(item => item.video.paused), [true, false]);
});

test("with ML disabled, an unavailable next Reel leaves the current clip playing", async () => {
  const calls = [];
  const host = {
    settings: { delayEnabled: true, filterEnabled: false },
    revision: 0,
    async request({ type }) { calls.push(type); return { ok: true }; },
  };
  const live = setup(["allow"], { livePath: "/reels/", reelHost: host });
  await flush(8);
  await live.look("next").click();
  assert.equal(live.candidates[0].video.paused, false);
  assert.equal(live.look("shield").hidden, true);
  assert.match(live.look("feed-status").value, /Instagram did not load the next Reel/);
  assert.deepEqual(calls, ["check", "record", "check"]);
});

test("the center dial switches from finding to countdown and clears at the deadline", async () => {
  let now = 1_000;
  let finishRating;
  const rating = new Promise(resolve => { finishRating = resolve; });
  const host = {
    settings: { filterEnabled: true, delayEnabled: true },
    revision: 0,
    async request({ type }) {
      if (type === "classify") return rating;
      if (type === "check" && now > 1_000) return { error: "Wait between Reels.", until: 4_000 };
      return { ok: true };
    },
  };
  const live = setup(["allow"], { livePath: "/reels/", reelHost: host, clock: () => now });
  await flush(3);
  assert.equal(live.look("progress")["data-state"], "busy");
  assert.equal(live.look("dial-label").textContent, "Finding Reel…");
  finishRating({ verdict: "allow" });
  await flush(8);
  assert.equal(live.look("progress").hidden, true);

  now = 1_500;
  await live.look("next").click();
  assert.equal(live.look("progress")["data-state"], "wait");
  assert.equal(live.look("dial-time").textContent, "3s");
  assert.equal(live.look("dial")["style"], "--progress: 100%");
  assert.equal(live.look("shield").hidden, true);
  now = 2_750;
  live.events.get("tick")();
  assert.equal(live.look("dial-time").textContent, "2s");
  assert.equal(live.look("dial")["style"], "--progress: 50%");
  now = 4_000;
  live.events.get("tick")();
  assert.equal(live.look("progress").hidden, true);
});

test("the Reel limit shows its own countdown and does not try to advance Instagram", async () => {
  const calls = [];
  const host = {
    settings: { limitEnabled: true, filterEnabled: false },
    revision: 0,
    async request({ type }) {
      calls.push(type);
      return { error: "Reel limit reached · 20 watched", until: 6000 };
    },
  };
  const live = setup(["allow", "allow"], { livePath: "/reels/", reelHost: host, clock: () => 1000 });
  await flush(5);
  assert.deepEqual(calls, ["check"]);
  assert.equal(live.current, 0);
  assert.equal(live.look("dial-label").textContent, "Reel limit reached · 20 watched");
  assert.equal(live.look("dial-time").textContent, "5s");
});

test("touches starting in Instagram navigation are left alone while a Reel is gated", async () => {
  const calls = [];
  const host = {
    settings: { delayEnabled: true, filterEnabled: false },
    revision: 0,
    inNavigation: y => y >= 600,
    async request({ type }) {
      calls.push(type);
      return type === "check" ? { error: "Wait between Reels.", until: 4000 } : { ok: true };
    },
  };
  const live = setup(["allow"], { livePath: "/reels/", reelHost: host, clock: () => 1000 });
  await flush(5);
  live.events.get("touchstart")({ touches: [{ clientY: 640 }] });
  live.events.get("touchend")({
    changedTouches: [{ clientY: 550 }],
    preventDefault() { assert.fail("navigation touch was intercepted"); },
    stopImmediatePropagation() { assert.fail("navigation touch was intercepted"); },
  });
  assert.deepEqual(calls, ["check"]);
});

test("DM and Story detail routes bypass controls until a forward swipe enters the gated feed", async () => {
  for (const [source, reload] of [["/direct/t/thread/", false], ["/stories/example/123/", true]]) {
    const calls = [];
    const reelHost = {
      settings: { limitEnabled: true, delayEnabled: true, filterEnabled: true },
      revision: 0,
      async request({ type }) {
        calls.push(type);
        return { error: "Reel limit reached · 20 watched", until: 4000 };
      },
    };
    const details = "/reels/shared-id/";
    const live = setup([], {
      livePath: reload ? details : source, reelHost, clock: () => 1000,
      referrer: reload ? "https://www.instagram.com" + source : "",
    });
    if (!reload) live.navigate(details);
    assert.equal(live.look("start"), undefined);
    assert.deepEqual(calls, []);

    const swipe = (x, y, intercept) => {
      live.events.get("touchstart")({ touches: [{ clientX: 100, clientY: 350 }] });
      live.events.get("touchend")({
        changedTouches: [{ clientX: x, clientY: y }],
        preventDefault() { assert.equal(intercept, true); }, stopImmediatePropagation() {},
      });
    };
    swipe(260, 300, false);
    assert.equal(live.loc.pathname, details);
    swipe(105, 180, true);
    assert.equal(live.loc.pathname, "/reels/");
    live.events.get("tick")();
    await flush(5);
    assert.deepEqual(calls, ["check"]);
    assert.match(live.look("dial-label").textContent, /Reel limit reached/);
  }
});

test("a queued swipe advances automatically at the cooldown deadline", async () => {
  let now = 1000;
  let recorded = 0;
  const live = setup(["allow", "allow"], {
    livePath: "/reels/", clock: () => now,
    reelHost: {
      settings: { delayEnabled: true, filterEnabled: false }, revision: 0,
      async request({ type }) {
        if (type === "record") recorded++;
        if (type === "check" && recorded && now < 4000) return { error: "Wait between Reels.", until: 4000 };
        return { ok: true };
      },
    },
  });
  await flush(6);
  await live.look("next").click();
  assert.equal(live.current, 0);
  now = 4000;
  live.events.get("tick")();
  await flush(6);
  assert.equal(live.current, 1);
  assert.equal(recorded, 2);
});

test("back and forward through already seen Reels do not consume more views", async () => {
  for (const filterEnabled of [false, true]) {
    let charged = 0;
    const live = setup(["allow", "allow", "allow"], {
      livePath: "/reels/",
      reelHost: {
        settings: { delayEnabled: true, filterEnabled }, revision: 0,
        async request({ type }) {
          if (type === "record") charged++;
          return { verdict: "allow", ok: true };
        },
      },
    });
    await flush(10);
    await live.look("next").click();
    assert.equal(live.current, 1);
    live.events.get("touchstart")({ touches: [{ clientX: 20, clientY: 150 }] });
    live.events.get("touchend")({
      changedTouches: [{ clientX: 20, clientY: 300 }], preventDefault() {}, stopImmediatePropagation() {},
    });
    await flush(6);
    assert.equal(live.current, 0);
    await live.look("next").click();
    assert.equal(live.current, 1);
    assert.equal(charged, 2);
  }
});

test("embedded ML preclassifies later mounted Reels in parallel before a swipe", async () => {
  const rated = new Set();
  const releases = [];
  let inFlight = 0;
  let peak = 0;
  const live = setup(["allow", "skip", "skip", "skip", "skip", "allow"], {
    livePath: "/reels/",
    reelHost: {
      settings: { filterEnabled: true }, revision: 0,
      async request({ type, evidence }) {
        if (type !== "classify") return { ok: true };
        const index = Number(evidence.text);
        if (!index) return { verdict: "allow" };
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => releases.push(resolve));
        inFlight--;
        rated.add(index);
        return { verdict: index === 5 ? "allow" : "skip" };
      },
    },
  });
  await flush(8);
  live.events.get("tick")();
  await flush(3);
  assert.equal(peak, 4);
  for (let pass = 0; pass < 3; pass++) {
    releases.splice(0).forEach(resolve => resolve());
    await flush(8);
  }
  assert.ok(rated.has(5));
  assert.equal(live.current, 0);
  await live.look("next").click();
  assert.equal(live.current, 5);
  assert.equal(inFlight, 0);
});

test("an Instagram-driven scroll queues the visible Reel behind the cooldown", async () => {
  let now = 1000;
  let charged = 0;
  const live = setup(["allow", "allow"], {
    livePath: "/reels/", clock: () => now,
    reelHost: {
      settings: { delayEnabled: true, filterEnabled: false }, revision: 0,
      async request({ type }) {
        if (type === "record") charged++;
        if (type === "check" && charged && now < 4000) return { error: "Wait between Reels.", until: 4000 };
        return { ok: true };
      },
    },
  });
  await flush(7);
  live.visit(1);
  await flush(7);
  assert.equal(charged, 1);
  assert.equal(live.look("progress")["data-state"], "wait");
  now = 4000;
  live.events.get("tick")();
  await flush(7);
  assert.equal(charged, 2);
  assert.equal(live.candidates[1].video.paused, false);
  live.visit(0);
  assert.equal(charged, 2);
  assert.equal(live.candidates[0].video.paused, false);
});

test("after timer approval the live feed can open a queued background permalink", async () => {
  const calls = [];
  const live = setup([], {
    livePath: "/reels/",
    reelHost: {
      settings: { filterEnabled: true }, revision: 0,
      async request({ type }) {
        calls.push(type);
        return type === "background-next" ? { path: "/reel/queued-id/" } : { ok: true };
      },
    },
  });
  await flush(5);
  assert.deepEqual(calls, ["check", "background-next", "record"]);
  assert.equal(live.loc.pathname, "/reel/queued-id/");
});

test("checks the background queue again after the foreground scan runs out", async () => {
  const attempts = [];
  const live = setup(["skip"], {
    livePath: "/reels/",
    reelHost: {
      settings: { filterEnabled: true }, revision: 0,
      async request(message) {
        if (message.type === "background-next") {
          attempts.push(message.wait);
          return message.wait ? { path: "/reel/late-match/" } : {};
        }
        return message.type === "classify" ? { verdict: "skip" } : { ok: true };
      },
    },
  });
  await flush(30);
  assert.deepEqual(attempts, [false, true]);
  assert.equal(live.loc.pathname, "/reel/late-match/");
});
