import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import { BacktestEngine } from '../src/analytics/backtest.js';

(async () => {
  const k = new KiteClient();
  const a = new KiteAuthenticator();
  const t = await a.generateSession();
  k.setAccessToken(t);

  const engine = new BacktestEngine(k);
  const origFetch = engine._fetchCandles.bind(engine);
  engine._fetchCandles = async function(i, f, t) {
    const candles = await origFetch(i, f, t);
    global.candles = candles;
    return candles;
  };
  const origClose = engine._closeTrade.bind(engine);
  engine._closeTrade = function(open, exitPrice, exitDate, exitReason, durationBars) {
    const entryCandle = global.candles[open._entryIdx];
    const exitCandle = global.candles[open._entryIdx + durationBars] || entryCandle;
    console.log(`ENTRY: ${entryCandle.date} at ${open.entryPrice} | EXIT: ${exitCandle.date} at ${exitPrice.toFixed(2)} | Reason: ${exitReason}`);
    return origClose(open, exitPrice, exitDate, exitReason, durationBars);
  };

  await engine.run({
    fromDate: '2026-04-21', toDate: '2026-04-21',
    interval: 'minute', signalThreshold: 6, requiredConfirmations: 2,
    stopLossPct: 10, targetProfitPct: 30, otmOffset: 1, strikeMode: 'OTM',
    capital: 40000, positionPct: 90, maxLots: 1,
    avoidFirstHour: false, avoidLastHour: false, weeklyExpiry: 'Tuesday',
  });
})();
