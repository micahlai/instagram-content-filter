const { BLOCK_CATEGORIES } = require('./block-categories');

const DEFAULTS = Object.freeze({
  limitEnabled: true,
  maxReels: 20,
  hours: 1.5,
  delayEnabled: true,
  seconds: 3,
  filterEnabled: true,
  strength: 'standard',
  blockedKeywords: '',
  includeKeywords: '',
  backgroundWindows: 1,
  blockedCategories: Object.freeze([]),
});

const HOUR = 3_600_000;
const MAX_HOURS = 24;
const MAX_REELS = 500;
const numeric = (value, min, max) =>
  Number.isFinite(value) && value >= min && value <= max;

function validSettings(settings) {
  return ['limitEnabled', 'delayEnabled', 'filterEnabled'].every(key => typeof settings[key] === 'boolean')
    && Number.isInteger(settings.backgroundWindows) && numeric(settings.backgroundWindows, 1, 5)
    && Number.isInteger(settings.maxReels) && numeric(settings.maxReels, 1, MAX_REELS)
    && numeric(settings.hours, 0.1, MAX_HOURS)
    && numeric(settings.seconds, 0, 300)
    && ['standard', 'strict'].includes(settings.strength)
    && Array.isArray(settings.blockedCategories)
    && settings.blockedCategories.length <= BLOCK_CATEGORIES.length
    && settings.blockedCategories.every(id => BLOCK_CATEGORIES.some(category => category.id === id))
    && ['blockedKeywords', 'includeKeywords'].every(key =>
      typeof settings[key] === 'string' && settings[key].length <= 500);
}

function filterRules(settings) {
  const phrases = input => [...new Set(input.toLowerCase().split(',').map(part => part.trim()).filter(Boolean))];
  const selected = new Set(settings.blockedCategories);
  const categoryPhrases = BLOCK_CATEGORIES.filter(category => selected.has(category.id))
    .flatMap(category => category.descriptions);
  const customBlock = phrases(settings.blockedKeywords);
  const block = [...new Set([...customBlock, ...categoryPhrases])];
  const presetBlock = categoryPhrases.filter(phrase => !customBlock.includes(phrase));
  return { include: phrases(settings.includeKeywords), block, presetBlock, strength: settings.strength };
}

function hasContentRules(settings) {
  const rules = filterRules(settings);
  return settings.filterEnabled && Boolean(rules.include.length || rules.block.length);
}

function eligible(reel, settings) {
  if (!hasContentRules(settings)) return true;
  if (reel.classification?.profile === 'custom') return reel.classification.verdict === 'allow';
  const { include, block } = filterRules(settings);
  const caption = reel.caption.toLowerCase();
  return !block.some(phrase => caption.includes(phrase))
    && (!include.length || include.some(phrase => caption.includes(phrase)));
}

function gate(settings, views, now, shared = false) {
  const latest = views.at(-1);
  const delayUntil = settings.delayEnabled
    ? (latest ?? -Infinity) + settings.seconds * 1000
    : -Infinity;
  const resetMs = settings.hours * HOUR;
  let limitUntil = -Infinity;
  if (settings.limitEnabled && latest !== undefined && now < latest + resetMs) {
    let count = 1;
    for (let index = views.length - 2; index >= 0 && count < settings.maxReels; index--) {
      if (views[index + 1] - views[index] >= resetMs) break;
      count++;
    }
    if (count >= settings.maxReels) limitUntil = latest + resetMs;
  }
  const until = Math.max(delayUntil, limitUntil);
  // A direct share is always playable. Moving beyond it uses the feed gate.
  if (shared || until <= now) return null;
  return { until, reason: limitUntil >= delayUntil ? 'limit' : 'delay' };
}

function advance({ settings, views, now, reels, after = -1, shared = false }) {
  const blocked = gate(settings, views, now, shared);
  if (blocked) return { status: 'blocked', ...blocked };
  const index = reels.findIndex((reel, index) => index > after && (shared || eligible(reel, settings)));
  if (index === -1) return { status: 'empty' };
  return {
    status: 'ready',
    index,
    views: shared ? views : [...views, now].slice(-MAX_REELS),
  };
}

module.exports = { DEFAULTS, validSettings, advance, gate, eligible, filterRules, hasContentRules };
