/**
 * Re-Backtest Today — runs today's 1m data through the new v2.3 logic
 * (Macro Veto + Rangebound Guard) to see if we would have avoided the traps
 * and caught the PE breakdown.
 */

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger } from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('ReBacktestToday');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    log.info('Authenticating...');
    const token = await authenticator.generateSession();
    kite.setAccessToken(token);

    const engine = new BacktestEngine(kite);

    const fromDate = process.argv[2] || new Date().toISOString().split('T')[0];
    const toDate = process.argv[3] || fromDate;
    const threshold = parseInt(process.argv[4] || '6');
    
    const params = {
      fromDate,
      toDate,
      interval: 'minute',   // 1m scalping
      signalThreshold: threshold, 
      requiredConfirmations: 2,  // v2.4: Lowered from 3 (fewer indicators now)
      stopLossPct: 10,
      targetProfitPct: 30,
      otmOffset: 1,
      strikeMode: 'OTM',
      capital: 40000,
      positionPct: 90,
      maxLots: 1,           // Enforce 1-lot cap for testing
      avoidFirstHour: false,
      avoidLastHour: false,
      weeklyExpiry: 'Tuesday',
      // fiiBias: null — let the system trade on pure price action
    };

    log.info(`\n🚀 RE-BACKTESTING (v2.4 Surgical Scalper)`);
    log.info(`Settings: Threshold=${threshold}, MaxTrades=2/day, KillSwitch=2 losses`);
    
    // We need to modify BacktestEngine.run slightly to accept fiiBias injection
    // but for now let's just run it and see the base technical performance.
    const results = await engine.run(params);
    
    console.log('\n--- PERFORMANCE SUMMARY (TODAY) ---');
    console.log(`Total Trades:   ${results.metrics.totalTrades}`);
    if (results.metrics.totalTrades > 0) {
      console.log(`Win Rate:       ${results.metrics.winRate}%`);
      console.log(`Total P&L:      ₹${results.metrics.totalPnl}`);
      console.log(`Return:         ${results.metrics.returnPct}%`);
      console.log(`By Reason:      ${JSON.stringify(results.metrics.byReason)}`);
      
      console.log('\n--- TRADE LOG ---');
      results.trades.forEach(t => {
        console.log(`${t.entryDate} | ${t.signal} | ${t.symbol} | Entry: ₹${t.entryPrice} | Exit: ₹${t.exitPrice} | PnL: ₹${t.pnl} (${t.exitReason})`);
        console.log(`   └─ Reason: ${t.signalReason}`);
      });
    } else {
      console.log(`Message:        ${results.metrics.message}`);
    }
    console.log('---------------------------\n');

  } catch (err) {
    log.error('Backtest failed', { error: err.message });
  }
}

run();
