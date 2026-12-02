import { hasContentRules } from './policy';
import candidates from '../extension/candidates';
import filter from '../extension/filter';

export function liveToggles(settings) {
  const { limitEnabled, delayEnabled } = settings;
  return { limitEnabled, delayEnabled, filterEnabled: hasContentRules(settings) };
}

export function startLiveScript(settings) {
  return `(() => {
    if (location.origin !== 'https://www.instagram.com' || window.top !== window || !document.documentElement || window.reelsCompanion) return;
    const pending = new Map();
    const documentId = Date.now().toString(36) + Math.random().toString(36).slice(2);
    let nextId = 0;
    let navigationHeight = 60;
    let reportedHeight;
    function updateNavigation() {
      const candidates = document.querySelectorAll('a[href="/reels/"], a[href="/direct/inbox/"], a[href="/explore/"]');
      let height = 0;
      for (const link of candidates) {
        for (let bar = link.parentElement; bar && bar !== document.body; bar = bar.parentElement) {
          const rect = bar.getBoundingClientRect();
          if (rect.width >= innerWidth * .8 && rect.height >= 35 && rect.height <= 110 && rect.bottom >= innerHeight - 6) {
            height = Math.max(height, Math.min(120, Math.ceil(innerHeight - rect.top)));
            break;
          }
        }
      }
      navigationHeight = height || 60;
      if (navigationHeight === reportedHeight) return;
      document.documentElement.style.setProperty('--reels-nav-height', navigationHeight + 'px');
      if (window.ReactNativeWebView) {
        reportedHeight = navigationHeight;
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'navigation-height', height: navigationHeight }));
      }
    }
    const inNavigation = y => y >= innerHeight - navigationHeight;
    document.addEventListener('click', event => {
      if (inNavigation(event.clientY) && event.target.closest?.('a[href],button')) {
        window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'navigation-tap' }));
      }
    }, true);
    updateNavigation();
    setInterval(updateNavigation, 500);
    const reelHost = {
      settings: ${JSON.stringify(liveToggles(settings))},
      revision: 0,
      inNavigation,
      feedState(active) {
        window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'feed-state', active }));
      },
      request(message) {
        return new Promise(resolve => {
          const id = documentId + ':' + ++nextId;
          const timer = setTimeout(() => {
            pending.delete(id);
            resolve({ error: 'Reels controls did not respond. Try again.' });
          }, 14000);
          pending.set(id, value => { clearTimeout(timer); resolve(value); });
          window.ReactNativeWebView.postMessage(JSON.stringify({ ...message, id }));
        });
      },
    };
    window.reelsCompanion = Object.freeze({
      reply(id, result) {
        const resolve = pending.get(id);
        if (!resolve) return;
        pending.delete(id);
        resolve(result);
      },
      update(next) {
        reelHost.settings = next;
        reelHost.revision++;
      },
    });
    const style = document.createElement('style');
    style.textContent = 'html[data-reels-filter-lab] video:not([data-reels-filter-approved], [data-reels-filter-sampling]) { visibility: hidden !important; }';
    document.documentElement.append(style);
    ${candidates}
    ${filter}
  })(); true;`;
}

export function backgroundReelsScript(lane) {
  return `(() => {
    if (location.origin !== 'https://www.instagram.com' || window.top !== window ||
        !location.pathname.startsWith('/reels') || window.reelsBackground) return;
    ${candidates}
    const pending = new Map();
    const controller = new AbortController();
    window.reelsBackground = (id, result) => { pending.get(id)?.(result); };
    const ask = message => new Promise(resolve => {
      const id = String(Date.now()) + ':' + Math.random().toString().slice(2);
      const timer = setTimeout(() => { pending.delete(id); resolve({}); }, 14000);
      pending.set(id, result => { clearTimeout(timer); pending.delete(id); resolve(result); });
      window.ReactNativeWebView?.postMessage(JSON.stringify({ ...message, id }));
    });
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    const report = stats => window.ReactNativeWebView?.postMessage(JSON.stringify({ type: 'scan-complete', ...stats }));
    async function scan() {
      const seen = new Set();
      let assigned = 0;
      let rendered = 0;
      await pause(700 + ${lane} * 250);
      for (let step = 0; step < ${lane}; step++) {
        ReelCandidates.nextNative();
        await pause(400);
      }
      for (let step = 0; step < 30 && assigned < 16; step++) {
        const cards = ReelCandidates.discover();
        rendered = Math.max(rendered, cards.length);
        const index = ReelCandidates.currentIndex(cards);
        for (const card of cards.slice(Math.max(0, index))) {
          const path = card.permalink || (card === cards[index] ? location.pathname.match(/^\\/reels?\\/[\\w-]+\\/?$/)?.[0] : '');
          if (!path || seen.has(path) || assigned >= 16) continue;
          seen.add(path);
          if (!(await ask({ type: 'reserve', path })).ok) continue;
          assigned++;
          try {
            const { text, frames, poster } = await ReelCandidates.sample(card, controller.signal);
            await ask({ type: 'candidate', path, evidence: { text, frames, poster } });
          } catch {}
        }
        if (!ReelCandidates.nextNative()) await pause(650);
        else await pause(400);
      }
      report({ rendered, links: seen.size });
    }
    void scan().catch(() => report({ rendered: 0, links: 0 }));
  })(); true;`;
}
