(() => {
  const { discover, currentIndex, sample, nextNative } = ReelCandidates;
  const target = 3;
  const windowSize = 12;
  const scanLimit = 5;
  const workers = 2;
  let session = null;
  let panel;
  let shield;
  let status;
  let startButton;
  let observeButton;
  let nextButton;
  let stopButton;
  let exportButton;
  let revealedVideo;
  let hint = "";
  let lastWheel = 0;
  let touchY;

  const onReels = () => location.origin === "http://127.0.0.1:8765"
    ? location.pathname.startsWith("/fixture/")
    : /^\/reels?(\/|$)/.test(location.pathname);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  function makePanel() {
    panel = document.createElement("div");
    const root = panel.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host { color: #f3f4ef; font: 13px/1.4 system-ui, sans-serif; }
      aside { position: fixed; z-index: 2147483647; left: max(12px, env(safe-area-inset-left));
        bottom: max(12px, env(safe-area-inset-bottom)); max-width: min(360px, calc(100vw - 52px));
        padding: 12px 14px; background: #171a18; border: 1px solid #4d574e; border-radius: 12px; }
      output { display: block; margin: 5px 0 9px; }
      button { font: inherit; color: inherit; background: #293b30; border: 1px solid #6c8773;
        border-radius: 6px; padding: 5px 8px; cursor: pointer; margin: 0 4px 3px 0; }
      button:focus-visible { outline: 2px solid #b1e6bc; }
      button:disabled { opacity: .55; cursor: wait; }
      #shield { position: fixed; z-index: 2147483646; inset: 0; background: #101210; }
    </style><div id="shield" hidden></div><aside aria-label="Reels Filter Lab">
      <strong>Reels Filter Lab</strong><output aria-live="polite"></output>
      <button id="start">Filter Reels</button><button id="observe">Measure feed</button>
      <button id="next" hidden>Next Reel</button><button id="stop" hidden>Stop</button>
      <button id="export" hidden>Export metrics</button>
    </aside>`;
    shield = root.getElementById("shield");
    status = root.querySelector("output");
    startButton = root.getElementById("start");
    observeButton = root.getElementById("observe");
    nextButton = root.getElementById("next");
    stopButton = root.getElementById("stop");
    exportButton = root.getElementById("export");
    startButton.addEventListener("click", () => start("filter"));
    observeButton.addEventListener("click", () => start("observe"));
    nextButton.addEventListener("click", () => advance(session, false));
    stopButton.addEventListener("click", stop);
    exportButton.addEventListener("click", exportMetrics);
    document.documentElement.append(panel);
    render();
  }

  function render() {
    if (!panel) return;
    const active = session;
    shield.hidden = !active?.covered;
    startButton.hidden = observeButton.hidden = !!active;
    stopButton.hidden = !active;
    nextButton.hidden = active?.mode !== "filter";
    nextButton.disabled = Boolean(active?.moving);
    exportButton.hidden = !active?.rows.length;
    let line = hint || "Start filtering or measure evidence on the regular feed.";
    if (active) {
      const current = active.records.get(active.currentKey);
      const count = `${Math.min(active.ready, target)}/${target} ready ahead · ${active.finished} rated`;
      const prefix = active.engine === "fixture" ? "Demo · " : "";
      const action = active.notice || (active.moving ? "Finding an approved Reel…" : "");
      const reel = current ? `Reel ${current.index} · ${current.verdict || "checking"}` : "Waiting for Reel cards";
      line = `${prefix}${action || reel} · ${count}`;
    }
    if (status.value !== line) status.value = line;
  }

  async function start(mode) {
    if (session || startButton.disabled) return;
    startButton.disabled = observeButton.disabled = true;
    hint = "Connecting to the local classifier…";
    render();
    const health = await browser.runtime.sendMessage({ type: "health" }).catch(() => null);
    if (!onReels() || !panel) return;
    startButton.disabled = observeButton.disabled = false;
    if (!health?.engine) {
      hint = health?.error || "Start the local classifier and try again.";
      render();
      return;
    }
    if (health.engine === "fixture" && location.origin !== "http://127.0.0.1:8765") {
      hint = "Demo mode runs on the local fixture. Start the server without --demo for Instagram.";
      render();
      return;
    }
    session = {
      mode, engine: health.engine, records: new Map(), rows: [], transitions: [],
      controller: new AbortController(), jobs: 0, finished: 0, ready: 0,
      currentKey: "", approvedKey: "", covered: mode === "filter", moving: false, notice: "",
    };
    hint = "";
    if (mode === "filter") {
      document.documentElement.setAttribute("data-reels-filter-lab", "");
      advance(session, true);
    }
    else tick();
  }

  function stop() {
    if (!session) return;
    const previous = session;
    session = null;
    previous.controller.abort();
    document.documentElement.removeAttribute("data-reels-filter-lab");
    revealedVideo?.removeAttribute("data-reels-filter-approved");
    revealedVideo = null;
    if (previous.mode === "filter") {
      const resume = () => {
        if (session || !onReels()) return;
        const candidates = discover();
        candidates[currentIndex(candidates)]?.video.play().catch(() => {});
      };
      if (previous.nativePlayback) previous.nativePlayback.then(resume, resume);
      else resume();
    }
    render();
  }

  function register(active, candidate, ahead) {
    let row = active.records.get(candidate.key);
    if (!row) {
      row = { index: active.rows.length + 1, firstSeenAhead: ahead, firstAt: performance.now() };
      active.rows.push(row);
      active.records.set(candidate.key, row);
    }
    return row;
  }

  function schedule(active, candidate, ahead) {
    const row = register(active, candidate, ahead);
    const signature = JSON.stringify([candidate.src, candidate.poster, candidate.text]);
    const nowReadable = !ahead && candidate.video.readyState >= 2 && !row.frameCount &&
      row.firstMeasurement?.frameCount === 0 && !row.retriedCurrent && !row.error;
    const refine = !ahead && active.mode === "filter" && active.moving && active.covered &&
      row.nativeSignature !== signature && row.verdict !== "allow" && (row.frameCount ?? 0) < 3 && !row.error;
    if (row.signature === signature && row.promise && (row.pending || (!nowReadable && !refine))) return row.promise;
    if (row.pending || active.jobs >= workers) return null;
    if (nowReadable) row.retriedCurrent = true;
    row.signature = signature;
    row.pending = true;
    delete row.verdict;
    delete row.error;
    const started = performance.now();
    active.jobs++;
    const withNativePlayback = refine ? async capture => {
      const { video } = candidate;
      if (session !== active || !active.moving || !active.covered ||
          active.currentKey !== candidate.key || active.samplingVideo) return false;
      row.nativeSignature = signature;
      row.sampledNativeMotion = true;
      active.samplingVideo = video;
      video.setAttribute("data-reels-filter-sampling", "");
      try {
        active.nativePlayback = capture();
        await active.nativePlayback;
      } finally {
        active.nativePlayback = null;
        video.removeAttribute("data-reels-filter-sampling");
        active.samplingVideo = null;
      }
      return true;
    } : undefined;
    row.promise = (async () => {
      const evidence = await sample(candidate, active.controller.signal, withNativePlayback);
      if (active.controller.signal.aborted) return;
      if (refine) row.nativeSignature = signature;
      const sampledAt = performance.now();
      const sampledAhead = row.firstCurrentAt === undefined;
      const result = await browser.runtime.sendMessage({
        type: "classify", evidence: { text: evidence.text, frames: evidence.frames, poster: evidence.poster },
      });
      if (active.controller.signal.aborted) return;
      Object.assign(row, {
        measuredAhead: sampledAhead, classifiedAhead: row.firstCurrentAt === undefined,
        frameCount: evidence.frames.length,
        hasText: Boolean(evidence.text), hasPoster: Boolean(evidence.poster), issues: evidence.issues,
        textLength: evidence.text.length, textSource: evidence.text ? evidence.textSource : undefined,
        captureMs: Math.round(sampledAt - started),
        classifierMs: Math.round(performance.now() - sampledAt),
        evidenceBytes: new TextEncoder().encode(JSON.stringify(evidence)).length,
        verdict: result?.verdict || "uncertain", topic: result?.topic,
        decisionReason: result?.reason, score: result?.score, margin: result?.margin,
        textOnly: result?.text_only, visualOnly: result?.visual_only,
        aiDisclosure: result?.ai_disclosure, error: result?.error,
      });
      row.firstMeasurement ??= {
        sampledAhead, classifiedAhead: row.classifiedAhead, frameCount: row.frameCount,
        hasText: row.hasText, hasPoster: row.hasPoster, verdict: row.verdict, decisionReason: row.decisionReason,
      };
    })().catch(() => {
      row.verdict = "uncertain";
      row.error = "Evidence capture failed.";
    }).finally(() => {
      active.jobs--;
      if (!row.counted && row.verdict) { active.finished++; row.counted = true; }
      row.pending = false;
    });
    return row.promise;
  }

  function verified(active, candidate) {
    const row = active.records.get(candidate?.key);
    return row?.verdict === "allow" &&
      row.signature === JSON.stringify([candidate.src, candidate.poster, candidate.text]);
  }

  function inspect(active) {
    const candidates = discover();
    const index = currentIndex(candidates);
    const current = candidates[index];
    const ahead = index < 0 ? [] : candidates.slice(index + 1, index + 1 + windowSize);
    active.currentKey = current?.key || "";
    if (current) {
      const row = register(active, current, false);
      if (row.firstCurrentAt === undefined) {
        row.firstCurrentAt = performance.now();
        row.mountedAheadWhenCurrent = ahead.length;
      }
      schedule(active, current, false);
    }
    for (const candidate of ahead) register(active, candidate, true);
    active.ready = ahead.filter(candidate => verified(active, candidate)).length;
    if (active.ready < target) {
      for (const candidate of ahead) {
        if (active.jobs >= workers) break;
        schedule(active, candidate, true);
      }
    }
    return { current, ahead, index };
  }

  function protect(active, current) {
    if (active.mode !== "filter") return;
    active.covered = active.moving || !verified(active, current) || current.key !== active.approvedKey;
    const visible = active.covered ? null : current.video;
    if (visible !== revealedVideo) {
      revealedVideo?.removeAttribute("data-reels-filter-approved");
      visible?.setAttribute("data-reels-filter-approved", "");
      revealedVideo = visible;
    }
    if (active.covered) {
      for (const video of document.querySelectorAll("video")) {
        if (!video.paused && (video !== active.samplingVideo || !video.muted)) video.pause();
      }
    }
  }

  async function advance(active, includeCurrent) {
    if (!active || active.moving || active.mode !== "filter") return;
    const began = performance.now();
    const before = active.ready;
    let steps = 0;
    let result = "exhausted";
    let shown;
    const checked = new Map();
    if (active.notice) {
      // Allow recovery from a disconnected server without re-rating successful decisions.
      for (const row of active.rows) if (row.error && !row.pending) row.promise = null;
    }
    active.moving = true;
    active.covered = true;
    active.notice = "";
    active.approvedKey = "";
    protect(active);
    render();
    try {
      let state = inspect(active);
      protect(active, state.current);
      while (session === active && performance.now() - began < 22000) {
        if (!includeCurrent || !state.current) {
          const candidate = state.ahead.find(item => verified(active, item)) || state.ahead[0];
          const from = state.current?.key;
          if (candidate) candidate.video.scrollIntoView({ block: "center", behavior: "instant" });
          else if (!state.current || !nextNative()) {
            for (let retry = 0; !state.current && retry < 12 && session === active; retry++) {
              await delay(160);
              state = inspect(active);
            }
            if (state.current && !from) { includeCurrent = true; continue; }
            break;
          }
          steps++;
          for (let retry = 0; retry < 10 && session === active; retry++) {
            state = inspect(active);
            if (state.current?.key && state.current.key !== from) break;
            await delay(110);
          }
          if (!state.current || state.current.key === from) break;
        }
        includeCurrent = false;
        if (!state.current) break;
        const checking = state.current;
        const pending = schedule(active, checking, false);
        if (pending) await pending;
        else { await delay(110); includeCurrent = true; state = inspect(active); continue; }
        if (session !== active) return;
        state = inspect(active);
        const row = active.records.get(checking.key);
        if (row?.verdict) checked.set(row.index, { verdict: row.verdict, frames: row.frameCount });
        if (verified(active, state.current) && state.current.key === checking.key) {
          shown = state.current;
          result = "shown";
          break;
        }
        const error = row?.error;
        if (error) { active.notice = error; result = "classifier-error"; break; }
        if (state.current?.key === checking.key && row?.pending) { includeCurrent = true; continue; }
        if (steps >= scanLimit) break;
      }
    } finally {
      if (session === active) {
        active.moving = false;
        if (shown) {
          active.approvedKey = shown.key;
          protect(active, shown);
          shown.video.play().catch(() => {});
        } else {
          const uncertain = [...checked.values()].filter(item => item.verdict === "uncertain").length;
          active.notice ||= checked.size
            ? `No match in ${checked.size} checked · ${uncertain} uncertain. Next Reel continues scanning.`
            : "Could not reach another Reel. Next Reel retries the scan.";
        }
        active.transitions.push({
          fromReady: before, steps, result, ms: Math.round(performance.now() - began),
          checked: [...checked].map(([index, data]) => ({ index, ...data })),
        });
        render();
      }
    }
  }

  function exportMetrics() {
    const active = session;
    if (!active) return;
    const { mode, engine, transitions } = active;
    const rows = active.rows.map(({ signature, nativeSignature, promise, firstAt, firstCurrentAt, counted, ...row }) => ({
      ...row, msUntilCurrent: firstCurrentAt === undefined ? null : Math.round(firstCurrentAt - firstAt),
    }));
    const blob = new Blob([JSON.stringify({ version: 1, mode, engine, rows, transitions }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = Object.assign(document.createElement("a"), { href: url, download: "reels-filter-metrics.json" });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function tick() {
    if (!onReels()) {
      stop();
      panel?.remove();
      panel = null;
      hint = "";
      return;
    }
    if (!panel) makePanel();
    if (session) {
      const { current } = inspect(session);
      protect(session, current);
      render();
    }
  }

  function gate(event) {
    if (session?.mode !== "filter") return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  window.addEventListener("wheel", event => {
    if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) && gate(event) && event.deltaY > 0 &&
        performance.now() - lastWheel > 350) {
      lastWheel = performance.now();
      advance(session, false);
    }
  }, { capture: true, passive: false });
  window.addEventListener("keydown", event => {
    if (event.composedPath()[0]?.matches?.("input, textarea, select, [contenteditable], button")) return;
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
    if (gate(event) && !event.repeat && !event.shiftKey && ["ArrowDown", "PageDown", " "].includes(event.key)) {
      advance(session, false);
    }
  }, true);
  window.addEventListener("touchstart", event => { touchY = event.touches.length === 1 ? event.touches[0].clientY : null; },
    { capture: true, passive: true });
  window.addEventListener("touchmove", event => {
    if (touchY != null && event.touches.length === 1 && Math.abs(touchY - event.touches[0].clientY) > 12) gate(event);
  }, { capture: true, passive: false });
  window.addEventListener("touchend", event => {
    if (touchY != null && event.changedTouches.length && touchY - event.changedTouches[0].clientY > 36 && gate(event)) {
      advance(session, false);
    }
    touchY = null;
  }, { capture: true, passive: false });
  window.addEventListener("scroll", () => {
    if (session?.mode === "filter") {
      const candidates = discover();
      protect(session, candidates[currentIndex(candidates)]);
      render();
    }
  }, true);
  function pauseUnapproved(event) {
    const video = event.target;
    if (session?.mode === "filter" && session.covered && video instanceof HTMLVideoElement &&
        (video !== session.samplingVideo || !video.muted)) video.pause();
  }
  document.addEventListener("play", pauseUnapproved, true);
  document.addEventListener("volumechange", pauseUnapproved, true);
  tick();
  setInterval(tick, 240);
})();
