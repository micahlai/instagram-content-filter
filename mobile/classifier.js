const frames = require('./assets/sample-frames.json');

const useLocalClassifier = __DEV__ && process.env.EXPO_PUBLIC_REELS_CLASSIFIER === 'local';
const decisions = new Map();

async function classifyEvidence(evidence) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch('http://127.0.0.1:8765/classify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Reels-Filter': '1' },
      body: JSON.stringify(evidence),
      signal: controller.signal,
      credentials: 'omit',
      redirect: 'error',
    }).catch(() => {
      throw new Error(controller.signal.aborted
        ? 'The local classifier timed out. Try this Reel again.'
        : 'Could not reach the local classifier on port 8765.');
    });
    if (!response.ok) throw new Error(`The local classifier returned HTTP ${response.status}. Try again.`);
    const classification = await response.json().catch(() => {
      throw new Error('The local classifier returned an unreadable response.');
    });
    if (!['allow', 'skip', 'uncertain'].includes(classification?.verdict)) {
      throw new Error('Invalid classifier result');
    }
    if (evidence.rules && classification.profile !== 'custom') {
      throw new Error('Restart the local classifier to load support for custom topics.');
    }
    if (evidence.rules?.presetBlock?.length && !classification.preset_calibration) {
      throw new Error('Restart the local classifier to load the updated preset rules.');
    }
    return classification;
  } finally {
    clearTimeout(timeout);
  }
}

async function classifyFixture(reel, rules) {
  const key = JSON.stringify([reel.caption, rules]);
  if (decisions.has(key)) return decisions.get(key);
  const classification = await classifyEvidence({ frames, poster: '', text: reel.caption, rules });
  const classified = { ...reel, classification };
  decisions.set(key, classified);
  return classified;
}

module.exports = { classifyFixture, classifyEvidence, useLocalClassifier };
