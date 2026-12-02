const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { createLocalProfile, webScaleScript } = require('./local-profile');

test('counts each seen Reel once and restores its latest rating and the saved WebView size', async () => {
  const values = new Map();
  const storage = {
    async getItem(key) { return values.get(key) ?? null; },
    async getAllKeys() { return [...values.keys()]; },
    async multiGet(keys) { return keys.map(key => [key, values.get(key)]); },
    async setItem(key, value) { values.set(key, value); },
  };
  const profile = createLocalProfile(storage);
  assert.equal(await profile.load(), 100);
  await Promise.all([
    profile.see('reel-a'),
    profile.see('reel-a'),
    profile.see('reel-b'),
    profile.see('reel-c'),
    profile.rate('reel-a', 1),
    profile.rate('reel-a', 5),
    profile.rate('reel-b', 3),
    profile.setScale(80),
    profile.setPanelSize('Compact'),
  ]);
  const reopened = createLocalProfile(storage);
  assert.equal(await reopened.load(), 80);
  assert.equal(await reopened.panelSize(), 'Compact');
  assert.deepEqual(reopened.stats(), { seen: 3, rated: 2, distribution: [0, 0, 1, 0, 1] });
});

test('WebView scale replaces existing viewport settings and can be reset', () => {
  const viewport = { content: 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover' };
  const context = { document: { querySelector: () => viewport } };
  vm.runInNewContext(webScaleScript(80), context);
  assert.equal(viewport.content, 'width=device-width, initial-scale=0.8, viewport-fit=cover');
  vm.runInNewContext(webScaleScript(100), context);
  assert.equal(viewport.content, 'width=device-width, initial-scale=1, viewport-fit=cover');
});
