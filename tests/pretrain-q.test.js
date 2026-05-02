import test from 'node:test';
import assert from 'node:assert';
import { QLearningAgent } from '../src/analytics/q-learning-agent.js';

test('QLearningAgent - Pre-train Behavior', async (t) => {
  await t.test('Initial Q-table is loadable', () => {
    const qAgent = new QLearningAgent();
    assert.ok(qAgent.q, 'Q-table should be initialized');
    assert.strictEqual(typeof qAgent.eps, 'number', 'Epsilon should be a number');
  });

  await t.test('act() adds to trajectory', () => {
    const qAgent = new QLearningAgent();
    qAgent.reset();
    
    const trade = { entryPrice: 100 };
    const snap = { worst: 100, best: 101, ageMinutes: 5, currentVix: 15, vwapDistPct: 0, smcDistPct: 0 };
    
    const action = qAgent.act(trade, snap);
    assert.ok(['HOLD', 'EXIT', 'TIGHTEN'].includes(action), 'Valid action returned');
    assert.strictEqual(qAgent._trajectory.length, 1, 'Trajectory length should be 1');
  });

  await t.test('learn() updates Q-table and clears trajectory', () => {
    const qAgent = new QLearningAgent();
    qAgent.reset();
    
    const trade = { entryPrice: 100 };
    const snap = { worst: 100, best: 101, ageMinutes: 5, currentVix: 15, vwapDistPct: 0, smcDistPct: 0 };
    
    qAgent.act(trade, snap);
    assert.strictEqual(qAgent._trajectory.length, 1);
    
    qAgent.learn(10, 'target-hit');
    assert.strictEqual(qAgent._trajectory.length, 0, 'Trajectory should be cleared after learn()');
    
    // Q table might have items if it was loaded from disk, but it shouldn't be empty
    assert.ok(Object.keys(qAgent.q).length > 0, 'Q-table should have entries');
  });
});
