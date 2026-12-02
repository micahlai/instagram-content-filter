const ReelCandidates = (() => {
  const reelPath = /^\/(?:reel|reels)\/([\w-]+)\/?$/;
  const identities = new WeakMap();
  let nextIdentity = 0;

  function findCard(video) {
    const fixture = video.closest("[data-reel-card]");
    if (fixture && location.origin === "http://127.0.0.1:8765") return fixture;
    let card = video.parentElement;
    for (let node = card; node && node !== document.body; node = node.parentElement) {
      if (node.querySelectorAll("video").length !== 1) break;
      if (node.clientHeight > innerHeight * 1.7) break;
      card = node;
      if (node.tagName === "ARTICLE") break;
    }
    return card;
  }

  function discover() {
    const candidates = [];
    for (const video of document.querySelectorAll("video")) {
      const rect = video.getBoundingClientRect();
      if (rect.width < 80 || rect.height < 120) continue;
      const card = findCard(video);
      if (!card) continue;
      const links = new Set();
      for (const anchor of card.querySelectorAll("a[href]")) {
        const link = new URL(anchor.href, location.href);
        const match = link.origin === location.origin && link.pathname.match(reelPath);
        if (match) links.add(match[1]);
      }
      let src = video.currentSrc || video.getAttribute("src") || video.querySelector("source[src]")?.src || "";
      try { if (src) src = new URL(src, location.href).href; } catch { src = ""; }
      const poster = video.poster;
      if (!identities.has(video)) identities.set(video, ++nextIdentity);
      const linkId = links.size === 1 ? links.values().next().value : "";
      const key = (location.origin === "http://127.0.0.1:8765" && card.dataset.reelCard) ||
        (linkId && `reel:${linkId}`) ||
        src || poster || `element:${identities.get(video)}`;
      const explicitCaption = card.querySelector("[data-reel-caption], [data-testid='reel-caption'], h1");
      const textSource = explicitCaption ? "caption-element" : card.innerText ? "card-text" : "video-label";
      const text = (explicitCaption?.textContent || card.innerText || video.getAttribute("aria-label") || "")
        .split("\n").map(line => line.trim())
        .filter(line => explicitCaption ? line.length > 0 : line.length > 12).join("\n").slice(0, 1200);
      candidates.push({ key, permalink: linkId ? `/reel/${linkId}/` : "", video, src, poster, text, textSource, rect });
    }
    return candidates.sort((a, b) => a.rect.top - b.rect.top)
      .filter((candidate, index, sorted) => sorted.findIndex(other => other.key === candidate.key) === index);
  }

  function currentIndex(candidates) {
    let selected = -1;
    let bestOverlap = 0;
    for (const [index, { rect }] of candidates.entries()) {
      const height = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      const width = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
      const overlap = width * height;
      if (overlap > bestOverlap) {
        selected = index;
        bestOverlap = overlap;
      }
    }
    return selected;
  }

  function localMedia(source) {
    try {
      const url = new URL(source);
      return url.protocol === "https:" || (url.protocol === "http:" && url.origin === location.origin);
    } catch {
      return false;
    }
  }

  function waitFor(element, name, signal, timeout = 1700) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const finish = error => {
        clearTimeout(timer);
        element.removeEventListener(name, done);
        element.removeEventListener("error", failed);
        signal.removeEventListener("abort", stopped);
        if (error) reject(error);
        else resolve();
      };
      const done = () => finish();
      const failed = () => finish(new Error("Media load failed"));
      const stopped = () => finish(signal.reason);
      const timer = setTimeout(() => finish(new Error(`${name} timed out`)), timeout);
      element.addEventListener(name, done, { once: true });
      element.addEventListener("error", failed, { once: true });
      signal.addEventListener("abort", stopped, { once: true });
    });
  }

  function snapshot(media, width, height) {
    if (!width || !height) return "";
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 384 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext("2d");
    context.drawImage(media, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.75);
  }

  async function appendMotionFrames(video, frames, lifecycle, continueCapture) {
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(1350)]);
    let lastPosition = video.currentTime;
    while (!signal.aborted && frames.length < 4 && continueCapture()) {
      await new Promise(resolve => setTimeout(resolve, 70));
      if (signal.aborted || !continueCapture()) break;
      if (video.paused || video.readyState < 2 || Math.abs(video.currentTime - lastPosition) < 0.27) continue;
      lastPosition = video.currentTime;
      const data = snapshot(video, video.videoWidth, video.videoHeight);
      if (data && !frames.includes(data)) frames.push(data);
    }
  }

  async function sampleNativeMotion(video, frames, issues, lifecycle) {
    const previouslyMuted = video.muted;
    const position = video.currentTime;
    let refused = false;
    video.muted = true;
    try {
      // A MediaSource URL cannot initialize a second player. Sample the already-mounted
      // player during a brief, muted playback window while the extension keeps it covered.
      video.play().catch(() => {
        refused = true;
        issues.push("native-playback-unavailable");
      });
      await appendMotionFrames(video, frames, lifecycle, () => !refused);
    } catch {
      issues.push("native-motion-unreadable");
    } finally {
      video.pause();
      try {
        for (let i = 0; i < video.seekable.length; i++) {
          if (position >= video.seekable.start(i) && position <= video.seekable.end(i)) {
            video.currentTime = position;
            break;
          }
        }
      } catch {
        issues.push("native-position-not-restored");
      } finally {
        video.muted = previouslyMuted;
      }
    }
  }

  async function sample(candidate, lifecycle, withNativePlayback, isCurrent) {
    const signal = AbortSignal.any([lifecycle, AbortSignal.timeout(4200)]);
    const { video, text, src, poster } = candidate;
    const frames = [];
    const issues = [];
    let image = "";
    try {
      if (video.readyState >= 2) {
        const data = snapshot(video, video.videoWidth, video.videoHeight);
        if (data) frames.push(data);
      }
    } catch {
      issues.push("native-canvas-unreadable");
    }
    if (localMedia(src) && !signal.aborted) {
      const copy = document.createElement("video");
      copy.crossOrigin = "anonymous";
      copy.preload = "auto";
      copy.muted = true;
      try {
        const ready = waitFor(copy, "loadedmetadata", signal);
        copy.src = src;
        await ready;
        if (Number.isFinite(copy.duration) && copy.duration > 0) {
          for (const fraction of [0.12, 0.34, 0.58, 0.82]) {
            const position = Math.min(copy.duration * fraction, Math.max(0, copy.duration - 0.05));
            if (Math.abs(copy.currentTime - position) > 0.01) {
              const seek = waitFor(copy, "seeked", signal, 900);
              copy.currentTime = position;
              await seek;
            } else if (copy.readyState < 2) {
              await waitFor(copy, "loadeddata", signal, 900);
            }
            const data = snapshot(copy, copy.videoWidth, copy.videoHeight);
            if (data && !frames.includes(data)) frames.push(data);
            if (frames.length === 4) break;
          }
        } else {
          issues.push("duration-unavailable");
        }
      } catch {
        issues.push("detached-video-unreadable-or-timeout");
      } finally {
        copy.removeAttribute("src");
        copy.load();
      }
    } else if (!localMedia(src)) {
      issues.push(src ? "non-reloadable-source" : "missing-source");
    }
    if (frames.length < 3 && withNativePlayback && !lifecycle.aborted &&
        !issues.includes("native-canvas-unreadable")) {
      const before = frames.length;
      const attempted = await withNativePlayback(() => sampleNativeMotion(video, frames, issues, lifecycle));
      if (attempted && frames.length === before) issues.push("native-motion-no-new-frames");
    } else if (frames.length < 3 && isCurrent && !issues.includes("native-canvas-unreadable")) {
      try {
        await appendMotionFrames(video, frames, lifecycle, () =>
          isCurrent() && !video.paused && (!src || video.currentSrc === src));
      } catch {
        issues.push("native-motion-unreadable");
      }
    }
    if (!frames.length && localMedia(poster) && !lifecycle.aborted) {
      try {
        const thumbnail = new Image();
        thumbnail.crossOrigin = "anonymous";
        const ready = waitFor(thumbnail, "load", lifecycle, 800);
        thumbnail.src = poster;
        await ready;
        image = snapshot(thumbnail, thumbnail.naturalWidth, thumbnail.naturalHeight);
      } catch {
        issues.push("poster-unreadable-or-timeout");
      }
    }
    return { text, textSource: candidate.textSource, frames, poster: image, issues };
  }

  function nextNative(direction = 1) {
    const videos = discover();
    const active = videos[currentIndex(videos)]?.video;
    // Scroll-snap can apply on a later frame. Check remaining room before requesting the move.
    for (let node = active?.parentElement; node && node !== document.body; node = node.parentElement) {
      const room = direction > 0 ? node.scrollHeight - node.clientHeight - node.scrollTop : node.scrollTop;
      if (room > 4 && /auto|scroll|hidden/.test(getComputedStyle(node).overflowY)) {
        node.scrollBy({ top: direction * node.clientHeight, behavior: "instant" });
        return true;
      }
    }
    const page = document.scrollingElement;
    const room = page && (direction > 0 ? page.scrollHeight - page.clientHeight - page.scrollTop : page.scrollTop);
    if (room > 4) {
      window.scrollBy({ top: direction * innerHeight, behavior: "instant" });
      return true;
    }
    const label = direction > 0 ? "next reel" : "previous reel";
    const arrow = [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
      .find(button => button.getAttribute("aria-label")?.toLowerCase() === label && button.getClientRects().length);
    if (!arrow) return false;
    arrow.click();
    return true;
  }

  return { discover, currentIndex, sample, nextNative };
})();
