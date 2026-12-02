(() => {
  const host = typeof reelHost === "undefined" ? null : reelHost;
  const request = message => host ? host.request(message) : browser.runtime.sendMessage(message);
  const withoutML = () => host && !host.settings.filterEnabled;
  const enabled = () => host && ["limitEnabled", "delayEnabled", "filterEnabled"].some(key => host.settings[key]);
  const shareSource = path => /^\/(?:stories|direct)(?:\/|$)/.test(path);
  const reelDetail = /^\/reels?\/[\w-]+\/?$/;
  let previousPath = "";
  let sharedPath = "";
  if (host && document.referrer) {
    const referrer = new URL(document.referrer);
    if (referrer.origin === location.origin) previousPath = referrer.pathname;
  }
  function sharedReel() {
    const path = location.pathname;
    if (host && path !== previousPath) {
      sharedPath = shareSource(previousPath) && reelDetail.test(path) ? path : "";
      previousPath = path;
    }
    return /^\/reel\/[\w-]+\/?$/.test(path) || path === sharedPath;
  }
  const storedHistory = (() => {
    if (!host) return { links: [], index: -1, opened: "" };
    try {
      const value = JSON.parse(sessionStorage.getItem("reels-companion-history"));
      if (Array.isArray(value?.links) && value.links.every(path => /^\/reel\/[\w-]+\/$/.test(path))) return value;
    } catch {}
    return { links: [], index: -1, opened: "" };
  })();
  function saveHistory() {
    try { sessionStorage.setItem("reels-companion-history", JSON.stringify(storedHistory)); } catch {}
  }
  function canonical(path) {
    const match = path?.match(/^\/reels?\/([\w-]+)\/?$/);
    return match ? `/reel/${match[1]}/` : "";
  }
  function rememberLink(path) {
    if (!path || storedHistory.links[storedHistory.index] === path) return;
    storedHistory.links = [...storedHistory.links.slice(0, storedHistory.index + 1), path].slice(-500);
    storedHistory.index = storedHistory.links.length - 1;
    saveHistory();
  }
  function openWatched(index) {
    const path = storedHistory.links[index];
    if (!path) return false;
    storedHistory.index = index;
    storedHistory.opened = path;
    saveHistory();
    location.assign(path);
    return true;
  }
  function inWatchedPlayer() {
    return host && storedHistory.opened && storedHistory.opened === canonical(location.pathname);
  }
  const { discover, currentIndex, sample, nextNative } = ReelCandidates;
  const target = host ? 5 : 3;
  const windowSize = host ? 16 : 12;
  const scanLimit = 5;
  const workers = 4;
  let session = null;
  let panel;
  let controls;
  let shield;
  let indicator;
  let dial;
  let dialTime;
  let dialLabel;
  let status;
  let measure;
  let measurements;
  let startButton;
  let observeButton;
  let auditButton;
  let nextButton;
  let stopButton;
  let exportButton;
  let wantButton;
  let skipButton;
  let revealedVideo;
  let hint = "";
  let lastWheel = 0;
  let touchY;
  let touchX;

  const onReels = () => !sharedReel() && (location.origin === "http://127.0.0.1:8765"
    ? location.pathname.startsWith("/fixture/")
    : location.origin === "https://www.instagram.com" && /^\/reels(\/|$)/.test(location.pathname));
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
        bottom: max(calc(12px + var(--reels-nav-height, 0px)), env(safe-area-inset-bottom)); max-width: min(360px, calc(100vw - 52px));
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
      aside[data-embedded] { top: calc((100% - var(--reels-nav-height, 0px)) / 2); bottom: auto; left: 50%;
        transform: translate(-50%, -50%); text-align: center; width: max-content; max-width: min(300px, calc(100vw - 40px)); }
      aside[data-embedded] > strong { display: none; }
      #shield { position: fixed; z-index: 2147483646; inset: 0 0 var(--reels-nav-height, 0px); background: #101210; }
      #progress { position: fixed; z-index: 2147483647; top: calc((100% - var(--reels-nav-height, 0px)) / 2); left: 50%; transform: translate(-50%, -50%);
        pointer-events: none; text-align: center; padding: 16px 20px; border-radius: 18px; min-width: 110px;
        background: rgb(17 18 21 / 88%); color: white; }
      #dial { --progress: 0%; position: relative; display: grid; place-items: center; width: 72px; height: 72px;
        margin: 0 auto 9px; border-radius: 50%; isolation: isolate; font-size: 17px; font-weight: 700;
        font-variant-numeric: tabular-nums; }
      #dial::before, #dial::after { content: ""; position: absolute; border-radius: 50%; z-index: -1; }
      #dial::before { inset: 0; background: conic-gradient(#fff var(--progress), #555861 0); }
      #dial::after { inset: 4px; background: #16171b; }
      #progress[data-state="busy"] #dial::before { background: conic-gradient(#555861 10%, #fff 85%, #555861 86%);
        animation: dial-spin .9s linear infinite; }
      @keyframes dial-spin { to { transform: rotate(1turn); } }
      @media (prefers-reduced-motion: reduce) { #dial::before { animation: none !important; } }
    </style><div id="shield" hidden></div>
    <div id="progress" hidden>
      <div id="dial" aria-hidden="true"><span id="dial-time"></span></div>
      <div id="dial-label" role="status"></div>
    </div><aside id="controls" aria-label="Reels Filter Lab">
      <strong>Reels Filter Lab</strong><output id="feed-status" aria-live="polite"></output>
      <button id="start">Filter Reels</button><button id="observe">Measure feed</button><button id="audit">Block-only audit</button>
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
    indicator = root.getElementById("progress");
    dial = root.getElementById("dial");
    dialTime = root.getElementById("dial-time");
    dialLabel = root.getElementById("dial-label");
    controls = root.getElementById("controls");
    if (host) controls.setAttribute("data-embedded", "");
    status = root.getElementById("feed-status");
    measure = root.getElementById("measure");
    measurements = Object.fromEntries([
      "label-receipt", "model-decision", "model-detail", "evidence", "capture", "round-trip",
      "queue", "batch", "lookahead", "rating-count", "label-count",
    ].map(id => [id, root.getElementById(id)]));
    startButton = root.getElementById("start");
    observeButton = root.getElementById("observe");
    auditButton = root.getElementById("audit");
    auditButton.addEventListener("click", () => start("observe", undefined, true));
    nextButton = root.getElementById("next");
    stopButton = root.getElementById("stop");
    exportButton = root.getElementById("export");
    wantButton = root.getElementById("want");
    skipButton = root.getElementById("skip");
    startButton.addEventListener("click", () => start("filter"));
    observeButton.addEventListener("click", () => start("observe"));
    nextButton.addEventListener("click", () => advance(session, Boolean(session?.retryCurrent)));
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
      "model-decision": active.audit ? "Hidden until export" : sample?.error ? "Rating failed" : verdict ? [verdict, topic].filter(Boolean).join(" · ")
        : current ? "Rating…" : "—",
      "model-detail": active.audit ? "" : sample?.error || reasonNames[sample?.decisionReason] || "",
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

  function renderIndicator(active, now) {
    const remaining = Math.max(0, (active?.waitUntil || 0) - now);
    const mode = remaining > 0 ? "wait" : active?.moving && !active.revisiting ? "busy" : "";
    indicator.hidden = !mode;
    if (!mode) return false;

    indicator.setAttribute("data-state", mode);
    let time = "";
    let label = withoutML() ? "Opening Reel…" : "Finding Reel…";
    if (mode === "wait") {
      if (active.dialUntil !== active.waitUntil) {
        active.dialUntil = active.waitUntil;
        active.dialDuration = remaining;
      }
      dial.setAttribute("style", `--progress: ${100 * remaining / active.dialDuration}%`);
      const seconds = Math.ceil(remaining / 1000);
      time = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
      label = active.notice;
    }
    if (dialTime.textContent !== time) dialTime.textContent = time;
    if (dialLabel.textContent !== label) dialLabel.textContent = label;
    return true;
  }

  function render() {
    if (!panel) return;
    const active = session;
    shield.hidden = !active?.covered;
    startButton.hidden = observeButton.hidden = auditButton.hidden = Boolean(host || active);
    stopButton.hidden = Boolean(host || !active);
    nextButton.hidden = active?.mode !== "filter";
    nextButton.disabled = Boolean(active?.moving);
    exportButton.hidden = Boolean(host || !active?.rows.length);
    let line = hint || "Start filtering or measure evidence on the regular feed.";
    const now = Date.now();

    const showingIndicator = renderIndicator(active, now);
    if (host) controls.hidden = showingIndicator || !active || active.revisiting || (!active.covered && !active.notice);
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
      const seconds = active.waitUntil ? Math.ceil((active.waitUntil - now) / 1000) : 0;
      const action = (seconds > 0 ? `${active.notice} Try again in ${seconds} s.` : active.notice)
        || (active.moving ? (withoutML() ? "Opening Reel…" : "Finding an approved Reel…") : "");
      const reel = current ? `Reel ${current.index} · ${current.verdict || "checking"}` : "Waiting for Reel cards";
      line = host ? action || "Waiting for Reels…" : `${prefix}${action || reel} · ${count}`;
    }
    if (status.value !== line) status.value = line;
  }

  async function start(mode, previouslyShown, audit = false) {
    if (session || startButton.disabled) return;
    startButton.disabled = observeButton.disabled = auditButton.disabled = true;
    hint = "Connecting to the local classifier…";
    render();
    const health = host ? { engine: "embedded" } : await request({ type: "health" }).catch(() => null);
    if (!onReels() || !panel) return;
    startButton.disabled = observeButton.disabled = auditButton.disabled = false;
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
    const block = audit ? BLOCK_CATEGORIES.flatMap(category => category.descriptions) : [];
    session = {
      audit, rules: audit ? { include: [], block, presetBlock: block, strength: "standard" } : undefined,
      mode, revision: host?.revision, engine: health.engine, records: new Map(), rows: [], transitions: [],
      controller: new AbortController(), jobs: 0, aheadJobs: 0, finished: 0, ready: 0, mountedAhead: 0,
      currentKey: "", approvedKey: "", covered: mode === "filter", moving: false, notice: "", history: [], historyIndex: -1,
    };
    hint = "";
    if (mode === "filter") {
      document.documentElement.setAttribute("data-reels-filter-lab", "");
      if (previouslyShown) {
        session.approvedKey = previouslyShown.key;
        session.preserved = signatureOf(previouslyShown);
        session.history.push({ key: previouslyShown.key, signature: session.preserved });
        session.historyIndex = 0;
        protect(session, previouslyShown);
        render();
      } else advance(session, true);
    }
    else tick();
  }

  function stop(resumePlayback = true) {
    if (!session) return;
    const previous = session;
    session = null;
    previous.controller.abort();
    document.documentElement.removeAttribute("data-reels-filter-lab");
    revealedVideo?.removeAttribute("data-reels-filter-approved");
    revealedVideo = null;
    if (previous.mode === "filter" && resumePlayback !== false) {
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
    if (host && candidate.key === active.approvedKey &&
        (candidate.video === active.presentedVideo || signature === active.preserved)) {
      Object.assign(row, { signature, verdict: "allow" });
      return Promise.resolve();
    }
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
      const result = await request({
        type: "classify", evidence: { text: evidence.text, frames: evidence.frames, poster: evidence.poster, ...(active.rules && { rules: active.rules }) },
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
      if (host && ahead && session === active && !active.moving) {
        setTimeout(() => { if (session === active) tick(); }, 0);
      }
    });
    return row.promise;
  }

  function verified(active, candidate) {
    const row = active.records.get(candidate?.key);
    if (withoutML()) return Boolean(candidate);
    if (candidate && candidate.key === active.approvedKey &&
        (candidate.video === active.presentedVideo || active.preserved === signatureOf(candidate))) return true;
    return row?.verdict === "allow" && row.signature === signatureOf(candidate);
  }

  function nextCandidate(active, ahead) {
    if (host) return ahead.find(candidate => verified(active, candidate)) || ahead[0];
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
    if (withoutML()) return { current, ahead, index };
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
        const aheadLimit = host && current?.key === active.approvedKey ? workers : workers - 1;
        if (active.jobs >= workers || active.aheadJobs >= aheadLimit) break;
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

  async function revisit(active, direction) {
    if (!host || !active || active.moving || active.checkingGate) return false;
    const index = active.historyIndex + direction;
    const entry = active.history[index];
    if (!entry) return direction < 0 && openWatched(storedHistory.index - 1);
    const candidates = discover();
    const previous = candidates[currentIndex(candidates)];
    const destination = candidates.find(candidate =>
      candidate.key === entry.key && signatureOf(candidate) === entry.signature);
    if (!destination && entry.path) {
      return openWatched(storedHistory.links.lastIndexOf(entry.path));
    }
    if (!destination && direction > 0) return false;
    active.waitUntil = 0;
    active.notice = "";
    active.moving = active.revisiting = true;
    protect(active, previous);
    render();
    try {
      if (destination) destination.video.scrollIntoView({ block: "center", behavior: "smooth" });
      else nextNative(direction);
      let lastKey = previous?.key;
      let steps = 1;
      for (let retry = 0; retry < 14 && session === active && onReels(); retry++) {
        const mounted = discover();
        const current = mounted[currentIndex(mounted)];
        if (current?.key === entry.key && signatureOf(current) === entry.signature) {
          active.historyIndex = index;
          if (entry.path) {
            storedHistory.index = storedHistory.links.lastIndexOf(entry.path);
            saveHistory();
          }
          active.approvedKey = current.key;
          active.preserved = entry.signature;
          active.moving = false;
          protect(active, current);
          current.video.play().catch(() => {});
          return true;
        }
        if (!destination && current && current.key !== lastKey && steps < scanLimit) {
          lastKey = current.key;
          steps++;
          nextNative(direction);
        }
        await delay(80);
      }
      if (session === active && onReels() && previous) {
        discover().find(item => item.key === previous.key)?.video.scrollIntoView({ block: "center", behavior: "instant" });
      }
      return false;
    } finally {
      active.moving = active.revisiting = false;
      if (session === active) {
        const mounted = discover();
        protect(active, mounted[currentIndex(mounted)]);
        render();
      }
    }
  }

  async function advance(active, includeCurrent) {
    if (!active || active.checkingGate || active.moving || active.mode !== "filter") return;
    if (host && !includeCurrent && active.historyIndex + 1 < active.history.length) {
      if (await revisit(active, 1)) return;
      if (session !== active || active.moving || active.checkingGate) return;
    }
    const began = performance.now();
    const before = active.ready;
    let steps = 0;
    let result = "exhausted";
    let shown;
    let openingLink = false;
    const checked = new Map();
    if (active.notice) {
      // Allow recovery from a disconnected server without re-rating successful decisions.
      for (const row of active.rows) if (row.error && !row.pending) row.promise = null;
    }
    if (host) {
      active.checkingGate = true;
      const permission = await request({ type: "check" });
      if (session !== active) return;
      active.checkingGate = false;
      if (permission.error) {
        active.retryCurrent = includeCurrent;
        active.notice = permission.error;
        active.waitUntil = permission.until;
        render();
        return;
      }
    }
    const previousApproval = active.approvedKey;
    const previousSignature = active.preserved;
    active.moving = true;
    active.waitUntil = 0;
    active.retryCurrent = false;
    active.covered = true;
    active.notice = "";
    active.approvedKey = "";
    active.preserved = undefined;
    protect(active);
    render();
    try {
      let state = inspect(active);
      protect(active, state.current);
      async function openQueued(wait) {
        const { path, stats } = await request({ type: "background-next", seen: storedHistory.links, wait });
        if (session !== active) return true;
        active.backgroundStats = stats;
        const link = canonical(path);
        if (!link || link === canonical(location.pathname) || storedHistory.links.includes(link)) return false;
        const admission = await request({ type: "record" });
        if (session !== active) return true;
        if (admission.error) {
          active.notice = admission.error;
          active.waitUntil = admission.until;
          active.retryCurrent = includeCurrent;
        } else {
          rememberLink(link);
          openingLink = openWatched(storedHistory.index);
        }
        return true;
      }

      if (host && !withoutML() && (!includeCurrent || !verified(active, state.current)) &&
          !state.ahead.some(item => verified(active, item)) && await openQueued(false)) return;
      while (session === active && performance.now() - began < 22000) {
        if (!includeCurrent || !state.current) {
          const candidate = withoutML() ? state.ahead[0] : nextCandidate(active, state.ahead);
          const from = state.current?.key;
          if (candidate) candidate.video.scrollIntoView({
            block: "center",
            behavior: host && (withoutML() || verified(active, candidate)) ? "smooth" : "instant",
          });
          else if (!state.current) {
            for (let retry = 0; !state.current && retry < 12 && session === active; retry++) {
              await delay(160);
              state = inspect(active);
            }
            if (state.current) { includeCurrent = true; continue; }
            break;
          } else if (!nextNative() && !host) break;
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
        if (!withoutML()) {
          const pending = schedule(active, checking, false);
          if (pending) await pending;
          else { await delay(110); includeCurrent = true; state = inspect(active); continue; }
        }
        if (session !== active) return;
        state = inspect(active);
        const row = active.records.get(checking.key);
        if (row?.verdict) checked.set(row.index, { verdict: row.verdict, frames: row.frameCount });
        if (verified(active, state.current) && state.current.key === checking.key) {
          if (host) {
            const admission = await request({ type: "record" });
            if (session !== active) return;
            if (admission.error) {
              active.notice = admission.error;
              active.waitUntil = admission.until;
              active.retryCurrent = true;
              break;
            }
            const current = inspect(active).current;
            if (current?.key !== checking.key) break;
            state.current = current;
          }
          shown = state.current;
          result = "shown";
          break;
        }
        const error = row?.error;
        if (error) {
          active.notice = error;
          if (host) active.retryCurrent = true;
          result = "classifier-error";
          break;
        }
        if (state.current?.key === checking.key && row?.pending) { includeCurrent = true; continue; }
        if (withoutML() || steps >= scanLimit) break;
      }
      if (host && session === active && !withoutML() && !shown && !active.notice) await openQueued(true);
    } finally {
      if (session === active && !openingLink) {
        active.moving = false;
        if (shown) {
          active.approvedKey = shown.key;
          if (host) {
            active.presentedVideo = shown.video;
            active.nativeKey = "";
            active.history.splice(active.historyIndex + 1);
            const path = canonical(shown.permalink);
            active.history.push({ key: shown.key, signature: signatureOf(shown), path });
            rememberLink(path);
            active.historyIndex = active.history.length - 1;
          }
          protect(active, shown);
          shown.video.play().catch(() => {});
        } else if (withoutML()) {
          const { current } = inspect(active);
          if (current?.key === previousApproval && current) {
            active.approvedKey = previousApproval;
            active.preserved = previousSignature;
            protect(active, current);
            current.video.play().catch(() => {});
          }
          active.notice ||= "Instagram did not load the next Reel. Swipe again to retry.";
        } else {
          const current = host && inspect(active).current;
          if (!active.waitUntil && current && current.key === previousApproval) {
            active.approvedKey = previousApproval;
            active.preserved = previousSignature;
            protect(active, current);
            current.video.play().catch(() => {});
          }
          const uncertain = [...checked.values()].filter(item => item.verdict === "uncertain").length;
          const stats = active.backgroundStats;
          let embeddedNotice = checked.size ? `No match in ${checked.size} visible feed checks.`
            : "Instagram did not expose another Reel.";
          if (stats?.checked) {
            embeddedNotice += ` Background: ${stats.checked} rejected`;
            if (stats.blocked || stats.noInclude) embeddedNotice += ` (${stats.blocked} blocked, ${stats.noInclude} missed include topics)`;
            embeddedNotice += ".";
          } else if (stats?.errors) embeddedNotice += " Background classifier requests failed.";
          else if (stats?.finished) embeddedNotice += " Background windows found no playable links.";
          else if (stats) embeddedNotice += " Background windows are still loading.";
          active.notice ||= host
            ? embeddedNotice
            : checked.size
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
    const { mode, engine, transitions, rules } = active;
    const rows = active.rows.map(({ signature, nativeSignature, promise, firstAt, firstCurrentAt, counted, ...row }) => ({
      ...row, msUntilCurrent: firstCurrentAt === undefined ? null : Math.round(firstCurrentAt - firstAt),
    }));
    const blob = new Blob([JSON.stringify({ version: 2, mode, engine, rules, rows, transitions }, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = Object.assign(document.createElement("a"), { href: url, download: "reels-filter-metrics.json" });
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function reconcileNativeMove(active, current) {
    if (!host || !current || !active.approvedKey || current.key === active.approvedKey ||
        active.moving || active.checkingGate) return;
    const signature = signatureOf(current);
    const index = active.history.findIndex(entry => entry.key === current.key && entry.signature === signature);
    if (index !== -1) {
      active.waitUntil = 0;
      active.notice = "";
      active.historyIndex = index;
      active.approvedKey = current.key;
      active.presentedVideo = current.video;
      active.preserved = signature;
      protect(active, current);
      current.video.play().catch(() => {});
    } else if (active.nativeKey !== current.key) {
      active.nativeKey = current.key;
      active.retryCurrent = true;
      void advance(active, true);
    }
  }

  let reportedFeed;
  function tick() {
    const controlled = onReels() && (!host || enabled());
    const feedActive = controlled || Boolean(inWatchedPlayer());
    if (host && feedActive !== reportedFeed) {
      reportedFeed = feedActive;
      host.feedState?.(feedActive);
    }
    if (!feedActive && storedHistory.opened) {
      storedHistory.opened = "";
      saveHistory();
    }
    if (!controlled) {
      stop();
      panel?.remove();
      panel = null;
      hint = "";
      return;
    }
    if (!panel) makePanel();
    if (host && session && session.revision !== host.revision) {
      const candidates = discover();
      const current = candidates[currentIndex(candidates)];
      const previous = current?.key && current.key === session.approvedKey && verified(session, current) ? current : undefined;
      stop(false);
      void start("filter", previous);
    }
    if (host && !session) void start("filter");
    if (session) {
      if (host && session.waitUntil && session.waitUntil <= Date.now()) {
        const active = session;
        active.waitUntil = 0;
        active.notice = "";
        void advance(active, Boolean(active.retryCurrent));
      }
      const { current } = inspect(session);
      const active = session;
      protect(active, current);
      reconcileNativeMove(active, current);
      render();
    }
  }

  function gate(event) {
    if (!onReels() || session?.mode !== "filter") return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  window.addEventListener("wheel", event => {
    if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX) ||
        !gate(event) || performance.now() - lastWheel <= 350) return;
    if (event.deltaY < 0 && !host) return;
    lastWheel = performance.now();
    if (event.deltaY < 0) void revisit(session, -1);
    else void advance(session, Boolean(session?.retryCurrent));
  }, { capture: true, passive: false });
  window.addEventListener("keydown", event => {
    if (event.composedPath()[0]?.matches?.("input, textarea, select, [contenteditable], button")) return;
    if (!["ArrowDown", "ArrowUp", "PageDown", "PageUp", "Home", "End", " "].includes(event.key)) return;
    if (gate(event) && !event.repeat && !event.shiftKey && ["ArrowDown", "PageDown", " "].includes(event.key)) {
      advance(session, Boolean(session?.retryCurrent));
    }
  }, true);
  window.addEventListener("touchstart", event => {
    const touch = event.touches[0];
    touchY = event.touches.length === 1 && !host?.inNavigation?.(touch.clientY) ? touch.clientY : null;
    touchX = touch?.clientX ?? 0;
  },
    { capture: true, passive: true });
  window.addEventListener("touchmove", event => {
    if (touchY == null || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const delta = touchY - touch.clientY;
    if (Math.abs(delta) <= Math.abs(touchX - (touch.clientX ?? 0))) return;
    if ((sharedReel() && enabled() && delta > 12) || (inWatchedPlayer() && Math.abs(delta) > 12)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (Math.abs(delta) > 12) gate(event);
  }, { capture: true, passive: false });
  window.addEventListener("touchend", event => {
    const touch = event.changedTouches[0];
    const delta = touchY == null || !touch ? 0 : touchY - touch.clientY;
    const vertical = Math.abs(delta) > 36 && Math.abs(delta) > Math.abs(touchX - (touch?.clientX ?? 0));
    touchY = null;
    if (!vertical) return;
    if (inWatchedPlayer()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const direction = delta < 0 ? -1 : 1;
      if (!openWatched(storedHistory.index + direction) && direction > 0) location.assign("/reels/");
      return;
    }
    if (delta < 0) {
      if (host && gate(event)) void revisit(session, -1);
      return;
    }
    if (sharedReel() && enabled()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      location.assign("/reels/");
    } else if (gate(event)) advance(session, Boolean(session?.retryCurrent));
  }, { capture: true, passive: false });
  window.addEventListener("touchcancel", () => { touchY = null; }, true);
  window.addEventListener("scroll", () => {
    if (onReels() && session?.mode === "filter") {
      const candidates = discover();
      protect(session, candidates[currentIndex(candidates)]);
      render();
    }
  }, true);
  function pauseUnapproved(event) {
    const video = event.target;
    if (onReels() && session?.mode === "filter" && session.covered && video instanceof HTMLVideoElement &&
        (video !== session.samplingVideo || !video.muted)) video.pause();
  }
  document.addEventListener("play", pauseUnapproved, true);
  document.addEventListener("volumechange", pauseUnapproved, true);
  tick();
  setInterval(tick, 240);
})();
