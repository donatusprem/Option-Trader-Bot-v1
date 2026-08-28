/**
 * Dashboard demo / offline runner.
 *
 * Boots dashboard-server.js with a fake "system" and pumps synthetic WS events
 * so the UI can be exercised without Kite credentials or live market data.
 *
 * Usage: node scripts/dashboard-demo.js
 *        open http://localhost:3000
 */

import { startDashboard } from '../src/dashboard-server.js';

const STRIKES = Array.from({ length: 15 }, (_, i) => 24000 + i * 50);
let spot = 24268.45;
let vix = 13.42;
let tick = 0;
let openTrade = null;
const todayTrades = [];

// Synthetic VWAP state — updated each tick
const VWAP_BASE = 24220;
let vwapVal = VWAP_BASE;
let vwapSd = 45;  // 1σ ≈ 45 pts on a quiet Nifty day

function buildChain() {
  return STRIKES.map(strike => {
    const dist = strike - spot;
    const intrinCE = Math.max(0, spot - strike);
    const intrinPE = Math.max(0, strike - spot);
    const tv = Math.max(2, 60 - Math.abs(dist) * 0.4);
    return {
      strike, distance: dist, distancePct: (dist / spot * 100),
      CE: { symbol: `NFO:NIFTY24APR${strike}CE`, price: +(intrinCE + tv).toFixed(2),
            oi: Math.floor(50000 + Math.random() * 200000 * Math.exp(-Math.abs(dist)/120)),
            volume: Math.floor(Math.random() * 50000), iv: (12 + Math.abs(dist)/40 + Math.random()*2).toFixed(1),
            delta: +(0.5 + dist/-200).toFixed(3), gamma: 0.0042, theta: -28.4, vega: 8.2 },
      PE: { symbol: `NFO:NIFTY24APR${strike}PE`, price: +(intrinPE + tv).toFixed(2),
            oi: Math.floor(50000 + Math.random() * 200000 * Math.exp(-Math.abs(dist)/120)),
            volume: Math.floor(Math.random() * 50000), iv: (12 + Math.abs(dist)/40 + Math.random()*2).toFixed(1),
            delta: +(-0.5 + dist/200).toFixed(3), gamma: 0.0042, theta: -26.1, vega: 7.9 },
    };
  });
}

const fakeSystem = {
  mode: 'paper',
  running: true,
  marketData: { data: { niftySpot: spot, indiaVIX: vix, niftyToken: 256265 } },
  strategy: { getLastSignal: () => ({ direction: 'CALL', score: 3, reason: 'demo', setupType: 'VWAP_BOUNCE_BULL', setup: { setup: 'VWAP_BOUNCE_BULL', direction: 'CALL', ltf: { trigger: { type: 'BULL_ENGULF', bodyAtr: 1.35, volumeRatio: 2.1, wickPct: 0.38 } } } }) },
  riskManager: {
    getStatus: () => ({
      halted: false, haltReason: null, dailyPnL: openTrade ? 1647 : 0, weeklyPnL: 4280, monthlyPnL: 12410,
      consecutiveLosses: 1, openPositions: openTrade ? 1 : 0, maxPositions: 1,
      cooldownActive: false, capitalUtilization: openTrade ? 7.4 : 0, totalTrades: todayTrades.length
    }),
    addPosition() {}, closePosition() {}
  },
  tradeLogger: {
    getSummary: () => ({ totalTrades: 12, wins: 9, losses: 3, totalPnL: 14820 }),
    getTodayTrades: () => todayTrades,
    getOpenTrades: () => openTrade ? [openTrade] : [],
  },
  optionsChain: { getChainArray: buildChain, currentLotSize: 65 },
  regimeDetector: {
    getSummary: () => ({ current: 'TRENDING', adaptations: {}, changes: 3, history: [] })
  },
  tradeAnalyzer: { getAnalysis: () => ({}), getIndicatorWeights: () => ({}), getTradeCount: () => 12 },
  getSystemState() {
    return {
      mode: this.mode, running: this.running,
      market: { niftySpot: spot, indiaVIX: vix, niftyChange: 118.45, niftyChangePct: 0.49 },
      signal: this.strategy.getLastSignal(),
      risk: this.riskManager.getStatus(),
      trades: this.tradeLogger.getSummary(),
      openTrades: this.tradeLogger.getOpenTrades(),
      todayTrades: this.tradeLogger.getTodayTrades(),
      chain: buildChain(),
      regime: { regime: 'TRENDING', confidence: 0.74, adaptations: {}, fiiBias: 'BULL', pcr: 1.18 },
      strategyName: 'PA+VWAP Confirm v1 · DEMO',
      systemHealth: { kiteConnected: true, evalIntervalMs: 5000, engineRunning: true, uptime: process.uptime() },
      strategyConfig: { strikeMode: 'ITM1 · Δ ~0.65', slMode: 'Structural + ATR', trailActivate: '+25% · trail 8%', breakeven: '+5%' },
    };
  },
  setMode(m) { this.mode = m; this._broadcastDashboard('mode-change', { mode: m, prev: this.mode === m ? null : (m==='paper'?'live':'paper') }); return true; },
  liquidateTrade: async () => ({ success: false }),
  _broadcastDashboard(event, data) { this.dashboardServer?.broadcast(JSON.stringify({ event, data, time: Date.now() })); },
  _notifyWebhook: async () => {},
};

const server = startDashboard(fakeSystem);
fakeSystem.dashboardServer = server;

console.log('▶ Demo dashboard booted on http://localhost:3000 (WS :3001)');
console.log('▶ Synthetic events streaming every 1.2s\n');

setInterval(() => {
  tick++;
  spot = +(spot + (Math.random() - 0.48) * 1.2).toFixed(2);
  vix = +(vix + (Math.random() - 0.5) * 0.05).toFixed(2);
  // Slowly drift VWAP toward spot, with a tiny random walk of its own
  vwapVal = +(vwapVal + (spot - vwapVal) * 0.01 + (Math.random() - 0.5) * 0.3).toFixed(2);
  vwapSd  = +(vwapSd + (Math.random() - 0.5) * 0.2).toFixed(2);
  fakeSystem.marketData.data.niftySpot = spot;
  fakeSystem.marketData.data.indiaVIX = vix;

  fakeSystem._broadcastDashboard('price', { spot });
  if (tick % 4 === 0) fakeSystem._broadcastDashboard('vix', { vix });
  if (tick % 5 === 0) fakeSystem._broadcastDashboard('candle-update', { o: spot-0.5, h: spot+1.2, l: spot-1.5, c: spot, v: Math.floor(Math.random()*10000), t: Date.now() });
  if (tick % 10 === 0) fakeSystem._broadcastDashboard('candle-closed', { o: spot-1, h: spot+2, l: spot-2, c: spot, v: Math.floor(Math.random()*20000), t: Date.now(), tf: '1m' });
  if (tick % 12 === 0) fakeSystem._broadcastDashboard('analysis', { score: 3, direction: 'CALL', setup: 'VWAP_BOUNCE_BULL', confidence: 0.7+Math.random()*0.2 });
  if (tick % 6 === 0) fakeSystem._broadcastDashboard('chain', buildChain());
  if (tick % 8 === 0) fakeSystem._broadcastDashboard('regime', { regime: 'TRENDING', confidence: 0.7 + Math.random()*0.2, fiiBias: 'BULL', pcr: 1.18 });
  // Emit VWAP bands every 3 ticks
  if (tick % 3 === 0) fakeSystem._broadcastDashboard('vwap', {
    vwap: vwapVal, sd: vwapSd,
    sd1_upper: +(vwapVal + vwapSd).toFixed(2),   sd1_lower: +(vwapVal - vwapSd).toFixed(2),
    sd2_upper: +(vwapVal + vwapSd * 2).toFixed(2), sd2_lower: +(vwapVal - vwapSd * 2).toFixed(2),
  });

  // Open / close a trade every ~30 ticks
  if (!openTrade && tick % 25 === 0) {
    openTrade = {
      tradeId: `T${1000+todayTrades.length}`, id: `T${1000+todayTrades.length}`,
      symbol: `NFO:NIFTY24APR24300CE`, side: 'LONG', quantity: 65, lots: 1,
      entryPrice: 142.50, premium: 142.50, currentLTP: 142.50,
      stopLoss: 128.25, target: 257.40, delta: 0.62, theta: -28.4,
      slMode: 'VWAP SD−1 · band edge', entryTime: new Date().toISOString(),
    };
    fakeSystem._broadcastDashboard('paper-trade', openTrade);
  } else if (openTrade) {
    openTrade.currentLTP = +(openTrade.currentLTP + (Math.random() - 0.42) * 2).toFixed(2);
    fakeSystem._broadcastDashboard('paper-position-update', {
      tradeId: openTrade.tradeId, symbol: openTrade.symbol, ltp: openTrade.currentLTP,
    });
    if (tick % 20 === 0) {
      const exitPrice = openTrade.currentLTP;
      const pnl = +((exitPrice - openTrade.entryPrice) * openTrade.quantity).toFixed(2);
      const closed = { ...openTrade, exitPrice, exitTime: new Date().toISOString(), exitReason: pnl >= 0 ? 'TARGET' : 'STOP', realizedPnL: pnl, pnl };
      todayTrades.unshift(closed);
      fakeSystem._broadcastDashboard('trade-exit', closed);
      openTrade = null;
    }
  }

  // Occasional log line
  if (tick % 10 === 0) {
    fakeSystem._broadcastDashboard('log', {
      timestamp: new Date().toTimeString().slice(0,8),
      module: 'DEMO', level: 'info', message: `Tick ${tick} · spot=${spot} vix=${vix}`,
    });
  }
}, 1200);
