const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, validSettings, advance, hasContentRules } = require('./policy');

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
        const settings = { maxReels: 1, limitEnabled, delayEnabled, filterEnabled, blockedKeywords: 'prank' };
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

test('inactivity limit and delay expire at their exact boundaries', () => {
  assert.equal(run({ maxReels: 1 }, { views: [now - 5_400_000] }).status, 'ready');
  assert.equal(run({ maxReels: 1 }, { views: [now - 5_399_999] }).until, now + 1);
  assert.equal(run({}, { views: [now - 3000] }).status, 'ready');
  assert.equal(run({}, { views: [now - 2999] }).until, now + 1);
});

test('empty or whitespace-only lists behave like the ML switch is off', () => {
  for (const rules of [{}, { includeKeywords: ' ,  ', blockedKeywords: ', ' }]) {
    assert.equal(hasContentRules({ ...DEFAULTS, ...rules }), false);
    assert.deepEqual(run(rules), run({ ...rules, filterEnabled: false }));
  }
});

test('settings restrict invalid numeric fields and preserve the requested defaults', () => {
  assert.equal(validSettings(DEFAULTS), true);
  assert.deepEqual([DEFAULTS.maxReels, DEFAULTS.hours, DEFAULTS.seconds], [20, 1.5, 3]);
  assert.equal(validSettings({ ...DEFAULTS, maxReels: 3.5 }), false);
  assert.equal(validSettings({ ...DEFAULTS, hours: Infinity }), false);
  assert.equal(validSettings({ ...DEFAULTS, seconds: -1 }), false);
});

test('configured rules replace built-in recommendations and vetoes', () => {
  assert.equal(run({ includeKeywords: 'prank' }).index, 0);
  assert.equal(run({ includeKeywords: 'no match' }).status, 'empty');
  assert.equal(run({ blockedKeywords: 'prank' }).index, 1);
  assert.equal(run({ filterEnabled: false, blockedKeywords: 'prank' }).index, 0);
  assert.equal(validSettings({ ...DEFAULTS, includeKeywords: 'x'.repeat(501) }), false);
});

test('include keywords use OR matching, while a block match still wins', () => {
  const settings = { includeKeywords: 'mountains, charcoal', strength: 'strict' };
  assert.equal(run(settings).index, 1);
  assert.equal(run({ ...settings, blockedKeywords: 'charcoal' }).status, 'empty');
  assert.equal(run({ ...settings, includeKeywords: 'mountains, prank' }).index, 0);
});

test('every counted Reel moves the reset deadline and a full break restores the entire allowance', () => {
  const reset = 5_400_000;
  const start = now - reset - 300_000;
  const partial = Array.from({ length: 10 }, (_, index) => start + index * 120_000);
  const last = partial.at(-1);
  const options = { maxReels: 20, delayEnabled: false };
  const full = partial.concat(Array.from({ length: 10 }, (_, index) => last + (index + 1) * 120_000));

  assert.equal(run(options, { views: partial, now: last + reset }).status, 'ready');
  const resumed = run(options, { views: partial, now: last + reset });
  const newSession = [...resumed.views, ...Array.from({ length: 18 }, (_, index) => last + reset + (index + 1) * 1000)];
  assert.equal(run(options, { views: newSession, now: newSession.at(-1) + 1000 }).status, 'ready');

  const latest = full.at(-1);
  assert.deepEqual(run(options, { views: full, now }), { status: 'blocked', reason: 'limit', until: latest + reset });
  assert.equal(run(options, { views: full, now: latest + reset - 1 }).status, 'blocked');
  assert.equal(run(options, { views: full, now: latest + reset }).status, 'ready');
});

test('a continuous session keeps its view count across more than 24 hours', () => {
  const hour = 3_600_000;
  const options = { maxReels: 4, delayEnabled: false, hours: 12 };
  let views = [];
  for (let index = 0; index < 4; index++) {
    const next = run(options, { views, now: index * 10 * hour });
    assert.equal(next.status, 'ready');
    views = next.views;
  }
  assert.deepEqual(run(options, { views, now: 31 * hour }), { status: 'blocked', reason: 'limit', until: 42 * hour });
});

test('selected categories add specific descriptions alongside custom block topics', () => {
  const { filterRules } = require('./policy');
  const { BLOCK_CATEGORIES } = require('./block-categories');
  const defaults = filterRules(DEFAULTS);
  assert.deepEqual(defaults.block, []);
  const settings = { ...DEFAULTS, blockedCategories: ['brainrot', 'suggestive'], blockedKeywords: ' giveaways ' };
  assert.equal(validSettings(settings), true);
  assert.equal(hasContentRules({ ...settings, blockedKeywords: '' }), true);
  assert.equal(hasContentRules({ ...settings, filterEnabled: false }), false);
  assert.equal(validSettings({ ...settings, blockedCategories: ['unknown'] }), false);
  const { block } = filterRules(settings);
  assert.ok(block.includes('giveaways'));
  assert.ok(block.includes(BLOCK_CATEGORIES.find(category => category.id === 'brainrot').descriptions[0]));
  assert.ok(block.includes(BLOCK_CATEGORIES.find(category => category.id === 'suggestive').descriptions[0]));
  assert.ok(!block.includes(BLOCK_CATEGORIES.find(category => category.id === 'memes').descriptions[0]));
});

test('background window count accepts only whole numbers from one to five', () => {
  for (const backgroundWindows of [1, 2, 3, 4, 5]) {
    assert.equal(validSettings({ ...DEFAULTS, backgroundWindows }), true);
  }
  for (const backgroundWindows of [0, 6, 1.5, '5']) {
    assert.equal(validSettings({ ...DEFAULTS, backgroundWindows }), false);
  }
});
