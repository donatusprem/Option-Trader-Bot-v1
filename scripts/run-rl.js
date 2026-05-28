// scripts/run-rl.js
/**
 * Runs the reinforcement learning post‑processing step.
 * - Loads the latest state buffer (data/rl_buffer.json).
 * - Computes a delta action using the persisted RLAgent.
 * - Writes the suggested parameter adjustments to data/rl_suggested_params.json.
 * - If incrementalLearning is enabled, automatically merges the suggestion into
 *   config/strategies.json.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import RLAgent from '../src/analytics/rl_agent.js';

// Load state buffer (if any)
const bufferPath = path.resolve('data', 'rl_buffer.json');
let buffer = [];
if (fs.existsSync(bufferPath)) {
  try {
    const raw = JSON.parse(fs.readFileSync(bufferPath, 'utf8'));
    if (Array.isArray(raw)) buffer = raw;
  } catch (_) {
    console.warn('[RL] Failed to parse rl_buffer.json, starting empty');
  }
}

// Derive a representative state vector – use the most recent entry or the average.
let stateVector = [];
if (buffer.length > 0) {
  const dim = buffer[0].length;
  stateVector = new Array(dim).fill(0);
  for (const vec of buffer) {
    for (let i = 0; i < dim; i++) stateVector[i] += vec[i];
  }
  stateVector = stateVector.map(v => v / buffer.length);
} else {
  stateVector = [0, 0];
}

// Initialise RL agent (it will load persisted weights if present)
const agent = new RLAgent({ learningRate: 0.01, entropyCoeff: 0.01 });
const delta = agent.computeAction(stateVector);

// Map delta to a concrete parameter adjustment. For demo we adjust supertrend period.
const adjustment = Math.round(delta); // -1, 0, or 1 roughly
const suggestion = adjustment !== 0 ? { supertrend: { period: adjustment } } : {};

// Write suggestion file
const suggestionPath = path.resolve('data', 'rl_suggested_params.json');
fs.writeFileSync(suggestionPath, JSON.stringify(suggestion, null, 2));
console.log('[RL] Suggested params written to', suggestionPath);

// Auto‑apply if incrementalLearning flag is true
const configPath = path.resolve('config', 'strategies.json');
if (fs.existsSync(configPath)) {
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  if (cfg.incrementalLearning) {
    if (suggestion.supertrend) {
      cfg.indicators = cfg.indicators || {};
      cfg.indicators.supertrend = cfg.indicators.supertrend || {};
      const current = cfg.indicators.supertrend.period || 10;
      cfg.indicators.supertrend.period = Math.max(5, Math.min(20, current + suggestion.supertrend.period));
    }
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
    console.log('[RL] Auto‑applied suggestion to config/strategies.json');
  }
}
