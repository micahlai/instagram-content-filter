const STORAGE_PREFIX = 'reel-ratings:outbox:';
const REVISION_KEY = 'reel-ratings:revision';
const MAX_PENDING = 40;
const MAX_PENDING_BYTES = 4_000_000;

function createOutbox({ storage, readLegacyRating, deliver, onEvent }) {
  let transaction = Promise.resolve();
  let running = false;
  let generation = 0;
  let controller;
  let timer;
  let retries = 0;
  let sending = false;
  const unreadable = new Set();

  function parseRecord(value) {
    try {
      const record = JSON.parse(value);
      if (record && typeof record.submission_id === 'string' && Number.isSafeInteger(record.revision)) {
        return record;
      }
    } catch {}
    return null;
  }

  const serial = operation => {
    const result = transaction.then(operation);
    transaction = result.catch(() => {});
    return result;
  };

  async function keys() {
    return (await storage.getAllKeys()).filter(key => key.startsWith(STORAGE_PREFIX)).sort();
  }

  async function nextRecord() {
    for (const key of await keys()) {
      if (unreadable.has(key)) continue;
      let record;
      try {
        record = parseRecord(await readLegacyRating?.(key));
      } catch {}
      if (!record) {
        try {
          record = parseRecord(await storage.getItem(key));
        } catch {}
      }
      if (record) return [key, record];
      unreadable.add(key);
      onEvent({ type: 'retry', reason: 'A saved rating could not be read. Other ratings will continue uploading.' });
    }
    return [];
  }

  function schedule(milliseconds) {
    clearTimeout(timer);
    if (running) timer = setTimeout(() => void flush(), milliseconds);
  }

  async function flush() {
    if (!running || sending) return;
    sending = true;
    const attempt = generation;
    let phase = 'listing saved ratings';
    try {
      const records = await serial(nextRecord);
      if (!running || attempt !== generation || !records.length) return;
      const [key, record] = records;
      phase = 'sending a saved rating';
      controller = new AbortController();
      const { type, reason } = await deliver(record, controller.signal);
      if (!running || attempt !== generation) return;
      if (type === 'invite') {
        onEvent({ type: 'invite' });
        return;
      }
      if (type === 'retry') {
        onEvent({ type, reason });
        schedule(Math.min(60000, 1500 * 2 ** Math.min(++retries, 6)));
        return;
      }
      phase = 'updating the queue after upload';
      await serial(() => storage.removeItem(key));
      retries = 0;
      onEvent({ type, reason, record });
      schedule(0);
    } catch {
      if (attempt === generation) {
        onEvent({ type: 'retry', reason: `Upload stalled while ${phase}. Saved ratings will retry.` });
        schedule(3000);
      }
    } finally {
      controller = undefined;
      sending = false;
      if (running && attempt !== generation) schedule(0);
    }
  }

  return {
    start() {
      running = true;
      unreadable.clear();
      if (!sending) schedule(0);
    },
    async enqueue(record) {
      const attempt = generation;
      const queued = await serial(async () => {
        if (!running || attempt !== generation) return false;
        const existing = (await keys()).filter(key => !unreadable.has(key));
        if (existing.length >= MAX_PENDING) return false;
        const previous = Number(await storage.getItem(REVISION_KEY)) || 0;
        const revision = Math.max(Date.now() * 1000, previous + 1);
        const serialized = JSON.stringify({ ...record, revision });
        const pendingBytes = existing.reduce((total, key) => total + (Number(key.split(':')[3]) || 0), 0);
        if (pendingBytes + serialized.length > MAX_PENDING_BYTES) return false;
        await storage.setItem(REVISION_KEY, String(revision));
        const key = `${STORAGE_PREFIX}${revision}:${serialized.length}:${record.submission_id}`;
        await storage.setItem(key, serialized);
        return true;
      });
      if (queued && running && attempt === generation && !retries) schedule(0);
      return queued;
    },
    stop() {
      running = false;
      generation++;
      controller?.abort();
      clearTimeout(timer);
    },
    clear() {
      this.stop();
      return serial(async () => {
        const pending = await keys();
        if (pending.length) await storage.multiRemove(pending);
      });
    },
  };
}

module.exports = { createOutbox };
