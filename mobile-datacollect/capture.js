(() => {
  if (window.reelRatings) return;
  if (location.hostname !== 'www.instagram.com' && location.hostname !== 'instagram.com') return;

  const points = [0.12, 0.34, 0.58, 0.82];
  const pathPattern = /^\/reels?(?:\/([\w-]{3,32}))?\/?$/;
  const byVideo = new Map();
  const post = message => window.ReactNativeWebView?.postMessage(JSON.stringify(message));
  let active = null;
  let proposed;
  let work;
  let token = 0;
  let lastRoute;
  let routeOwner;
  let boundVideo;
  let boundId;
  let boundSource;
  let liveAudio;
  const captures = new AbortController();

  function mediaUrl(video) {
    return video.currentSrc || video.getAttribute('src') || video.querySelector('source[src]')?.src || '';
  }

  function sourceFor(url) {
    try {
      const source = new URL(url);
      if (source.protocol === 'blob:' && source.origin === location.origin) return source.href;
      return source.protocol === 'https:' && /(^|\.)(cdninstagram\.com|fbcdn\.net|instagram\.com)$/.test(source.hostname)
        ? source.href : '';
    } catch {
      return '';
    }
  }

  function linkedId(video) {
    let card = video.parentElement;
    while (card && card !== document.body && card.getBoundingClientRect().height <= innerHeight * 1.7) {
      if (card.querySelectorAll('video').length !== 1) break;
      const ids = new Set(Array.from(card.querySelectorAll('a[href]'), link => {
        try {
          const url = new URL(link.href);
          return url.origin === location.origin ? url.pathname.match(pathPattern)?.[1] : null;
        } catch {
          return null;
        }
      }).filter(Boolean));
      if (ids.size === 1) return [...ids][0];
      if (ids.size > 1 || card.tagName === 'ARTICLE') break;
      card = card.parentElement;
    }
    return null;
  }

  function candidates() {
    return Array.from(document.querySelectorAll('video'), video => {
      const rect = video.getBoundingClientRect();
      const visible = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      const width = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
      return { video, rect, visible, area: visible * width };
    }).filter(({ rect }) => rect.width >= 80 && rect.height >= 120);
  }

  function visibleVideo(items) {
    const candidate = items.reduce((best, item) => item.area > (best?.area || 0) ? item : best, null);
    return candidate && candidate.visible >= Math.min(candidate.rect.height, innerHeight) * 0.56
      ? candidate.video : null;
  }

  function evidenceFor(video) {
    const src = mediaUrl(video);
    let evidence = byVideo.get(video);
    if (!evidence || evidence.src !== src) {
      evidence = { src, frames: new Map(), audioStatus: 'unavailable', tried: false, millis: null,
        seekIssue: null, playbackIssue: null, audioIssue: null };
    }
    byVideo.delete(video);
    byVideo.set(video, evidence);
    if (byVideo.size > 6) byVideo.delete(byVideo.keys().next().value);
    return evidence;
  }

  function addFrame(evidence, video, fraction, source) {
    const { videoWidth, videoHeight, currentTime, duration } = video;
    const issue = source === 'seek' ? 'seekIssue' : 'playbackIssue';
    if (video.readyState < 2 || !videoWidth || !videoHeight || !Number.isFinite(currentTime)) {
      evidence[issue] = 'frame_not_ready';
      return;
    }
    const previous = evidence.frames.get(fraction);
    const error = Math.abs(currentTime - duration * fraction);
    if (previous?.source === 'seek' || (previous && source === 'playback' && previous.error <= error)) return;
    try {
      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 384 / Math.max(videoWidth, videoHeight));
      canvas.width = Math.max(1, Math.round(videoWidth * scale));
      canvas.height = Math.max(1, Math.round(videoHeight * scale));
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      const jpeg = canvas.toDataURL('image/jpeg', 0.72).split(',')[1];
      if (jpeg && jpeg.length <= 133_332) {
        evidence.frames.set(fraction, { fraction, seconds: Number(currentTime.toFixed(3)), source, jpeg, error });
      } else {
        evidence[issue] = jpeg ? 'frame_too_large' : 'canvas_empty';
      }
    } catch (error) {
      evidence[issue] = error?.name === 'SecurityError' ? 'canvas_security' : 'canvas_failed';
    }
  }

  function playbackSample(video, evidence) {
    if (!Number.isFinite(video.duration) || video.duration <= 0 || video.readyState < 2) {
      evidence.playbackIssue ??= 'frame_not_ready';
      return;
    }
    const position = video.currentTime / video.duration;
    const closest = points.reduce((a, b) => Math.abs(position - a) <= Math.abs(position - b) ? a : b);
    if (evidence.frames.size === 0 || Math.abs(video.currentTime - video.duration * closest) <= 0.4) {
      addFrame(evidence, video, closest, 'playback');
    }
  }

  function mediaEvent(video, event, signal, milliseconds) {
    return new Promise((resolve, reject) => {
      const finish = issue => {
        clearTimeout(timer);
        video.removeEventListener(event, ready);
        video.removeEventListener('error', failed);
        signal.removeEventListener('abort', aborted);
        if (issue) reject(new Error(issue)); else resolve();
      };
      const ready = () => finish();
      const failed = () => finish('media_error');
      const aborted = () => finish('capture_aborted');
      const timer = setTimeout(() => finish(event + '_timeout'), milliseconds);
      video.addEventListener(event, ready, { once: true });
      video.addEventListener('error', failed, { once: true });
      signal.addEventListener('abort', aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }

  async function seekFrames(src, evidence, signal) {
    const copy = document.createElement('video');
    if (!src.startsWith('blob:')) copy.crossOrigin = 'anonymous';
    copy.preload = 'auto';
    copy.playsInline = true;
    copy.muted = true;
    try {
      const loaded = mediaEvent(copy, 'loadedmetadata', signal, 1800);
      try { copy.src = src; } catch { void loaded.catch(() => {}); throw new Error('media_error'); }
      await loaded;
      if (!Number.isFinite(copy.duration) || copy.duration <= 0) {
        evidence.seekIssue = 'duration_unavailable';
        return;
      }
      for (const fraction of points) {
        if (signal.aborted || copy.error) break;
        const target = Math.min(copy.duration * fraction, Math.max(0, copy.duration - 0.05));
        try {
          if (Math.abs(copy.currentTime - target) > 0.01) {
            try { copy.currentTime = target; } catch { throw new Error('seek_failed'); }
            await mediaEvent(copy, 'seeked', signal, 950);
          }
          if (copy.readyState < 2) await mediaEvent(copy, 'loadeddata', signal, 650);
          addFrame(evidence, copy, fraction, 'seek');
        } catch (error) {
          evidence.seekIssue = ['seeked_timeout', 'loadeddata_timeout', 'media_error', 'capture_aborted']
            .includes(error?.message) ? error.message : 'seek_failed';
        }
      }
    } catch (error) {
      evidence.seekIssue = ['loadedmetadata_timeout', 'capture_aborted'].includes(error?.message)
        ? error.message : 'media_error';
    } finally {
      copy.removeAttribute('src');
      copy.load();
    }
  }

  async function readBounded(response, limit) {
    const size = Number(response.headers.get('content-length'));
    if (size > limit || !response.ok) throw new Error('Media unavailable');
    const reader = response.body?.getReader();
    if (!reader) {
      if (!size) throw new Error('Unknown media size');
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > limit) throw new Error('Media exceeds limit');
      return buffer;
    }
    const parts = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw new Error('Media exceeds limit');
        parts.push(value);
      }
    } finally {
      if (bytes > limit) void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    const buffer = new Uint8Array(bytes);
    let offset = 0;
    for (const part of parts) {
      buffer.set(part, offset);
      offset += part.byteLength;
    }
    return buffer.buffer;
  }

  function wav(channels, length) {
    const sampleRate = 16000;
    const frames = Math.min(sampleRate * 10, length);
    const buffer = new ArrayBuffer(44 + frames * 2);
    const view = new DataView(buffer);
    const label = (at, value) => [...value].forEach((letter, i) => view.setUint8(at + i, letter.charCodeAt(0)));
    label(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true);
    label(8, 'WAVE'); label(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    label(36, 'data'); view.setUint32(40, frames * 2, true);
    for (let i = 0; i < frames; i++) {
      const mean = channels.reduce((sum, channel) => sum + channel[i], 0) / channels.length;
      view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, mean)) * 32767), true);
    }
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }

  async function readMedia(src, evidence, signal) {
    let stage = 'audio_fetch';
    try {
      const response = await fetch(src, { credentials: 'omit', redirect: 'error', signal });
      stage = 'audio_read';
      const bytes = await readBounded(response, 8 * 1024 * 1024);
      const contentType = response.headers.get('content-type')?.split(';')[0].trim() || '';
      return { bytes, type: /^(video|audio)\/[\w.+-]+$/i.test(contentType) ? contentType : 'video/mp4' };
    } catch {
      evidence.audioIssue = signal.aborted ? 'capture_aborted' : stage;
      return null;
    }
  }

  async function decodeAudio(media, evidence, signal) {
    const Context = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Context) {
      evidence.audioIssue = 'audio_api_unavailable';
      evidence.audioStatus = 'unavailable';
      return;
    }
    try {
      const decoder = new Context(1, 16000, 16000);
      const decoded = await decoder.decodeAudioData(media);
      if (!decoded.length || decoded.sampleRate !== 16000) throw new Error('Audio unavailable');
      if (signal.aborted) throw new Error('Capture timed out');
      const channels = Array.from({ length: decoded.numberOfChannels }, (_, channel) => decoded.getChannelData(channel));
      evidence.audioWav = wav(channels, decoded.length);
      evidence.audioStatus = 'captured';
      evidence.audioSource = 'detached';
      evidence.audioStart = 0;
    } catch {
      evidence.audioStatus = 'unreadable';
      evidence.audioIssue = signal.aborted ? 'capture_aborted' : 'audio_decode';
    }
  }

  async function captureFrames(src, media, evidence, signal) {
    let copyUrl;
    try {
      if (media && typeof Blob === 'function' && typeof URL.createObjectURL === 'function') {
        if (!media.type.startsWith('audio/')) {
          copyUrl = URL.createObjectURL(new Blob([media.bytes], { type: media.type }));
          evidence.frameInput = 'local_blob';
          await seekFrames(copyUrl, evidence, signal);
        }
      }
      if (!signal.aborted && evidence.frames.size === 0 && src.startsWith('https:')) {
        evidence.frameInput = 'direct';
        await seekFrames(src, evidence, signal);
      }
    } finally {
      if (copyUrl) URL.revokeObjectURL(copyUrl);
    }
  }

  function samplePlaybackAudio(video, evidence) {
    if (liveAudio?.video === video && liveAudio.evidence === evidence) return;
    liveAudio?.stop();
    if (video.paused || evidence.audioStatus === 'captured' || evidence.audioStatus === 'pending'
        || evidence.playbackAudioTried || typeof video.captureStream !== 'function' || !window.AudioContext) return;
    evidence.playbackAudioTried = true;
    let stream;
    let context;
    let source;
    let processor;
    let silent;
    let timer;
    let count = 0;
    let stopped = false;
    const samples = new Float32Array(64000);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      if (processor) processor.onaudioprocess = null;
      processor?.disconnect();
      silent?.disconnect();
      source?.disconnect();
      stream?.getTracks().forEach(track => track.stop());
      if (context && context.state !== 'closed') void context.close().catch(() => {});
      if (liveAudio?.stop === stop) liveAudio = null;
      if (count >= 8000) {
        evidence.audioWav = wav([samples], count);
        evidence.audioSource = 'playback';
        evidence.audioStatus = 'captured';
      } else {
        evidence.audioStatus = 'unreadable';
      }
      delete evidence.audioSnapshot;
      if (!evidence.audioWav) delete evidence.audioStart;
    };
    try {
      stream = video.captureStream();
      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      context = new AudioContext({ sampleRate: 16000 });
      if (context.sampleRate !== 16000) throw new Error('Unsupported capture rate');
      source = context.createMediaStreamSource(new MediaStream(tracks));
      processor = context.createScriptProcessor(4096, 1, 1);
      silent = context.createGain();
      silent.gain.value = 0;
      source.connect(processor);
      processor.connect(silent);
      silent.connect(context.destination);
      evidence.audioStatus = 'pending';
      evidence.audioSnapshot = () => count >= 8000 ? wav([samples], count) : null;
      liveAudio = { video, evidence, stop };
      processor.onaudioprocess = event => {
        if (!count) evidence.audioStart = Math.max(0, video.currentTime - event.inputBuffer.duration);
        const input = event.inputBuffer.getChannelData(0).subarray(0, samples.length - count);
        samples.set(input, count);
        count += input.length;
        if (count === samples.length) stop();
      };
      timer = setTimeout(stop, 5200);
      void context.resume().catch(stop);
    } catch {
      stop();
    }
  }

  function prepare(video, visible) {
    if (!video || work) return;
    const evidence = evidenceFor(video);
    const src = sourceFor(evidence.src);
    if (!src || evidence.tried) return;
    evidence.tried = true;
    const controller = new AbortController();
    const abort = () => controller.abort();
    const job = { video, visible, controller, evidence, preempted: false };
    work = job;
    captures.signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 6500);
    const started = performance.now();
    const signal = controller.signal;
    const needsAudio = !evidence.audioWav;
    if (needsAudio) evidence.audioStatus = 'pending';
    evidence.pending = (async () => {
      const media = await readMedia(src, evidence, signal);
      if (signal.aborted) return;
      // The Blob takes its copy before decodeAudioData can detach the buffer.
      const frames = captureFrames(src, media, evidence, signal);
      if (needsAudio && !media) evidence.audioStatus = 'unreadable';
      await Promise.allSettled([frames, needsAudio && media ? decodeAudio(media.bytes, evidence, signal) : null]);
    })().finally(() => {
      clearTimeout(timeout);
      captures.signal.removeEventListener('abort', abort);
      if (job.preempted) {
        evidence.tried = false;
      } else {
        evidence.millis = Math.round(performance.now() - started);
      }
      if (evidence.audioStatus === 'pending' && !evidence.audioSnapshot) {
        evidence.audioStatus = signal.aborted ? 'unreadable' : 'unavailable';
      }
      evidence.pending = null;
      if (work === job) work = null;
    });
  }

  function preemptWork() {
    if (!work) return;
    const job = work;
    work = null;
    job.preempted = true;
    job.controller.abort();
  }

  function routeId(video, route) {
    const fromCard = linkedId(video);
    if (route && fromCard && fromCard !== route) return null;
    // A scroll can change the centered video before Instagram updates its URL.
    if (route && routeOwner && routeOwner !== video && !fromCard) return null;
    return fromCard || route || null;
  }

  function setActive(id, video) {
    if (active?.id === id && active?.video === video) return;
    if (!active && !id) return;
    active = id ? { id, video, token: ++token } : null;
    post({ type: 'current', reelId: id, token: active?.token ?? null });
  }

  function scan() {
    const match = location.pathname.match(pathPattern);
    if (!match || document.hidden) {
      proposed = null;
      setActive(null, null);
      liveAudio?.stop();
      preemptWork();
      return;
    }
    const items = candidates();
    const video = visibleVideo(items);
    if (liveAudio && liveAudio.video !== video) liveAudio.stop();
    const route = match[1];
    if (lastRoute !== route) {
      lastRoute = route;
      routeOwner = null;
    }
    const id = video && routeId(video, route);
    if (video && id && boundVideo === video && boundId && boundId !== id && !linkedId(video)
        && boundSource === mediaUrl(video)) {
      setActive(null, null);
      return;
    }
    const source = video && mediaUrl(video);
    if (id && proposed?.id === id && proposed?.video === video && proposed?.source === source) {
      if (route) routeOwner = video;
      boundVideo = video;
      boundId = id;
      boundSource = source;
      setActive(id, video);
    } else {
      setActive(null, null);
    }
    proposed = { id, video, source };
    if (!video) {
      liveAudio?.stop();
      preemptWork();
      return;
    }
    const evidence = evidenceFor(video);
    playbackSample(video, evidence);
    if (work && (work.video === video ? work.evidence !== evidence : work.visible !== video)) preemptWork();
    const connection = window.navigator?.connection;
    const ahead = connection?.saveData || connection?.effectiveType?.endsWith('2g') ? []
      : items.filter(item => item.video !== video && item.rect.top >= video.getBoundingClientRect().top)
        .sort((a, b) => a.rect.top - b.rect.top).slice(0, 2);
    const target = [video, ...ahead.map(item => item.video)]
      .find(item => !evidenceFor(item).tried && sourceFor(mediaUrl(item)));
    prepare(target, video);
    if (id) samplePlaybackAudio(video, evidence);
  }

  const timer = setInterval(scan, 300);
  window.reelRatings = {
    async rate(request) {
      const current = active;
      const route = location.pathname.match(pathPattern);
      if (!current || !route || current.token !== request.token ||
          current.id !== request.reelId || visibleVideo(candidates()) !== current.video ||
          routeId(current.video, route[1]) !== current.id) {
        post({ type: 'rating', requestId: request.requestId, stale: true });
        return;
      }
      const evidence = evidenceFor(current.video);
      playbackSample(current.video, evidence);
      const duration = current.video.duration;
      const muted = current.video.muted || current.video.volume === 0;
      if (evidence.pending && evidence.audioStatus === 'pending') {
        await Promise.race([evidence.pending, new Promise(resolve => setTimeout(resolve, 1200))]);
      }
      if (captures.signal.aborted) return;
      const audio = evidence.audioWav ?? evidence.audioSnapshot?.();
      post({
        type: 'rating', requestId: request.requestId,
        evidence: {
          frames: [...evidence.frames.values()].map(({ error, ...frame }) => frame),
          audio_wav: audio ?? null,
          audio_status: audio ? 'captured' : evidence.audioStatus,
          audio_source: audio ? evidence.audioSource ?? 'playback' : null,
          audio_start_seconds: audio ? evidence.audioStart : null,
          video_duration_seconds: Number.isFinite(duration) && duration <= 3600 ? duration : null,
          player_muted: muted,
          capture_ms: evidence.millis,
          capture_diagnostics: {
            source_kind: evidence.src.startsWith('blob:') ? 'blob' : sourceFor(evidence.src) ? 'https' : 'unavailable',
            seek_issue: evidence.seekIssue,
            playback_issue: evidence.playbackIssue,
            audio_issue: evidence.audioIssue,
            preparation: evidence.millis !== null ? 'finished' : evidence.pending ? 'pending' : 'not_started',
            frame_input: evidence.frameInput ?? null,
          },
        },
      });
    },
    stop() {
      clearInterval(timer);
      captures.abort();
      liveAudio?.stop();
      byVideo.clear();
      delete window.reelRatings;
    },
  };
  scan();
})();
true;
