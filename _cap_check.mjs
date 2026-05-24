import { BacktestEngine } from './src/analytics/backtest.js';
import { DirectionalStrategy } from './src/strategies/directional.js';
import strategyConfig from './config/strategies.json' with { type:'json' };
const dirCfg = JSON.parse(JSON.stringify(strategyConfig.directional));
const eng = new BacktestEngine(null, DirectionalStrategy);
for (const cap of [1,3]) {
  const r = await eng.run({fromDate:'2026-05-22',toDate:'2026-05-22',interval:'5minute',capital:12000,weeklyExpiry:'Tuesday',customConfig:dirCfg,maxTradesPerDay:cap});
  console.log(`maxTradesPerDay=${cap} -> totalTrades=${r?.metrics?.totalTrades} pnl=${r?.metrics?.totalPnl}`);
}
