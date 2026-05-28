// src/analytics/rl_data_collector.js
/**
 * Collects state vectors for the RL agent.
 * State includes recent indicator values, position exposure, realised PnL and volatility.
 */

const fs = require('fs');
const path = 'data/rl_buffer.json';
const MAX_BUFFER = 200; // keep last 200 observations

function loadBuffer() {
  if (fs.existsSync(path)) {
    try {
      const data = JSON.parse(fs.readFileSync(path, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch (e) {
      console.warn('[RL] Failed to parse buffer, starting fresh');
    }
  }
  return [];
}

function saveBuffer(buffer) {
  fs.writeFileSync(path, JSON.stringify(buffer, null, 2));
}

function pushState(stateVector) {
  const buffer = loadBuffer();
  buffer.push(stateVector);
  if (buffer.length > MAX_BUFFER) buffer.shift();
  saveBuffer(buffer);
}

module.exports = { pushState };
