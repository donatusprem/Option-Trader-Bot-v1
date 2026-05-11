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

// Phase 4.5 — Stale-key guard. _stateKey() returns 13 `|`-separated fields:
//   pnlPct, ageBucket, momentum, vix, distToSl, distToTgt,
//   breakevenShield, peakGain, vwapDist, smcDist,
//   peakRetention, barsSincePeak, profitAcceleration
// If the saved Q-table has keys with a different field count, it was trained
// on an older _stateKey shape — looking up current keys against it will MISS
// 100%, and the agent silently runs untrained while looking trained. Discard.
export const STATE_KEY_FIELDS = 13;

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

  /**
   * Enhanced state with "early exit" features:
   * - peakRetention: % of peak profit still held (0-100%)
   * - barsSincePeak: how long since we had max profit
   * - profitAcceleration: making new highs or giving back?
   */
  _stateKey(trade, snap) {
    const { worst, best, ageMinutes = 0, currentVix = 15, vwapDistPct = 0, smcDistPct = 0, barsSincePeak = 0 } = snap;
    const entry = trade.entryPrice || 1;
    const hwm   = trade.highWaterMark || entry;

    const pnlPct     = ((worst - entry) / entry) * 100;
    const peakGain   = ((hwm   - entry) / entry) * 100;
    const distToSl   = trade.stopLoss != null ? ((worst - trade.stopLoss) / entry) * 100 : 50;
    const distToTgt  = trade.target   != null ? ((trade.target - worst)   / entry) * 100 : 50;
    
    // Peak retention: how much of the peak profit is still in the trade
    // 100% = still at peak, 0% = given back all profit
    const peakRetention = peakGain > 0 ? Math.max(0, Math.min(100, (pnlPct / peakGain) * 100)) : 0;
    
    // Profit acceleration: is price making new highs or consolidating/giving back?
    // Compare current worst to best (if worst ≈ best, we're making new highs)
    const profitAcceleration = worst >= best * 0.98 ? 'accel' : (worst <= best * 0.9 ? 'revers' : 'flat');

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
      this._bucket(smcDistPct, [0, 0.5, 1, 2, 5]),
      this._bucket(peakRetention, [0, 25, 50, 75, 95]),         // NEW: peak retention
      this._bucket(barsSincePeak, [0, 5, 15, 30, 60]),           // NEW: bars since peak
      profitAcceleration                                 // NEW: profit acceleration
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
    // Enhanced step reward to encourage early exit when giving back profits
    // Key: If we're in profit but starting to give it back, small negative 
    // becomes larger negative to encourage EXIT action
    
    const { worst, best, barsSincePeak = 0 } = snap;
    const entry = snap.entryPrice || 1;
    const hwm = snap.highWaterMark || entry;
    
    const currentPnl = ((worst - entry) / entry) * 100;
    const peakPnl = ((hwm - entry) / entry) * 100;
    
    let reward = -0.01; // base holding penalty (theta decay proxy)
    
    // If we had significant profit (>10%) and gave back >50% of it, increase penalty
    // This trains the agent to exit early when profit is evaporating
    if (peakPnl > 10 && currentPnl < peakPnl * 0.5) {
      reward = -0.05; // stronger penalty to encourage exit
    }
    
    // If we've been at peak for a long time (barsSincePeak high) but no exit, 
    // slightly increase penalty (time decay)
    if (barsSincePeak > 30 && peakPnl > 5) {
      reward = -0.02;
    }
    
    return reward;
  }

  /**
   * Enhanced terminal reward with "regret" learning.
   * Penalize exits that left money on table, reward exits that preserved gains.
   * 
   * @param {number} finalPnlPct — realised P&L % 
   * @param {string} exitReason — 'TARGET'|'SL'|'MANUAL'|'TIME'|'TRAILING'
   */
  _terminalReward(finalPnlPct, exitReason, snap = {}) {
    const { highWaterMark = 0, entryPrice = 1 } = snap;
    
    const peakPct = highWaterMark > 0 ? ((highWaterMark - entryPrice) / entryPrice) * 100 : finalPnlPct;
    
    // Base reward from PnL
    let reward = 0;
    if (finalPnlPct >= 20)  reward =  2.0;   // big win
    else if (finalPnlPct >= 5)   reward =  1.0;   // decent win
    else if (finalPnlPct >= 0)   reward =  0.2;   // scratch
    else if (finalPnlPct >= -10) reward = -0.5;   // small loss
    else if (finalPnlPct >= -20) reward = -1.0;   // hit hard cap
    else reward = -2.0;                       // disaster
    
    // REGRET ADJUSTMENT: Did we leave money on the table?
    // If we hit target but could have gotten more (peak > target), that's regret
    if (exitReason === 'TARGET' && peakPct > finalPnlPct + 5) {
      // Minor regret - left some profit on table
      reward *= 0.8;
    }
    
    // If we exited manually/trailing but there was more to get (peak >> final)
    // This is "regret" - we exited too early
    if ((exitReason === 'MANUAL' || exitReason === 'TRAILING') && peakPct > finalPnlPct + 10) {
      reward -= 0.3; // penalize for leaving money on table
    }
    
    // WISDOM ADJUSTMENT: Did we time it well?
    // If we hit SL but had been in profit (should have exited earlier) - that's bad wisdom
    if (exitReason === 'SL' && peakPct > 5) {
      reward -= 0.2; // penalty for not exiting when we had profit
    }
    
    // If we exited at target and captured most of the move (good wisdom)
    if (exitReason === 'TARGET' && peakPct - finalPnlPct < 5) {
      reward += 0.1; // bonus for good timing
    }
    
    return reward;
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
      // Try worker-specific file first, then fall back to main file
      const workerPath = process.env.WORKER_ID
        ? Q_TABLE_PATH.replace('.json', `_worker_${process.env.WORKER_ID}.json`)
        : null;

      let data = null;

      // Try worker file if exists
      if (workerPath && existsSync(workerPath)) {
        data = JSON.parse(readFileSync(workerPath, 'utf8'));
      }
      // Fall back to main file if no worker file or main file has newer data
      else if (existsSync(Q_TABLE_PATH)) {
        const mainData = JSON.parse(readFileSync(Q_TABLE_PATH, 'utf8'));
        // Use main file if worker file doesn't exist
        if (!data) {
          data = mainData;
        } else {
          // Use whichever has more states (more training)
          const workerStates = Object.keys(data.q || {}).length;
          const mainStates = Object.keys(mainData.q || {}).length;
          data = mainStates > workerStates ? mainData : data;
        }
      }

      if (!data) return {};

      const tableObj = data.q ?? data;
      // Stale-key guard: sample first key, count `|`-separated fields. If the
      // saved table was trained on an older _stateKey shape, current lookups
      // will MISS 100% — discarding is safer than silently running untrained.
      const sampleKey = Object.keys(tableObj)[0];
      if (sampleKey) {
        const stateOnly = sampleKey.split(':')[0];
        const fieldCount = stateOnly.split('|').length;
        if (fieldCount !== STATE_KEY_FIELDS) {
          // eslint-disable-next-line no-console
          console.warn(
            `[QLearningAgent] Discarding stale Q-table: keys have ${fieldCount} fields, ` +
            `current _stateKey produces ${STATE_KEY_FIELDS}. Table was trained on an ` +
            `older state shape and would 100%-miss against the current one.`
          );
          return {};
        }
      }

      if (data.q && typeof data.eps === 'number') {
        this.eps = data.eps;
        return data.q;
      } else if (data.q) {
        return data.q;
      }
      return data;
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
      writeFileSync(filePath, JSON.stringify({ q: this.q, eps: this.eps }, null, 2) + '\n');
    } catch { /* non-fatal */ }
  }

  get tableSize() { return Object.keys(this.q).length; }
}

export default QLearningAgent;
