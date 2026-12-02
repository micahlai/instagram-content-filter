const assert = require('node:assert/strict');
const test = require('node:test');
const { createOutbox } = require('./outbox');

function storageFixture() {
  const rows = new Map();
  return {
    rows,
    getAllKeys: async () => [...rows.keys()],
    getItem: async key => rows.get(key) ?? null,
    setItem: async (key, value) => { rows.set(key, value); },
    removeItem: async key => { rows.delete(key); },
    multiRemove: async keys => { for (const key of keys) rows.delete(key); },
  };
}

test('queued ratings survive restarts and continue in revision order', async () => {
  const storage = storageFixture();
  const stalled = new Promise(() => {});
  const original = createOutbox({ storage, deliver: () => stalled, onEvent() {} });
  original.start();
  assert.equal(await original.enqueue({ submission_id: 'first', rating: 1 }), true);
  assert.equal(await original.enqueue({ submission_id: 'second', rating: 5 }), true);
  original.stop();

  const delivered = [];
  let resolveDrain;
  const drained = new Promise(resolve => { resolveDrain = resolve; });
  const restarted = createOutbox({
    storage,
    async deliver(row) {
      delivered.push(row);
      return 'sent';
    },
    onEvent() {
      if (delivered.length === 2) resolveDrain();
    },
  });
  restarted.start();
  try {
    await drained;
    assert.deepEqual(delivered.map(row => row.rating), [1, 5]);
    assert.ok(delivered[0].revision < delivered[1].revision);
    assert.equal([...storage.rows.keys()].filter(key => key.includes(':outbox:')).length, 0);
  } finally {
    restarted.stop();
  }
});

test('pausing prevents new uploads and clears unsent media', async () => {
  const storage = storageFixture();
  const queue = createOutbox({ storage, deliver: async () => 'retry', onEvent() {} });
  queue.start();
  await queue.enqueue({ submission_id: 'draft', audio_wav: 'raw' });
  await queue.clear();
  assert.equal(await queue.enqueue({ submission_id: 'later' }), false);
  assert.equal([...storage.rows.values()].some(value => value.includes('raw')), false);
});
