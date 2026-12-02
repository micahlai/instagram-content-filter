const SCALE_KEY = 'reel-ratings:web-scale';
const PANEL_KEY = 'reel-ratings:panel-size';
const REEL_PREFIX = 'reel-ratings:local-reel:';
const REEL_ID = /^[A-Za-z0-9_-]{3,32}$/;
const WEB_SCALES = [100, 90, 80];
const PANEL_SIZES = ['Compact', 'Standard', 'Wide'];

function createLocalProfile(storage) {
  const reels = new Map();
  let writes = Promise.resolve();

  function save(key, value) {
    const operation = writes.then(() => storage.setItem(key, String(value)));
    writes = operation.catch(() => {});
    return operation;
  }

  return {
    async load() {
      const [scale, keys] = await Promise.all([storage.getItem(SCALE_KEY), storage.getAllKeys()]);
      const reelKeys = keys.filter(key => key.startsWith(REEL_PREFIX));
      if (reelKeys.length) {
        for (const [key, value] of await storage.multiGet(reelKeys)) {
          const id = key.slice(REEL_PREFIX.length);
          if (REEL_ID.test(id) && typeof value === 'string' && /^[0-5]$/.test(value)) {
            reels.set(id, Number(value));
          }
        }
      }
      return WEB_SCALES.includes(Number(scale)) ? Number(scale) : WEB_SCALES[0];
    },
    setScale(scale) {
      return save(SCALE_KEY, scale);
    },
    async panelSize() {
      const size = await storage.getItem(PANEL_KEY);
      return PANEL_SIZES.includes(size) ? size : 'Standard';
    },
    setPanelSize(size) {
      return save(PANEL_KEY, size);
    },
    see(id) {
      if (reels.has(id)) return;
      reels.set(id, 0);
      return save(REEL_PREFIX + id, 0);
    },
    rate(id, rating) {
      reels.set(id, rating);
      return save(REEL_PREFIX + id, rating);
    },
    stats() {
      const distribution = [0, 0, 0, 0, 0];
      let rated = 0;
      for (const rating of reels.values()) {
        if (rating === 0) continue;
        distribution[rating - 1]++;
        rated++;
      }
      return { seen: reels.size, rated, distribution };
    },
  };
}

function webScaleScript(scale) {
  return `(() => {
    const scale = ${JSON.stringify(String(scale / 100))};
    let viewport = document.querySelector('meta[name="viewport"]');
    if (!viewport) {
      viewport = document.createElement('meta');
      viewport.name = 'viewport';
      document.head.appendChild(viewport);
    }
    const directives = viewport.content.split(',').map(value => value.trim())
      .filter(value => value && !/^(width|initial-scale|minimum-scale|maximum-scale|user-scalable)\\s*=/i.test(value));
    viewport.content = ['width=device-width', 'initial-scale=' + scale, ...directives].join(', ');
  })(); true;`;
}

module.exports = { createLocalProfile, PANEL_SIZES, REEL_ID, WEB_SCALES, webScaleScript };
