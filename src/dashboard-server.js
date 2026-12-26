/**
 * Dashboard Server — Express HTTP + WebSocket for real-time monitoring.
 */

import express from 'express';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger, logEvents } from './utils/logger.js';
import BacktestEngine from './analytics/backtest.js';
import { TradeState, isLive } from './execution/lifecycle-manager.js';
import defaultConfig from '../config/default.json' with { type: 'json' };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('Dashboard');

/**
 * These endpoints can switch to live mode and sell positions, so a web page open in the
 * same browser must not be able to call them. Browsers always send Origin on such requests.
 */
export function isAllowedOrigin(origin, host) {
  if (origin === undefined) return true;
  try {
    return new URL(origin).hostname === new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
}

export function startDashboard(system) {
  const app = express();
  const HTTP_PORT = process.env.DASHBOARD_PORT || 3006;
  const WS_PORT = process.env.WS_PORT || 3002;
  // This computer only, unless DASHBOARD_HOST says otherwise (there is no login).
  const HOST = process.env.DASHBOARD_HOST || '127.0.0.1';

  app.use(express.json());
  app.use((req, res, next) => {
    if (isAllowedOrigin(req.headers.origin, req.headers.host)) return next();
    res.status(403).json({ error: 'Origin not allowed' });
  });

  // Serve static dashboard files
  app.use(express.static(path.resolve(__dirname, '../dashboard')));

  // REST API endpoints for dashboard
  app.get('/api/state', (req, res) => {
    res.json(system.getSystemState());
  });

  app.get('/api/signal', (req, res) => {
    res.json(system.strategy.getLastSignal());
  });

  app.get('/api/risk', (req, res) => {
    res.json(system.riskManager.getStatus());
  });

  app.get('/api/trades', (req, res) => {
    res.json({
      summary: system.tradeLogger.getSummary(),
      today: system.tradeLogger.getTodayTrades()
    });
  });

  app.get('/api/chain', (req, res) => {
    res.json(system.optionsChain.getChainArray());
  });

  // Live / Paper mode toggle
  app.post('/api/mode', (req, res) => {
    const { mode } = req.body || {};
    if (!mode || !['paper', 'live'].includes(mode)) {
      return res.status(400).json({ error: 'mode must be "paper" or "live"' });
    }
    const ok = system.setMode(mode);
    if (ok) {
      res.json({ mode, message: `Switched to ${mode.toUpperCase()} mode` });
    } else {
      res.status(500).json({ error: 'Mode switch failed' });
    }
  });

  // Inject manual paper trade / webhook
  app.post('/api/trade/inject', async (req, res) => {
    try {
      const payload = req.body;
      if (!payload || !payload.symbol || !payload.premium) {
        return res.status(400).json({ error: 'Missing symbol or premium' });
      }

      // Validate inputs
      if (payload.premium <= 0) {
        return res.status(400).json({ error: 'Premium must be positive' });
      }
      if (payload.lots && (payload.lots < 1 || payload.lots > 10)) {
        return res.status(400).json({ error: 'Lots must be between 1 and 10' });
      }

      const lotSize = system.optionsChain?.currentLotSize || defaultConfig.instrument.lotSize;

      // Build mock trade taking defaults where missing
      const trade = {
        action: payload.action || 'BUY',
        optionType: payload.optionType || (payload.symbol.endsWith('CE') ? 'CE' : 'PE'),
        symbol: payload.symbol,
        strike: payload.strike || parseInt(payload.symbol.match(/\d+(CE|PE)$/)?.[0].replace(/(CE|PE)/, '') || 0),
        premium: payload.premium,
        entryPrice: payload.premium,
        mode: 'paper',
        lifecycleState: TradeState.OPEN,
        lotSize: lotSize,
        lots: payload.lots || 1,
        quantity: (payload.lots || 1) * lotSize,
        totalCost: payload.premium * (payload.lots || 1) * lotSize,
        capitalRiskPct: 0,
        kellyFraction: payload.kellyFraction || 0,
        stopLoss: payload.stopLoss || +(payload.premium * 0.6).toFixed(2),
        target: payload.target || +(payload.premium * 1.6).toFixed(2),
        iv: payload.iv || 0,
        delta: payload.delta || 0,
        signal: { direction: 'MANUAL', score: 99, confidence: 100 },
        spot: system.marketData.data.niftySpot || 0,
        vix: system.marketData.data.indiaVIX || 0,
        timestamp: payload.timestamp || new Date().toISOString()
      };

      const tradeId = system.tradeLogger.logEntry(trade);
      system.riskManager.addPosition(trade);
      system._broadcastDashboard('paper-trade', { ...trade, tradeId });
      await system._notifyWebhook('paper-trade', { ...trade, tradeId });
      res.json({ success: true, tradeId, trade });
    } catch (e) {
      log.error('Inject trade failed', { error: e.message });
      res.status(500).json({ error: e.message });
    }
  });

  app.post('/api/trade/liquidate', async (req, res) => {
    try {
      const { tradeId } = req.body || {};
      if (!tradeId) return res.status(400).json({ error: 'Missing tradeId' });
      const result = await system.liquidateTrade(tradeId);
      res.json(result);
    } catch (e) {
      log.error('Liquidation failed', { error: e.message });
      res.status(500).json({ error: e.message });
    }
  });

  // Close/exit a trade (for simulation)
  app.post('/api/trade/exit', async (req, res) => {
    try {
      const { tradeId, exitPrice, reason, timestamp } = req.body || {};
      if (!tradeId || !exitPrice) {
        return res.status(400).json({ error: 'Missing tradeId or exitPrice' });
      }
      const open = system.tradeLogger.getTodayTrades().find(t => t.id === tradeId);
      if (open && isLive(open)) {
        // Marking it closed here would leave the real position open.
        return res.status(409).json({ error: 'This is a live trade. Use liquidate, which sells it.' });
      }
      const closed = system.tradeLogger.logExit(tradeId, { exitPrice, reason: reason || 'manual', timestamp });
      if (!closed) return res.status(404).json({ error: 'Trade not found' });
      system.riskManager.closePosition(closed.symbol, closed.exit.pnl);
      system._broadcastDashboard('trade-closed', closed);
      res.json({ success: true, trade: closed });
    } catch (e) {
      log.error('Exit trade failed', { error: e.message });
      res.status(500).json({ error: e.message });
    }
  });

  // Backtest endpoint
  app.post('/api/backtest', async (req, res) => {
    try {
      const engine  = new BacktestEngine(system.kite);
      const results = await engine.run(req.body || {});
      res.json(results);
    } catch (e) {
      log.error('Backtest failed', { error: e.message });
      res.status(500).json({ error: e.message });
    }
  });

  // Multi-timeframe candles for chart panel
  app.get('/api/candles', async (req, res) => {
    try {
      const interval = req.query.interval || 'day';
      const validIntervals = ['minute', '3minute', '5minute', '15minute', '30minute', '60minute', '75minute', 'day'];
      if (!validIntervals.includes(interval)) return res.status(400).json({ error: 'Invalid interval' });

      // 75minute is built server-side from 15minute candles
      const fetchInterval = interval === '75minute' ? '15minute' : interval;

      const lookbackMap = {
        minute: 1, '3minute': 2, '5minute': 5, '15minute': 10,
        '30minute': 15, '60minute': 20, '75minute': 20, day: 90
      };
      const days = lookbackMap[interval] || 5;

      const to = new Date();
      const from = new Date();
      from.setDate(from.getDate() - days);
      const fromStr = from.toISOString().split('T')[0] + ' 00:00:00';
      const toStr = to.toISOString().split('T')[0] + ' 23:59:59';

      const result = await system.kite.getHistoricalData(system.marketData.data.niftyToken || 256265, fetchInterval, fromStr, toStr);
      let candles = (result?.candles || []).map(c => {
        // Ensure date string is treated as IST to avoid timezone shifts
        const dateStr = c[0].includes('T') ? c[0] : c[0].replace(' ', 'T') + '+05:30';
        return {
          time: Math.floor(new Date(dateStr).getTime() / 1000),
          open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5]
        };
      });

      // Aggregate 15min -> 75min (every 5 candles)
      if (interval === '75minute' && candles.length > 0) {
        const aggregated = [];
        // Group by 75min buckets: floor(timestamp / 75*60) * 75*60
        const bucketSec = 75 * 60;
        const groups = {};
        for (const c of candles) {
          const bucket = Math.floor(c.time / bucketSec) * bucketSec;
          if (!groups[bucket]) groups[bucket] = [];
          groups[bucket].push(c);
        }
        for (const [bucket, grp] of Object.entries(groups).sort((a, b) => a[0] - b[0])) {
          aggregated.push({
            time: parseInt(bucket),
            open:   grp[0].open,
            high:   Math.max(...grp.map(c => c.high)),
            low:    Math.min(...grp.map(c => c.low)),
            close:  grp[grp.length - 1].close,
            volume: grp.reduce((s, c) => s + c.volume, 0)
          });
        }
        candles = aggregated;
      }

      res.json(candles);
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Start HTTP server
  const httpServer = app.listen(HTTP_PORT, HOST, () => {
    log.info(`📊 Dashboard: http://localhost:${HTTP_PORT}`);
  });

  // WebSocket server for real-time updates
  const wss = new WebSocketServer({
    port: WS_PORT,
    host: HOST,
    verifyClient: ({ req }) => isAllowedOrigin(req.headers.origin, req.headers.host),
  });
  const clients = new Set();

  wss.on('connection', (ws) => {
    clients.add(ws);
    log.info(`Dashboard client connected (${clients.size} total)`);

    // Send initial state
    ws.send(JSON.stringify({
      event: 'init',
      data: system.getSystemState(),
      time: Date.now()
    }));

    ws.on('close', () => {
      clients.delete(ws);
      log.debug(`Dashboard client disconnected (${clients.size} total)`);
    });

    ws.on('error', (err) => {
      log.warn('WebSocket error', { error: err.message });
      clients.delete(ws);
    });
  });

  log.info(`🔌 WebSocket: ws://localhost:${WS_PORT}`);

  // Broadcast system logs to dashboard
  const handleLog = (data) => {
    system._broadcastDashboard('log', data);
  };
  logEvents.on('log', handleLog);
  // Global error handling middleware – catches async errors and returns JSON
  app.use((err, req, res, next) => {
    log.error('Dashboard server error', { error: err.message, stack: err.stack });
    res.status(500).json({ error: 'Internal Server Error', details: err.message });
  });

  return {
    broadcast(message) {
      const deadClients = new Set();
      for (const client of clients) {
        if (client.readyState === 1) { // OPEN
          try {
            client.send(message);
          } catch (e) {
            deadClients.add(client);
          }
        } else if (client.readyState === 2 || client.readyState === 3) { // CLOSING or CLOSED
          deadClients.add(client);
        }
      }
      // Clean up dead clients after iteration to avoid modifying set during iteration
      for (const dead of deadClients) {
        clients.delete(dead);
      }
    },
    httpServer,
    wss
  };
}
