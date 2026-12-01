(() => {
  const { discover, currentIndex, sample, nextNative } = ReelCandidates;
  const target = 3;
  const windowSize = 12;
  const scanLimit = 5;
  const workers = 4;
  let session = null;
  let panel;
  let controls;
  let shield;
  let status;
  let measure;
  let measurements;
  let startButton;
  let observeButton;
  let nextButton;
  let stopButton;
  let exportButton;
  let wantButton;
  let skipButton;
  let revealedVideo;
  let hint = "";
  let lastWheel = 0;
  let touchY;

  const onReels = () => location.origin === "http://127.0.0.1:8765"
    ? location.pathname.startsWith("/fixture/")
    : /^\/reels?(\/|$)/.test(location.pathname);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const verdictNames = { allow: "Keep", skip: "Skip", uncertain: "Uncertain" };
  const topicNames = {
    art: "Art", filmmaking: "Filmmaking", faith: "Faith", low_value: "Low value",
    unwanted: "Unwanted", unrelated: "Unrelated", ai_disclosure: "AI disclosure",
  };
  const reasonNames = {
    desired_topic: "Wanted topic", other_topic: "Outside your topics", close_topics: "Close topic scores",
    caption_supported_topic: "Strong caption signal", low_score: "Weak topic signal",
    no_video_frame: "No readable video frame", ai_disclosure: "AI disclosure found",
  };

  function makePanel() {
    panel = document.createElement("div");
    const root = panel.attachShadow({ mode: "closed" });
    root.innerHTML = `<style>
      :host { color: #f3f4ef; font: 13px/1.4 system-ui, sans-serif; }
      aside { box-sizing: border-box; position: fixed; z-index: 2147483647; left: max(12px, env(safe-area-inset-left));
        bottom: max(12px, env(safe-area-inset-bottom)); max-width: min(360px, calc(100vw - 52px));
        padding: 12px 14px; background: #171a18; border: 1px solid #4d574e; border-radius: 12px; }
      aside[data-mode="observe"] { left: auto; right: max(12px, env(safe-area-inset-right));
        top: max(12px, env(safe-area-inset-top)); bottom: auto;
        width: 292px; max-width: calc(100vw - 24px); max-height: calc(100dvh - 24px); overflow: auto; }
      output { display: block; margin: 5px 0 9px; }
      button { font: inherit; color: inherit; background: #293b30; border: 1px solid #6c8773;
        border-radius: 6px; padding: 5px 8px; cursor: pointer; margin: 0 4px 3px 0; }
      button:focus-visible { outline: 2px solid #b1e6bc; }
      button:disabled { opacity: .55; cursor: default; }
      .label-actions { display: grid; gap: 6px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .label-actions button { margin: 0; min-height: 34px; }
      #want[aria-pressed="true"] { background: #b1e6bc; border-color: #b1e6bc; color: #172b1d; font-weight: 700; }
      #skip[aria-pressed="true"] { background: #f2ce9c; border-color: #f2ce9c; color: #322218; font-weight: 700; }
      #label-receipt { margin: 6px 0 10px; color: #b7c0b9; overflow-wrap: anywhere; }
      #label-receipt[data-label="allow"] { color: #b1e6bc; }
      #label-receipt[data-label="skip"] { color: #f2ce9c; }
      dl { margin: 0 0 10px; border-top: 1px solid #414a42; padding-top: 7px;
        display: grid; gap: 5px 8px; grid-template-columns: auto minmax(0, 1fr); font-variant-numeric: tabular-nums; }
      dt { color: #b7c0b9; }
      dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
      #model-detail { display: block; color: #b7c0b9; }
      @media (max-width: 760px) {
        aside[data-mode="observe"] { top: auto; bottom: max(12px, env(safe-area-inset-bottom));
          max-height: min(52dvh, calc(100dvh - 24px)); }
      }
      #shield { position: fixed; z-index: 2147483646; inset: 0; background: #101210; }
    </style><div id="shield" hidden></div><aside id="controls" aria-label="Reels Filter Lab">
      <strong>Reels Filter Lab</strong><output id="feed-status" aria-live="polite"></output>
      <button id="start">Filter Reels</button><button id="observe">Measure feed</button>
      <section id="measure" aria-label="Live measurement metrics" hidden>
        <div class="label-actions">
          <button id="want" aria-pressed="false">Keep this</button>
          <button id="skip" aria-pressed="false">Skip this</button>
        </div>
        <p id="label-receipt" role="status"></p>
        <dl>
          <dt>Model decision</dt><dd><strong id="model-decision"></strong><small id="model-detail"></small></dd>
          <dt>Evidence</dt><dd id="evidence"></dd>
          <dt>Capture</dt><dd id="capture"></dd>
          <dt>Classifier round trip</dt><dd id="round-trip"></dd>
          <dt>Server queue</dt><dd id="queue"></dd>
          <dt>Batch compute</dt><dd id="batch"></dd>
          <dt>Lookahead</dt><dd id="lookahead"></dd>
          <dt>Session</dt><dd id="rating-count"></dd>
          <dt>Your labels</dt><dd id="label-count"></dd>
        </dl>
      </section>
      <button id="next" hidden>Next Reel</button><button id="stop" hidden>Stop</button>
      <button id="export" hidden>Export metrics</button>
    </aside>`;
    shield = root.getElementById("shield");
    controls = root.getElementById("controls");
    status = root.getElementById("feed-status");
    measure = root.getElementById("measure");
    measurements = Object.fromEntries([
      "label-receipt", "model-decision", "model-detail", "evidence", "capture", "round-trip",
      "queue", "batch", "lookahead", "rating-count", "label-count",
    ].map(id => [id, root.getElementById(id)]));
    startButton = root.getElementById("start");
    observeButton = root.getElementById("observe");
    nextButton = root.getElementById("next");
    stopButton = root.getElementById("stop");
    exportButton = root.getElementById("export");
    wantButton = root.getElementById("want");
    skipButton = root.getElementById("skip");
    startButton.addEventListener("click", () => start("filter"));
    observeButton.addEventListener("click", () => start("observe"));
    nextButton.addEventListener("click", () => advance(session, false));
    stopButton.addEventListener("click", stop);
    exportButton.addEventListener("click", exportMetrics);
    wantButton.addEventListener("click", () => labelCurrent("allow"));
    skipButton.addEventListener("click", () => labelCurrent("skip"));
    document.documentElement.append(panel);
    render();
  }

  function renderMeasurements(active, current) {
    wantButton.disabled = skipButton.disabled = !current;
    const label = current?.userVerdict;
    wantButton.setAttribute("aria-pressed", String(label === "allow"));
    skipButton.setAttribute("aria-pressed", String(label === "skip"));
    measurements["label-receipt"].setAttribute("data-label", label || "");
    const previous = active.lastLabel;
    const receipt = label ? `Reel ${current.index} labeled ${verdictNames[label]}`
      : previous ? `${current ? "Unlabeled. " : ""}Last labeled Reel ${previous.index} as ${verdictNames[previous.verdict]}.`
        : current ? "Choose a label for this Reel." : "Scroll to a Reel to label it.";
    const sample = current?.pending ? undefined : current;
    const verdict = verdictNames[sample?.verdict];
    const topic = topicNames[sample?.topic];
    const ms = value => Number.isFinite(value) ? `${value} ms` : "—";
    let keeps = 0;
    let skips = 0;
    for (const row of active.rows) {
      if (row.userVerdict === "allow") keeps++;
      if (row.userVerdict === "skip") skips++;
    }
    const updates = {
      "label-receipt": receipt,
      "model-decision": sample?.error ? "Rating failed" : verdict ? [verdict, topic].filter(Boolean).join(" · ")
        : current ? "Rating…" : "—",
      "model-detail": sample?.error || reasonNames[sample?.decisionReason] || "",
      evidence: Number.isInteger(sample?.frameCount)
        ? `${sample.frameCount} ${sample.frameCount === 1 ? "frame" : "frames"} · ${sample.hasText ? "caption captured" : "no caption"}`
        : "—",
      capture: ms(sample?.captureMs),
      "round-trip": ms(sample?.classifierMs),
      queue: ms(sample?.serverQueueMs),
      batch: Number.isFinite(sample?.serverModelMs)
        ? `${ms(sample.serverModelMs)} · ${sample.batchSize || 1} Reels` : "—",
      lookahead: `${active.mountedAhead} mounted · ${active.ready} ready`,
      "rating-count": `${active.finished} rated · ${active.jobs} in progress`,
      "label-count": `${keeps} keep · ${skips} skip`,
    };
    for (const [id, value] of Object.entries(updates)) {
      if (measurements[id].textContent !== value) measurements[id].textContent = value;
    }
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
    const current = active?.records.get(active.currentKey);
    controls.setAttribute("data-mode", active?.mode || "");
    measure.hidden = active?.mode !== "observe";
    if (active?.mode === "observe") {
      const prefix = active.engine === "fixture" ? "Demo · " : "";
      line = current ? `${prefix}Measuring Reel ${current.index}` : `${prefix}Waiting for a Reel in view`;
      renderMeasurements(active, current);
    } else if (active) {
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
      controller: new AbortController(), jobs: 0, aheadJobs: 0, finished: 0, ready: 0, mountedAhead: 0,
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

  function labelCurrent(verdict) {
    if (session?.mode !== "observe") return;
    // Bind the click to the Reel number displayed beside the label buttons.
    const row = session.records.get(session.currentKey);
    if (!row) return;
    row.userVerdict = verdict;
    session.lastLabel = { index: row.index, verdict };
    render();
  }

  function signatureOf(candidate) {
    return JSON.stringify([candidate.src, candidate.poster, candidate.text]);
  }

  function schedule(active, candidate, ahead) {
    const row = register(active, candidate, ahead);
    const signature = signatureOf(candidate);
    const nowReadable = !ahead && candidate.video.readyState >= 2 && !row.frameCount &&
      row.firstMeasurement?.frameCount === 0 && !row.retriedCurrent && !row.error;
    const refine = !ahead && active.mode === "filter" && active.moving && active.covered &&
      row.nativeSignature !== signature && row.verdict !== "allow" && (row.frameCount ?? 0) < 3 && !row.error;
    const observeMotion = !ahead && active.mode === "observe" && candidate.video.paused === false &&
      row.nativeSignature !== signature && (row.frameCount ?? 0) < 3 && !row.error;
    if (row.signature === signature && row.promise && (row.pending || (!nowReadable && !refine && !observeMotion))) {
      return row.promise;
    }
    if (row.pending || active.jobs >= workers) return null;
    if (nowReadable) row.retriedCurrent = true;
    row.signature = signature;
    row.pending = true;
    delete row.verdict;
    delete row.error;
    const started = performance.now();
    active.jobs++;
    if (ahead) active.aheadJobs++;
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
      const isCurrent = observeMotion ? () => session === active && active.currentKey === candidate.key : undefined;
      const evidence = await sample(candidate, active.controller.signal, withNativePlayback, isCurrent);
      if (active.controller.signal.aborted) return;
      if (refine || observeMotion) row.nativeSignature = signature;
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
        serverQueueMs: result?.queue_ms, serverModelMs: result?.model_ms, batchSize: result?.batch_size,
        evidenceBytes: new TextEncoder().encode(JSON.stringify(evidence)).length,
        verdict: result?.verdict || "uncertain", topic: result?.topic,
        decisionReason: result?.reason, score: result?.score, margin: result?.margin,
        competingTopic: result?.competing_topic,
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
      if (ahead) active.aheadJobs--;
      if (!row.counted && row.verdict) { active.finished++; row.counted = true; }
      row.pending = false;
      if (session === active && active.mode === "observe") render();
    });
    return row.promise;
  }

  function verified(active, candidate) {
    const row = active.records.get(candidate?.key);
    return row?.verdict === "allow" && row.signature === signatureOf(candidate);
  }

  function nextCandidate(active, ahead) {
    return ahead.find(candidate => {
      if (verified(active, candidate)) return true;
      const row = active.records.get(candidate.key);
      return row?.verdict === "uncertain" && row.textOnly === "allow" && row.signature === signatureOf(candidate);
    }) || ahead[0];
  }

  function inspect(active) {
    const candidates = discover();
    const index = currentIndex(candidates);
    const current = candidates[index];
    const ahead = index < 0 ? [] : candidates.slice(index + 1, index + 1 + windowSize);
    active.currentKey = current?.key || "";
    active.mountedAhead = ahead.length;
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
        if (active.jobs >= workers || active.aheadJobs >= workers - 1) break;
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
          const candidate = nextCandidate(active, state.ahead);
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
    const blob = new Blob([JSON.stringify({ version: 2, mode, engine, rows, transitions }, null, 2)], {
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
