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
      return { type: 'sent' };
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
  const queue = createOutbox({ storage, deliver: async () => ({ type: 'retry' }), onEvent() {} });
  queue.start();
  await queue.enqueue({ submission_id: 'draft', audio_wav: 'raw' });
  await queue.clear();
  assert.equal(await queue.enqueue({ submission_id: 'later' }), false);
  assert.equal([...storage.rows.values()].some(value => value.includes('raw')), false);
});

test('reports temporary collector failures and preserves the queued payload', async () => {
  const storage = storageFixture();
  let report;
  const event = new Promise(resolve => { report = resolve; });
  const queue = createOutbox({
    storage,
    deliver: async () => ({ type: 'retry', reason: 'Temporary error' }),
    onEvent: report,
  });
  queue.start();
  try {
    await queue.enqueue({ submission_id: 'retry', rating: 4 });
    assert.deepEqual(await event, { type: 'retry', reason: 'Temporary error' });
    assert.equal([...storage.rows.values()].filter(value => value.includes('retry')).length, 1);
  } finally {
    queue.stop();
  }
});

test('recovers a legacy file and uploads past a damaged entry without deleting it', async () => {
  const storage = storageFixture();
  const bad = 'reel-ratings:outbox:1:100:bad';
  const legacy = 'reel-ratings:outbox:2:5000:legacy';
  const healthy = 'reel-ratings:outbox:3:100:healthy';
  storage.rows.set(bad, '{');
  storage.rows.set(legacy, null);
  storage.rows.set(healthy, '{"submission_id":"healthy","revision":3,"rating":4}');
  const getItem = storage.getItem;
  storage.getItem = async key => {
    if (key === legacy) throw new Error('Native storage read failed');
    return getItem(key);
  };
  const recovered = { submission_id: 'legacy', revision: 2, rating: 5, audio_wav: 'A'.repeat(5000) };
  const delivered = [];
  let resolveDrain;
  const drained = new Promise(resolve => { resolveDrain = resolve; });
  const queue = createOutbox({
    storage,
    readLegacyRating: async key => key === legacy ? JSON.stringify(recovered) : null,
    async deliver(record) {
      delivered.push(record);
      return { type: 'sent' };
    },
    onEvent(event) {
      if (event.type === 'sent' && delivered.length === 2) resolveDrain();
    },
  });
  queue.start();
  try {
    await drained;
    assert.deepEqual(delivered, [recovered, { submission_id: 'healthy', revision: 3, rating: 4 }]);
    assert.deepEqual([...storage.rows.keys()], [bad]);
  } finally {
    queue.stop();
  }
});
