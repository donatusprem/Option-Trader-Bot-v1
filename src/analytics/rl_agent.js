// src/analytics/rl_agent.js
/**
 * Lightweight Reinforcement Learning agent for incremental strategy optimisation.
 * Implements a simple linear policy gradient (policy = weights * state).
 * State vector consists of recent technical‑indicator values, position exposure,
 * realised PnL and volatility metrics.
 * Action is a set of delta adjustments to strategy parameters (e.g., EMA periods).
 */
import fs from 'fs';
import path from 'path';

class RLAgent {
  constructor({ learningRate = 0.01, entropyCoeff = 0.01 } = {}) {
    // Initialise weight vector with small random values
    this.weights = [];
    this.learningRate = learningRate;
    this.entropyCoeff = entropyCoeff;
    this.stateSize = null; // will be set on first update
    this.loadState();
  }

  // Load persisted weights if they exist
  loadState() {
    const statePath = path.resolve('data', 'rl_agent_state.json');
    if (fs.existsSync(statePath)) {
      try {
        const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        this.weights = data.weights;
        this.stateSize = data.stateSize;
        console.log('[RL] Loaded persisted state');
      } catch (e) {
        console.warn('[RL] Failed to parse persisted state, starting fresh');
      }
    }
  }

  // Persist the current weights
  saveState() {
    const statePath = path.resolve('data', 'rl_agent_state.json');
    const data = {
      weights: this.weights,
      stateSize: this.stateSize,
    };
    fs.writeFileSync(statePath, JSON.stringify(data, null, 2));
    console.log('[RL] Saved state');
  }

  // Ensure weight vector matches state size
  ensureWeights(stateVector) {
    if (!this.stateSize) {
      this.stateSize = stateVector.length;
      this.weights = new Array(this.stateSize).fill(0).map(() => Math.random() * 0.01);
    }
  }

  // Compute action (parameter deltas) from state using linear policy
  computeAction(stateVector) {
    this.ensureWeights(stateVector);
    const raw = stateVector.reduce((sum, val, i) => sum + val * this.weights[i], 0);
    const delta = Math.tanh(raw); // map to [-1,1]
    return delta;
  }

  // Update policy via REINFORCE style gradient
  update(stateVector, reward) {
    this.ensureWeights(stateVector);
    if (!this.baseline) this.baseline = reward;
    const advantage = reward - this.baseline;
    this.baseline = 0.99 * this.baseline + 0.01 * reward;
    for (let i = 0; i < this.weights.length; i++) {
      const grad = stateVector[i] * advantage;
      const entropyGrad = this.entropyCoeff * Math.sign(this.weights[i]);
      this.weights[i] += this.learningRate * (grad - entropyGrad);
    }
    this.saveState();
  }
}

export default RLAgent;
