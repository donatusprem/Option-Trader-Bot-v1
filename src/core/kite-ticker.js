/**
 * Kite Ticker — Wrapper for Zerodha's WebSocket feed.
 * Provides real-time ticks for subscribed instruments.
 */

import { KiteTicker } from 'kiteconnect';
import { createLogger } from '../utils/logger.js';

const log = createLogger('KiteTicker');

export class TickerManager {
  constructor(apiKey, accessToken) {
    this.ticker = new KiteTicker({
      api_key: apiKey,
      access_token: accessToken
    });
    
    this.subscribedTokens = new Set();
    this.reconnectCount = 0;
    this._setupHandlers();
  }

  setAccessToken(token) {
    log.info('Re-initializing WebSocket with new access token');
    const apiKey = this.ticker.api_key;
    this.ticker = new KiteTicker({
      api_key: apiKey,
      access_token: token
    });
    this._setupHandlers();
  }

  connect() {
    log.info('Connecting to Kite WebSocket...');
    this.ticker.connect();
  }

  disconnect() {
    log.info('Disconnecting WebSocket');
    this.ticker.disconnect();
  }

  subscribe(tokens) {
    const newTokens = tokens.filter(t => !this.subscribedTokens.has(t));
    if (newTokens.length === 0) return;

    log.info(`Subscribing to tokens: ${newTokens.join(', ')}`);
    this.ticker.subscribe(newTokens);
    this.ticker.setMode(this.ticker.modeFull, newTokens);
    newTokens.forEach(t => this.subscribedTokens.add(t));
  }

  unsubscribe(tokens) {
    log.info(`Unsubscribing from tokens: ${tokens.join(', ')}`);
    this.ticker.unsubscribe(tokens);
    tokens.forEach(t => this.subscribedTokens.delete(t));
  }

  _setupHandlers() {
    this.ticker.on('connect', () => {
      log.info('WebSocket connected successfully');
      this.reconnectCount = 0;
      
      // Re-subscribe to existing tokens on reconnect
      if (this.subscribedTokens.size > 0) {
        const tokens = Array.from(this.subscribedTokens);
        this.ticker.subscribe(tokens);
        this.ticker.setMode(this.ticker.modeFull, tokens);
      }
    });

    this.ticker.on('ticks', (ticks) => {
      // Handled by MarketDataEngine listener
    });

    this.ticker.on('disconnect', (error) => {
      log.warn('WebSocket disconnected', { error: error?.message });
    });

    this.ticker.on('error', (error) => {
      log.error('WebSocket error', { error: error?.message });
    });

    this.ticker.on('reconnecting', (reconnect_interval, reconnections) => {
      this.reconnectCount = reconnections;
      log.info(`WebSocket reconnecting... Attempt ${reconnections} in ${reconnect_interval}ms`);
    });
  }

  on(event, callback) {
    this.ticker.on(event, callback);
  }
}

export default TickerManager;
