const DEFAULTS = Object.freeze({
  limitEnabled: true,
  maxReels: 20,
  hours: 1.5,
  delayEnabled: true,
  seconds: 3,
  filterEnabled: true,
  strength: 'standard',
  blockedKeywords: '',
});

const HOUR = 3_600_000;
const MAX_HOURS = 24;
const numeric = (value, min, max) =>
  Number.isFinite(value) && value >= min && value <= max;

function validSettings(settings) {
  return ['limitEnabled', 'delayEnabled', 'filterEnabled'].every(key => typeof settings[key] === 'boolean')
    && Number.isInteger(settings.maxReels) && numeric(settings.maxReels, 1, 500)
    && numeric(settings.hours, 0.1, MAX_HOURS)
    && numeric(settings.seconds, 0, 300)
    && ['standard', 'strict'].includes(settings.strength)
    && typeof settings.blockedKeywords === 'string'
    && settings.blockedKeywords.length <= 500;
}

function eligible(reel, settings) {
  if (!settings.filterEnabled) return true;
  const caption = reel.caption.toLowerCase();
  const blocked = settings.blockedKeywords.toLowerCase().split(',').map(word => word.trim()).filter(Boolean);
  if (blocked.some(word => caption.includes(word))) return false;
  const decision = reel.classification;
  return decision?.verdict === 'allow'
    && (settings.strength === 'standard' || decision.margin >= 0.035);
}

function gate(settings, views, now, shared = false) {
  const latest = views.at(-1);
  const delayUntil = settings.delayEnabled
    ? (latest ?? -Infinity) + settings.seconds * 1000
    : -Infinity;
  const windowMs = settings.hours * HOUR;
  const recent = settings.limitEnabled ? views.filter(time => time > now - windowMs) : [];
  const limitUntil = recent.length >= settings.maxReels
    ? recent[recent.length - settings.maxReels] + windowMs
    : -Infinity;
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
    views: shared ? views : [...views.filter(time => time > now - MAX_HOURS * HOUR), now],
  };
}

module.exports = { DEFAULTS, validSettings, advance };
