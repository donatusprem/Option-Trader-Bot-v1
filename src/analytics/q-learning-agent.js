/**
 * Tabular Q-Learning exit agent.
 *
 * Controls exit timing for an open option trade. Called every bar instead of
 * (or alongside) evaluateExit(). Returns one of:
 *   'HOLD'    — do nothing
 *   'EXIT'    — close position now
 *   'TIGHTEN' — shrink trailingActivationPct aggressively
 *
 * State space (8 discretized features):
 *   pnl_pct         — current P&L % vs entry (bucketed)
 *   bars_held_norm  — bars held / max expected bars
 *   momentum        — direction of last N-bar premium change
 *   volatility      — current VIX bucket
 *   dist_to_sl      — distance to structural SL as % of entry
 *   dist_to_tgt     — distance to target as % of entry
 *   trailing_active — 0 or 1
 *   peak_gain       — HWM profit %
 *
 * Q-table is persisted to disk so training accumulates across sessions.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';

const Q_TABLE_PATH = path.resolve('data_bank/q_table.json');
const ALPHA  = 0.1;   // learning rate
const GAMMA  = 0.9;   // discount factor
const EPSILON_INIT  = 0.3;   // exploration (decays over time)
const EPSILON_MIN   = 0.05;
const EPSILON_DECAY = 0.995;
const ACTIONS = ['HOLD', 'EXIT', 'TIGHTEN'];
const MAX_BARS  = 390; // ~6.5hr session worth of 1m bars

export class QLearningAgent {
  constructor() {
    this.eps = EPSILON_INIT;
    this.persistenceEnabled = true;
    this.q   = this._load(); // _load may overwrite this.eps if it finds it
    this._trajectory = []; // [{state, action, reward}] for current trade
  }

  setPersistence(enabled) {
    this.persistenceEnabled = enabled;
    if (!enabled) return;
    // If enabling, reload to catch up (still risky with parallel, but better)
    this.q = this._load();
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Choose action for the current bar.
   * @param {object} trade  — open trade object
   * @param {object} snap   — { worst, best, ageMinutes, currentVix }
   * @returns {'HOLD'|'EXIT'|'TIGHTEN'}
   */
  act(trade, snap) {
    const s = this._stateKey(trade, snap);
    const action = Math.random() < this.eps
      ? ACTIONS[Math.floor(Math.random() * ACTIONS.length)]
      : this._bestAction(s);
    this._trajectory.push({ state: s, action, reward: this._stepReward(snap) });
    return action;
  }

  /**
   * Call when a trade closes. Propagates terminal reward and updates Q-table.
   * @param {number} finalPnlPct — realised P&L % (positive = win)
   * @param {string} exitReason
   */
  learn(finalPnlPct, exitReason) {
    if (!this._trajectory.length) return;

    const terminalReward = this._terminalReward(finalPnlPct, exitReason);
    const traj = this._trajectory;

    for (let i = traj.length - 1; i >= 0; i--) {
      const { state, action } = traj[i];
      const isLast = i === traj.length - 1;
      const nextMaxQ = isLast ? 0 : Math.max(...ACTIONS.map(a => this._q(traj[i + 1].state, a)));
      const reward   = isLast ? terminalReward : traj[i].reward;
      const key = `${state}:${action}`;
      const oldQ = this.q[key] ?? 0;
      this.q[key] = oldQ + ALPHA * (reward + GAMMA * nextMaxQ - oldQ);
    }

    this.eps = Math.max(EPSILON_MIN, this.eps * EPSILON_DECAY);
    this._trajectory = [];
    if (this.persistenceEnabled) this._save();
  }

  reset() { this._trajectory = []; }

  // ─── State Encoding ───────────────────────────────────────────────────────

  _stateKey(trade, snap) {
    const { worst, best, ageMinutes = 0, currentVix = 15, vwapDistPct = 0, smcDistPct = 0 } = snap;
    const entry = trade.entryPrice || 1;
    const hwm   = trade.highWaterMark || entry;

    const pnlPct     = ((worst - entry) / entry) * 100;
    const peakGain   = ((hwm   - entry) / entry) * 100;
    const distToSl   = trade.stopLoss != null ? ((worst - trade.stopLoss) / entry) * 100 : 50;
    const distToTgt  = trade.target   != null ? ((trade.target - worst)   / entry) * 100 : 50;

    return [
      this._bucket(pnlPct,    [-30, -20, -10, 0, 10, 20, 40]),
      this._bucket(ageMinutes / MAX_BARS * 100, [10, 25, 50, 75, 90]),
      worst >= best * 0.99 ? 'up' : 'dn',                     // momentum proxy
      this._bucket(currentVix, [12, 16, 20, 25]),              // volatility
      this._bucket(distToSl,   [-10, 0, 5, 15, 30]),
      this._bucket(distToTgt,  [-10, 0, 5, 15, 30]),
      trade.breakevenShieldActive ? '1' : '0',
      this._bucket(peakGain,  [0, 5, 15, 30, 50]),
      this._bucket(vwapDistPct, [-2, -1, -0.5, 0.5, 1, 2]),
      this._bucket(smcDistPct, [0, 0.5, 1, 2, 5])
    ].join('|');
  }

  _bucket(val, thresholds) {
    for (let i = 0; i < thresholds.length; i++) {
      if (val < thresholds[i]) return String(i);
    }
    return String(thresholds.length);
  }

  // ─── Rewards ─────────────────────────────────────────────────────────────

  _stepReward(snap) {
    // Small negative step: penalise holding (theta decay proxy)
    return -0.01;
  }

  _terminalReward(pnlPct, exitReason) {
    if (pnlPct >= 20)  return  2.0;   // big win
    if (pnlPct >= 5)   return  1.0;   // decent win
    if (pnlPct >= 0)   return  0.2;   // scratch
    if (pnlPct >= -10) return -0.5;   // small loss
    if (pnlPct >= -20) return -1.0;   // hit hard cap
    return -2.0;                       // disaster
  }

  // ─── Q-Table Helpers ─────────────────────────────────────────────────────

  _q(state, action) { return this.q[`${state}:${action}`] ?? 0; }

  _bestAction(state) {
    let best = ACTIONS[0], bestV = -Infinity;
    for (const a of ACTIONS) {
      const v = this._q(state, a);
      if (v > bestV) { bestV = v; best = a; }
    }
    return best;
  }

  _load() {
    try { 
      if (existsSync(Q_TABLE_PATH)) {
        const data = JSON.parse(readFileSync(Q_TABLE_PATH, 'utf8'));
        // Backward compatibility with just the Q-table
        if (data.q && data.eps) {
          this.eps = data.eps;
          return data.q;
        } else {
          return data;
        }
      }
      return {}; 
    }
    catch { return {}; }
  }

  _save() {
    try {
      const dir = path.dirname(Q_TABLE_PATH);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      // Use process-specific file if running in a worker to avoid locks
      const filePath = process.env.WORKER_ID
        ? Q_TABLE_PATH.replace('.json', `_worker_${process.env.WORKER_ID}.json`)
        : Q_TABLE_PATH;
      writeFileSync(filePath, JSON.stringify({ q: this.q, eps: this.eps }));
    } catch { /* non-fatal */ }
  }

  get tableSize() { return Object.keys(this.q).length; }
}

export default QLearningAgent;
