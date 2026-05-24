import path from 'path';
import { fileURLToPath } from 'url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;

const { BacktestEngineV5 } = await import(ROOT + '/src/analytics/backtest-v5.js');
const { DirectionalStrategy } = await import(ROOT + '/src/strategies/directional.js');
const strategyConfig = await import(ROOT + '/config/strategies.json', { assert: { type: 'json' } });

const engine = new BacktestEngineV5(null, DirectionalStrategy, { featureBundle: null });
const customConfig = JSON.parse(JSON.stringify(strategyConfig.default.directional));
customConfig.indicators = {
  smc: { fvgMinSize: 3, swingLength: 1 },
  vwap: { sdMultipliers: [0.5, 1.5, 2.5] },
  supertrend: { multiplier: 2.5 },
  ema: { fast: 9, medium: 21 }
};

const t0 = Date.now();
const result = await engine.run({
  fromDate: '2022-01-01',
  toDate: '2022-07-01',
  capital: 100000,
  weeklyExpiry: 'Thursday',
  customConfig,
  confluenceMode: false,
  bypassRegimeGate: false,
  simpleMode: false,
  useQLearning: false,
});

console.log('Duration:', (Date.now()-t0)/1000, 's');
console.log('Trades:', result.trades.length);
console.log('PnL:', result.metrics.totalPnl?.toFixed(0));
console.log('Engine rejections:', JSON.stringify(result.rejections?.engine));
console.log('Setup rejections:', JSON.stringify(result.rejections?.setup));
process.exit(0);