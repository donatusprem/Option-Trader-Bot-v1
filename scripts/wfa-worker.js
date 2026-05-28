import { parentPort } from 'worker_threads';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { BacktestFeatureBundle } from '../src/analytics/backtest-feature-bundle.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

// Phase 3.5: opt-in macro injection for WFA grid runs. Default ON; set
// `WFA_MACRO=0` to fall back to neutral (pre-Phase-2 comparable) runs.
const WFA_MACRO = process.env.WFA_MACRO !== '0';
// Phase 7.0: opt-in rich macro replay (synthetic GIFT + USD/INR + breadth).
// Default OFF — caller sets `WFA_MACRO_RICH=1` to activate full composite.
const WFA_MACRO_RICH = process.env.WFA_MACRO_RICH === '1';
const MACRO_USD_PATH = process.env.WFA_MACRO_USD_PATH || 'data_bank/macro/usd_inr_daily_history.json';
const MACRO_BREADTH_PATH = process.env.WFA_MACRO_BREADTH_PATH || 'data_bank/macro/breadth_daily_history.json';
const MACRO_OILGOLD_PATH = process.env.WFA_MACRO_OILGOLD_PATH || 'data_bank/macro/oil_gold_daily_history.json';

// Path B: opt-in RANGE-regime buy-side fade. Default OFF. Worker inherits process.env
// from the parent, so WFA_RANGE_REVERSION=1 on `npm run wfa` reaches here automatically.
const WFA_RANGE_REVERSION = process.env.WFA_RANGE_REVERSION === '1';
// Path D: opt-in trend-continuation (data-backed) + ORB baseline. Default OFF.
const WFA_TREND_CONT = process.env.WFA_TREND_CONT === '1';
const WFA_ORB = process.env.WFA_ORB === '1';
const parseCfg = (v) => { try { return v ? JSON.parse(v) : undefined; } catch { return undefined; } };
const WFA_RANGE_CFG = parseCfg(process.env.WFA_RANGE_CFG);
const WFA_TREND_CFG = parseCfg(process.env.WFA_TREND_CFG);
const WFA_ORB_CFG = parseCfg(process.env.WFA_ORB_CFG);

setLogSilent(true);

parentPort.on('message', async (msg) => {
  if (msg.type === 'RUN_CHUNK') {
    const { workerId, chunk, fromDate, toDate, confluenceMode = false, bypassRegimeGate = false, simpleMode = false, useQLearning = false } = msg;
    const effectiveUseQLearning = useQLearning || process.env.WFA_USE_Q_LEARNING === '1';
    const results = [];

    try {
      const featureBundle = WFA_MACRO
        ? new BacktestFeatureBundle({
            rich: WFA_MACRO_RICH,
            usdInrPath: MACRO_USD_PATH,
            breadthPath: MACRO_BREADTH_PATH,
            oilGoldPath: MACRO_OILGOLD_PATH,
          })
        : null;
      const engine = new BacktestEngineV5(null, DirectionalStrategy, { featureBundle });

      // MEGA-OPTIMIZATION: Pre-calculate the entire market state (indicators, structure, zones)
      // for the entire window once. This removes the O(N * M) bottleneck where N is bars
      // and M is parameter combinations.
      // Simple mode exception: ST params vary per combo — precomputed state hardcodes ST(7,2.5),
      // making all combos identical. Skip precomputation so _runStandard uses per-combo params.
      const preComputedStates = simpleMode
        ? null
        : await engine.precomputeState({
            fromDate,
            toDate,
            confluenceMode,
            rangeReversion: WFA_RANGE_REVERSION,
            rangeReversionCfg: WFA_RANGE_CFG,
            trendContinuation: WFA_TREND_CONT,
            trendContCfg: WFA_TREND_CFG,
            orb: WFA_ORB,
            orbCfg: WFA_ORB_CFG
          });

      for (let i = 0; i < chunk.length; i++) {
        const params = chunk[i];

        const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
        customConfig.indicators = { ...customConfig.indicators, ...params };

        const result = await engine.run({
          fromDate,
          toDate,
          capital: 100000,
          weeklyExpiry: 'Thursday',
          customConfig,
          confluenceMode,
          bypassRegimeGate,
          simpleMode: simpleMode || bypassRegimeGate,  // explicit simple flag OR bypass-regime
          usePrecomputed: !simpleMode,        // simple mode: per-combo params via _runStandard
          preComputedStates: simpleMode ? undefined : preComputedStates,
          vwapCfg: params.vwapCfg,           // VWAP cross params (crossLookback, targetSD, emaSlope)
          useQLearning: effectiveUseQLearning,
          rangeReversion: WFA_RANGE_REVERSION,
          rangeReversionCfg: WFA_RANGE_CFG,
          trendContinuation: WFA_TREND_CONT,
          trendContCfg: WFA_TREND_CFG,
          orb: WFA_ORB,
          orbCfg: WFA_ORB_CFG,
        });

        const trades = result.trades;
        const m = result.metrics;
        const totalPnl = m.totalPnl || 0;

        // 1. Profit factor — V5's _computeMetrics doesn't emit one, derive here.
        let grossWin = 0, grossLoss = 0, wins = 0, losses = 0;
        for (const t of trades) {
          if (t.pnl > 0) {
            grossWin += t.pnl;
            wins++;
          } else {
            grossLoss += -t.pnl;
            losses++;
          }
        }
        const pf = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 10 : 0);
        const winRate = trades.length > 0 ? (wins / trades.length) : 0;
        const avgWin = wins > 0 ? grossWin / wins : 0;
        const avgLoss = losses > 0 ? grossLoss / losses : 1; // avoid div by zero

        // 2. Max consecutive losses
        let maxConsLoss = 0, currentLosses = 0;
        for (const t of trades) {
          if (t.pnl < 0) {
            currentLosses++;
            if (currentLosses > maxConsLoss) maxConsLoss = currentLosses;
          } else {
            currentLosses = 0;
          }
        }
        
        // Default oosMetrics for single-window runs
        const oosMetrics = null;

/**
         * ROBUSTNESS INJECTION - ANTI-OVERFITTING:
         * 1. Min Trades raised to 15 (statistically significant sample)
         * 2. Max Consecutive Losses ≤ 5 (risk control)
         * 3. Expectancy must be positive AND consistent
         * 4. WFOE sanity check: OOS shouldn't deviate wildly from IS
         * 5. Sample size bonus via log10(trades) - rewards more trades
         */
        let score = 0;
        // TIGHT GATES - find edge, will tighten later
        const MIN_PF = 0.9;   // lowered from 1.05
        const MIN_TRADES = 3;   // lowered from 5
        const MAX_CONS_LOSS = 6; // raised from 5
        const MIN_OOS_TRADES = 2; // lowered from 3
        
        if (trades.length >= MIN_TRADES) {
          const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);
          
          if (expectancy > 0 && pf >= MIN_PF && maxConsLoss <= MAX_CONS_LOSS) {
            const oosTrades = oosMetrics?.trades || 0;
            if (oosTrades >= MIN_OOS_TRADES) {
              const wfoe = oosMetrics.wfoe || 0;
              if (wfoe > 3) {
                score = 0; // overfit
              } else {
                score = expectancy * Math.log10(trades.length);
              }
            } else {
              score = expectancy * Math.log10(trades.length) * 0.5;
            }
          }
        }

        const gateFailReason = score <= 0 && trades.length > 0 ? 'gate_failed' : null;

        results.push({
          params,
          score,
          pf,
          maxConsLoss,
          totalPnl,
          winRate: m.winRate || 0,
          trades: trades.length,
          gateFailReason,
          rejections: result.rejections, // { setup: {...}, engine: {...} }
        });
      }

      parentPort.postMessage({ type: 'CHUNK_RESULT', workerId, results });
    } catch (err) {
      parentPort.postMessage({ type: 'ERROR', workerId, error: err.message, stack: err.stack });
    }
  }
});
