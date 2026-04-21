/**
 * Hyper-Optimizer — Grid search across parameter space to find the "Winning DNA".
 */

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger } from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('HyperOptimizer');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    log.info('Authenticating for optimization sweep...');
    const token = await authenticator.generateSession();
    kite.setAccessToken(token);

    const engine = new BacktestEngine(kite);

    const today = new Date().toISOString().split('T')[0];
    const range = 60; // 60 days for a robust sample
    const fromDateObj = new Date();
    fromDateObj.setDate(fromDateObj.getDate() - range);
    const fromDate = fromDateObj.toISOString().split('T')[0];

    // --- Search Space ---
    const thresholds = [4, 5, 6];
    const confirmations = [1, 2, 3];
    const adxThresholds = [18, 20];
    const vwapDists = [0.6, 0.8, 1.0];

    const results = [];
    const total = thresholds.length * confirmations.length * adxThresholds.length * vwapDists.length;
    let count = 0;

    log.info(`\n🚀 STARTING OPTIMIZATION SWEEP (${total} combinations)`);
    log.info(`Data Range: ${fromDate} to ${today} | Capital: ₹40,000`);

    for (const thr of thresholds) {
      for (const conf of confirmations) {
        for (const adx of adxThresholds) {
          for (const vwap of vwapDists) {
            count++;
            const params = {
              fromDate,
              toDate: today,
              interval: '5minute', 
              signalThreshold: thr,
              requiredConfirmations: conf,
              adxThreshold: adx,
              maxVwapDist: vwap,
              avoidFirstHour: false,
              strikeMode: 'ATM',
              capital: 40000,
              positionPct: 20, // 20% per trade (standard 1-lot approach)
              maxLots: 3 // up to 3 lots on 40k
            };

            const r = await engine.run(params);
            if (r.metrics.totalTrades > 0) {
              results.push({
                thr, conf, adx, vwap,
                trades: r.metrics.totalTrades,
                winRate: r.metrics.winRate,
                pnl: r.metrics.totalPnl,
                return: r.metrics.returnPct,
                drawdown: r.metrics.maxDrawdownPct,
                profitFactor: r.metrics.profitFactor
              });
            }
            if (count % 10 === 0) log.info(`Progress: ${count}/${total}...`);
          }
        }
      }
    }

    // --- Sort by Profit Factor & Return ---
    results.sort((a, b) => (b.profitFactor + b.return / 10) - (a.profitFactor + a.return / 10));

    console.log('\n🏆 TOP 3 CONFIGURATIONS FOUND 🏆');
    results.slice(0, 3).forEach((r, i) => {
      console.log(`\n--- RANK #${i + 1} ---`);
      console.log(`Settings: Thr=${r.thr}, Conf=${r.conf}, ADX=${r.adx}, VWAP=${r.vwap}%`);
      console.log(`Performance: Trades=${r.trades}, WinRate=${r.winRate}%, Return=${r.return}%, P.Factor=${r.profitFactor}`);
      console.log(`Drawdown: ${r.drawdown}%`);
    });

  } catch (err) {
    log.error('Optimization sweep failed', { error: err.message });
  }
}

run();
