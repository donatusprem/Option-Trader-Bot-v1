/**
 * Kite API Client — wraps all Zerodha Kite Connect API interactions.
 * Designed to work both with direct API keys and via MCP proxy.
 */

import { createLogger } from '../utils/logger.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('KiteClient');

const KITE_BASE = 'https://api.kite.trade';

export class KiteClient {
  constructor(config = {}) {
    this.apiKey = config.apiKey || process.env.KITE_API_KEY;
    this.apiSecret = config.apiSecret || process.env.KITE_API_SECRET;
    this.accessToken = config.accessToken || process.env.KITE_ACCESS_TOKEN;
    this.tokenFile = path.resolve(__dirname, '../../data/.kite-token');
    this._loadToken();
  }

  _loadToken() {
    try {
      if (existsSync(this.tokenFile)) {
        const data = JSON.parse(readFileSync(this.tokenFile, 'utf-8'));
        if (data.accessToken && data.date === new Date().toISOString().split('T')[0]) {
          this.accessToken = data.accessToken;
          log.info('Loaded cached access token for today');
        }
      }
    } catch (e) {
      log.warn('Could not load cached token', { error: e.message });
    }
  }

  _saveToken() {
    try {
      const dir = path.dirname(this.tokenFile);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(this.tokenFile, JSON.stringify({
        accessToken: this.accessToken,
        date: new Date().toISOString().split('T')[0]
      }));
    } catch (e) {
      log.warn('Could not cache token', { error: e.message });
    }
  }

  setAccessToken(token) {
    this.accessToken = token;
    this._saveToken();
    log.info('Access token updated');
  }

  async _request(method, endpoint, body = null, params = {}) {
    const url = new URL(`${KITE_BASE}${endpoint}`);
    Object.entries(params).forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      if (Array.isArray(v)) {
        v.forEach(val => url.searchParams.append(k, val));
      } else {
        url.searchParams.set(k, v);
      }
    });

    const headers = {
      'X-Kite-Version': '3',
      'Authorization': `token ${this.apiKey}:${this.accessToken}`
    };

    const options = { method, headers };

    if (body && (method === 'POST' || method === 'PUT')) {
      if (typeof body === 'object' && !(body instanceof URLSearchParams)) {
        const form = new URLSearchParams();
        Object.entries(body).forEach(([k, v]) => {
          if (v !== undefined && v !== null) form.set(k, String(v));
        });
        options.body = form;
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
      } else {
        options.body = body;
      }
    }

    try {
      const res = await fetch(url, options);
      const data = await res.json();

      if (data.status === 'error') {
        log.error(`API Error: ${data.message}`, { endpoint, errorType: data.error_type });
        throw new Error(`Kite API: ${data.message}`);
      }

      return data.data;
    } catch (err) {
      log.error(`Request failed: ${endpoint}`, { error: err.message });
      throw err;
    }
  }

  // ─── Profile & Account ─────────────────────────────────────────────────────

  async getProfile() {
    return this._request('GET', '/user/profile');
  }

  async getMargins(segment = 'equity') {
    return this._request('GET', `/user/margins/${segment}`);
  }

  // ─── Market Data ───────────────────────────────────────────────────────────

  async getLTP(instruments) {
    // Kite expects repeated 'i' params — pass each instrument individually
    return this._request('GET', '/quote/ltp', null, { i: instruments });
  }

  async getQuotes(instruments) {
    // Kite expects repeated 'i' params
    const url = new URL(`${KITE_BASE}/quote`);
    url.searchParams.set('X-Kite-Version', '3');
    instruments.forEach(inst => url.searchParams.append('i', inst));

    const res = await fetch(url, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': `token ${this.apiKey}:${this.accessToken}`
      }
    });
    const data = await res.json();
    return data.data;
  }

  async getOHLC(instruments) {
    const url = new URL(`${KITE_BASE}/quote/ohlc`);
    instruments.forEach(inst => url.searchParams.append('i', inst));

    const res = await fetch(url, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': `token ${this.apiKey}:${this.accessToken}`
      }
    });
    const data = await res.json();
    return data.data;
  }

  async getHistoricalData(instrumentToken, interval, from, to, oi = false, continuous = false) {
    const params = { from, to };
    if (oi) params.oi = 1;
    if (continuous) params.continuous = 1;
    return this._request('GET',
      `/instruments/historical/${instrumentToken}/${interval}`,
      null, params
    );
  }

  async getInstrumentsCsv(exchange = null) {
    const endpoint = exchange ? `/instruments/${exchange}` : '/instruments';
    const res = await fetch(`${KITE_BASE}${endpoint}`, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization': `token ${this.apiKey}:${this.accessToken}`
      }
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Kite instruments fetch failed: ${text}`);
    }
    return text;
  }

  // ─── Instruments ───────────────────────────────────────────────────────────

  async searchInstruments(query, exchange = 'NFO') {
    // Note: instrument search is typically done via instrument dump CSV
    // For dynamic search, we rely on the MCP or cached instrument list
    return this._request('GET', '/instruments', null, { exchange });
  }

  // ─── Orders ────────────────────────────────────────────────────────────────

  async placeOrder(params) {
    log.info('Placing order', params);
    return this._request('POST', '/orders/regular', {
      exchange: params.exchange || 'NFO',
      tradingsymbol: params.tradingsymbol,
      transaction_type: params.transactionType,
      quantity: params.quantity,
      product: params.product || 'NRML',
      order_type: params.orderType || 'MARKET',
      price: params.price,
      trigger_price: params.triggerPrice,
      validity: params.validity || 'DAY',
      // Zerodha rejects API MARKET orders without protection (since April 2026); -1 = automatic.
      market_protection: params.marketProtection ?? ((params.orderType || 'MARKET') === 'MARKET' ? -1 : undefined),
      tag: params.tag || 'AUTOTRADE'
    });
  }

  async modifyOrder(orderId, params) {
    log.info('Modifying order', { orderId, ...params });
    return this._request('PUT', `/orders/regular/${orderId}`, {
      order_type: params.orderType,
      quantity: params.quantity,
      price: params.price,
      trigger_price: params.triggerPrice,
      validity: params.validity || 'DAY'
    });
  }

  async cancelOrder(orderId, variety = 'regular') {
    log.info('Cancelling order', { orderId });
    return this._request('DELETE', `/orders/${variety}/${orderId}`);
  }

  async getOrders() {
    return this._request('GET', '/orders');
  }

  async getOrderHistory(orderId) {
    return this._request('GET', `/orders/${orderId}`);
  }

  // ─── Positions & Holdings ──────────────────────────────────────────────────

  async getPositions() {
    return this._request('GET', '/portfolio/positions');
  }

  async getHoldings() {
    return this._request('GET', '/portfolio/holdings');
  }

  // ─── GTT ───────────────────────────────────────────────────────────────────

  async placeGTT(params) {
    log.info('Placing GTT', params);
    return this._request('POST', '/gtt/triggers', {
      type: params.triggerType, // 'single' or 'two-leg'
      condition: JSON.stringify({
        exchange: params.exchange || 'NFO',
        tradingsymbol: params.tradingsymbol,
        trigger_values: params.triggerValues,
        last_price: params.lastPrice
      }),
      orders: JSON.stringify(params.orders)
    });
  }

  async getGTTs() {
    return this._request('GET', '/gtt/triggers');
  }

  async getGTT(triggerId) {
    return this._request('GET', `/gtt/triggers/${triggerId}`);
  }

  async deleteGTT(triggerId) {
    log.info('Deleting GTT', { triggerId });
    return this._request('DELETE', `/gtt/triggers/${triggerId}`);
  }

  // ─── Trades ────────────────────────────────────────────────────────────────

  async getTrades() {
    return this._request('GET', '/trades');
  }

  async getOrderTrades(orderId) {
    return this._request('GET', `/orders/${orderId}/trades`);
  }
}

export default KiteClient;
