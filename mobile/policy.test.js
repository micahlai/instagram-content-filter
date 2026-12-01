const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, validSettings, advance } = require('./policy');

const now = 6_000_000;
const reels = [
  { caption: 'A prank', classification: { verdict: 'skip' } },
  { caption: 'Charcoal study', classification: { verdict: 'allow', margin: 0.022 } },
  { caption: 'Camera angles', classification: { verdict: 'allow', margin: 0.045 } },
];

function run(overrides = {}, input = {}) {
  return advance({ reels, now, views: [], settings: { ...DEFAULTS, ...overrides }, ...input });
}

test('a direct share bypasses every control and leaves the view log alone', () => {
  const views = [now - 1000];
  assert.deepEqual(run({ maxReels: 1 }, { views, shared: true }), {
    status: 'ready', views, index: 0,
  });
  assert.equal(run({ maxReels: 1 }, { after: 0, views }).reason, 'limit');
  assert.equal(run({}, { after: 0 }).index, 1);
});

test('each combination of switches is evaluated independently', () => {
  for (const limitEnabled of [true, false]) {
    for (const delayEnabled of [true, false]) {
      for (const filterEnabled of [true, false]) {
        const settings = { maxReels: 1, limitEnabled, delayEnabled, filterEnabled };
        assert.equal(run(settings).index, filterEnabled ? 1 : 0);
        const result = run(settings, { views: [now - 1000] });
        if (limitEnabled || delayEnabled) {
          assert.equal(result.reason, limitEnabled ? 'limit' : 'delay');
        } else {
          assert.equal(result.index, filterEnabled ? 1 : 0);
          assert.deepEqual(result.views, [now - 1000, now]);
        }
      }
    }
  }
});

test('rolling limit and delay expire at their exact boundaries', () => {
  assert.equal(run({ maxReels: 1 }, { views: [now - 5_400_000] }).status, 'ready');
  assert.equal(run({ maxReels: 1 }, { views: [now - 5_399_999] }).until, now + 1);
  assert.equal(run({}, { views: [now - 3000] }).status, 'ready');
  assert.equal(run({}, { views: [now - 2999] }).until, now + 1);
});

test('strict strength and caption keywords apply only to filtered feed playback', () => {
  assert.equal(run({ strength: 'strict' }).index, 2);
  assert.equal(run({ blockedKeywords: ' CHARCOAL , ' }).index, 2);
  assert.equal(run({ filterEnabled: false, blockedKeywords: 'prank' }).index, 0);
  assert.equal(run({ strength: 'strict', blockedKeywords: 'camera' }).status, 'empty');
  assert.equal(run({}, { reels: [{ caption: 'missing evidence' }] }).status, 'empty');
});

test('settings restrict invalid numeric fields and preserve the requested defaults', () => {
  assert.equal(validSettings(DEFAULTS), true);
  assert.deepEqual([DEFAULTS.maxReels, DEFAULTS.hours, DEFAULTS.seconds], [20, 1.5, 3]);
  assert.equal(validSettings({ ...DEFAULTS, maxReels: 3.5 }), false);
  assert.equal(validSettings({ ...DEFAULTS, hours: Infinity }), false);
  assert.equal(validSettings({ ...DEFAULTS, seconds: -1 }), false);
});
