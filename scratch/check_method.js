import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
const engine = new BacktestEngineV5();
console.log('Instance precomputeState:', engine.precomputeState);
console.log('Static precomputeState:', BacktestEngineV5.precomputeState);
