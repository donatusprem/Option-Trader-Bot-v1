import fs from 'fs';
import path from 'path';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { QLearningAgent } from '../src/analytics/q-learning-agent.js';
import { createLogger, setLogSilent } from '../src/utils/logger.js';
import { bsmPrice } from '../src/utils/math.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

const log = createLogger('Q-Pretrainer');
const RISK_FREE = 0.065;

async function pretrainQ() {
  const optParamsPath = path.resolve('data/optimized-params.json');
  if (!fs.existsSync(optParamsPath)) {
    log.error('Missing data/optimized-params.json. Run WFA first.');
    process.exit(1);
  }

  const optParams = JSON.parse(fs.readFileSync(optParamsPath, 'utf8'));
  if (!optParams.performance || optParams.performance.wfoe < 0.6) {
    log.error(`WFOE is ${optParams.performance?.wfoe} < 0.6. Not pre-training Q-agent on subpar params.`);
    process.exit(1);
  }

  log.info('Loaded validated WFA params. Running full 4.3yr backtest to harvest trades...');

  const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
  customConfig.indicators = { ...customConfig.indicators, ...optParams.params };

  const engine = new BacktestEngine({}, DirectionalStrategy);
  // To avoid log spam
  setLogSilent(true);

  // We run from Jan 2022 to Apr 2026
  const result = await engine.run({
    fromDate: '2022-01-01',
    toDate: '2026-04-01',
    interval: 'minute',
    capital: 100000,
    customConfig
  });

  setLogSilent(false);

  const trades = result.trades;
  log.info(`Harvested ${trades.length} trades. Commencing Q-table pre-training...`);

  if (trades.length === 0) {
    log.error('No trades harvested. Aborting.');
    process.exit(1);
  }

  // Load 1m candles for replay
  const minuteBankPath = path.resolve('data_bank/historical/nifty_minute.json');
  if (!fs.existsSync(minuteBankPath)) {
    log.error('nifty_minute.json not found');
    process.exit(1);
  }
  const allCandles = JSON.parse(fs.readFileSync(minuteBankPath, 'utf8')).candles;

  const qAgent = new QLearningAgent();
  qAgent.eps = 0.3; // Start with high exploration

  let replayedCount = 0;

  for (const trade of trades) {
    if (!trade.timestamp || !trade.exitDate) continue;

    const entryTime = new Date(trade.timestamp).getTime();
    // find index in allCandles
    const startIdx = allCandles.findIndex(c => new Date(c.date).getTime() >= entryTime);
    if (startIdx === -1) continue;

    // Fast-forward simulation of this trade
    let t = JSON.parse(JSON.stringify(trade)); // Clone to mutate safely
    qAgent.reset();

    for (let i = startIdx; i < allCandles.length; i++) {
      const bar = allCandles[i];
      const barDt = new Date(bar.date);
      const ageMinutes = i - startIdx;

      // Price mapping (rough BSM approx or intrinsic)
      const dteNow = Math.max(0, (new Date(t.expiry) - barDt) / 864e5);
      const liveIv = (t.vixAtEntry || 15) / 100;
      
      const safePrice = (s) => {
        const p = bsmPrice(t.optionType, s, t.strike, dteNow / 365, RISK_FREE, liveIv);
        const intr = t.optionType === 'CE' ? Math.max(s - t.strike, 0) : Math.max(t.strike - s, 0);
        return Number.isFinite(p) ? Math.max(p, 0.05) : Math.max(intr, 0.05);
      };

      const pLow = safePrice(bar.low);
      const pHigh = safePrice(bar.high);
      
      const worst = t.optionType === 'CE' ? pLow : pHigh;
      const best = t.optionType === 'CE' ? pHigh : pLow;

      if (!t.highWaterMark || best > t.highWaterMark) {
        t.highWaterMark = best;
      }

      // vwap distance approx
      const vwapDistPct = t.vwap?.vwap ? ((bar.close - t.vwap.vwap) / bar.close) * 100 : 0;
      // smc dist approx
      const smcDistPct = 0; // Simplification for pre-training unless full SMC is cached

      const snap = { worst, best, ageMinutes, currentVix: t.vixAtEntry, vwapDistPct, smcDistPct };

      // Act
      const action = qAgent.act(t, snap);

      // Apply action
      let exitNow = false;
      let exitReason = '';

      if (action === 'EXIT') {
        exitNow = true;
        exitReason = 'q-agent-exit';
      } else if (action === 'TIGHTEN') {
        t.trailingActivationPct = Math.max(5, (t.trailingActivationPct || 20) / 2);
        t.trailingStop = Math.max(5, (t.trailingStop || 10) / 2);
      }

      // Check traditional structural SL/Target
      const structuralSlHit = t.optionType === 'CE' ? bar.low <= t.stopLossIndex : bar.high >= t.stopLossIndex;
      if (structuralSlHit && !exitNow) {
        exitNow = true;
        exitReason = 'structural-stop-loss';
      }

      if (best >= t.target && !exitNow) {
        exitNow = true;
        exitReason = 'target-hit';
      }

      if (exitNow || i - startIdx >= 390 || barDt.toISOString().startsWith(t.exitDate)) {
        // Close trade
        const exitPrice = exitReason === 'structural-stop-loss' ? safePrice(t.stopLossIndex) : worst;
        const slippage = 0.995;
        const effectiveExit = exitPrice * slippage;
        const finalPnlPct = ((effectiveExit - t.entryPrice) / t.entryPrice) * 100;
        
        qAgent.learn(finalPnlPct, exitReason || 'time-exit');
        replayedCount++;
        break;
      }
    }
  }

  log.info(`Pre-training complete: ${replayedCount} trades replayed | Q-table: ${qAgent.tableSize} entries | Final ε: ${qAgent.eps.toFixed(2)}`);

  if (replayedCount >= 50) {
    qAgent._save();
    log.info('Q-table successfully saved to data_bank/q_table.json');
  } else {
    log.warn('Fewer than 50 trades replayed. Q-table not saved (insufficient sample size).');
  }
}

pretrainQ().catch(err => {
  log.error('Pre-training failed', { error: err.message, stack: err.stack });
});
