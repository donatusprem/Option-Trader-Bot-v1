/**
 * Dashboard Server — Express HTTP + WebSocket for real-time monitoring.
 */

import express from 'express';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('Dashboard');

export function startDashboard(system) {
  const app = express();
  const HTTP_PORT = process.env.DASHBOARD_PORT || 3000;
  const WS_PORT = process.env.WS_PORT || 3001;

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

  // Start HTTP server
  const httpServer = app.listen(HTTP_PORT, () => {
    log.info(`📊 Dashboard: http://localhost:${HTTP_PORT}`);
  });

  // WebSocket server for real-time updates
  const wss = new WebSocketServer({ port: WS_PORT });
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

  return {
    broadcast(message) {
      for (const client of clients) {
        if (client.readyState === 1) { // OPEN
          try {
            client.send(message);
          } catch (e) {
            clients.delete(client);
          }
        }
      }
    },
    httpServer,
    wss
  };
}
