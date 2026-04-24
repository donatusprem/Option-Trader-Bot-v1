/**
 * Market Data Engine — manages real-time price feeds, OHLCV, India VIX.
 * Polls Kite API at configured intervals and broadcasts via EventEmitter.
 */

import { EventEmitter } from 'events';
import { createLogger } from '../utils/logger.js';
import { isMarketOpen } from '../utils/date-utils.js';
import config from '../../config/default.json' with { type: 'json' };

const log = createLogger('MarketData');

export class MarketDataEngine extends EventEmitter {
  constructor(kiteClient) {
    super();
    this.kite = kiteClient;
    this.data = {
      niftySpot: null,
      niftyOHLC: null,
      niftyToken: config.instrument.indexToken,
      indiaVIX: null,
      // Nifty Futures data for Bias Engine
      niftyFutures: null,        // { ltp, oi, prevClose, prevOI }
      futuresBasis: null,        // futures LTP - spot LTP
      futuresOIBuildup: null,    // LONG_BUILDUP | SHORT_BUILDUP | SHORT_COVERING | LONG_UNWINDING
      optionsQuotes: new Map(),
      historicalCandles: [],
      lastUpdate: null
    };
    this._intervals = [];
  }

  /** Start all polling loops */
  start() {
    log.info('Starting market data engine');

    // Spot price polling
    this._poll('ltp', config.dataRefresh.ltpIntervalMs, () => this._fetchLTP());

    // VIX polling
    this._poll('vix', config.dataRefresh.vixIntervalMs, () => this._fetchVIX());

    // Futures polling (same interval as VIX)
    this._poll('futures', config.dataRefresh.vixIntervalMs, () => this._fetchFutures());

    // Historical candle refresh every 5 minutes (keeps signal data fresh)
    this._poll('historical', 300000, () => this._fetchHistorical());

    // Initial data load
    this._fetchLTP();
    this._fetchVIX();
    this._fetchFutures();
    this._fetchHistorical();
  }

  stop() {
    log.info('Stopping market data engine');
    this._intervals.forEach(id => clearInterval(id));
    this._intervals = [];
  }

  _poll(name, intervalMs, fn) {
    const id = setInterval(() => {
      if (isMarketOpen()) {
        fn().catch(e => log.error(`${name} poll failed`, { error: e.message }));
      }
    }, intervalMs);
    this._intervals.push(id);
  }

  async _fetchLTP() {
    try {
      const result = await this.kite.getQuotes([config.instrument.indexSymbol]);
      const niftyData = result[config.instrument.indexSymbol];
      if (niftyData) {
        this.data.niftySpot = niftyData.last_price;
        this.data.niftyOHLC = niftyData.ohlc;
        this.data.niftyChange = niftyData.net_change;
        this.data.niftyChangePct = niftyData.net_change
          ? ((niftyData.net_change / (niftyData.last_price - niftyData.net_change)) * 100)
          : 0;
        this.data.lastUpdate = Date.now();
        this.emit('price-update', {
          spot: this.data.niftySpot,
          ohlc: this.data.niftyOHLC,
          change: this.data.niftyChange,
          changePct: this.data.niftyChangePct
        });
      }
    } catch (e) {
      log.error('LTP fetch failed', { error: e.message });
    }
  }

  async _fetchVIX() {
    try {
      const result = await this.kite.getQuotes([config.instrument.vixSymbol]);
      const vixData = result[config.instrument.vixSymbol];
      if (vixData) {
        this.data.indiaVIX = vixData.last_price;
        this.emit('vix-update', { vix: this.data.indiaVIX });
      }
    } catch (e) {
      log.error('VIX fetch failed', { error: e.message });
    }
  }

  async _fetchFutures() {
    try {
      // Dynamically find current month Nifty Futures symbol
      // Format: NFO:NIFTY{YY}{MMM}FUT (e.g. NFO:NIFTY26APRFUT)
      const now = new Date();
      const yy = String(now.getFullYear()).slice(2);
      const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
      const futSymbol = `NFO:NIFTY${yy}${months[now.getMonth()]}FUT`;

      const result = await this.kite.getQuotes([futSymbol]);
      const futData = result[futSymbol];
      if (futData) {
        const prevFutures = this.data.niftyFutures;
        this.data.niftyFutures = {
          symbol: futSymbol,
          ltp: futData.last_price,
          oi: futData.oi || 0,
          volume: futData.volume || 0,
          prevClose: futData.ohlc?.close || prevFutures?.ltp || futData.last_price,
          prevOI: prevFutures?.oi || futData.oi || 0,
        };

        // Compute basis (futures - spot)
        if (this.data.niftySpot) {
          this.data.futuresBasis = +(futData.last_price - this.data.niftySpot).toFixed(2);
        }

        log.debug(`Futures: ${futSymbol} @ ${futData.last_price} | OI: ${futData.oi} | Basis: ${this.data.futuresBasis}`);
      }
    } catch (e) {
      log.debug('Futures fetch skipped', { error: e.message });
    }
  }

  async _fetchHistorical() {
    try {
      const to = new Date();
      const from = new Date();
      from.setDate(from.getDate() - config.historical.lookbackDays);

      const fromStr = from.toISOString().split('T')[0] + ' 00:00:00';
      const toStr = to.toISOString().split('T')[0] + ' 23:59:59';

      const result = await this.kite.getHistoricalData(
        config.instrument.indexToken,
        config.historical.candleInterval,
        fromStr,
        toStr
      );

      if (result && result.candles) {
        this.data.historicalCandles = result.candles.map(c => ({
          date: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5]
        }));
        log.info(`Loaded ${this.data.historicalCandles.length} historical candles`);
        this.emit('historical-loaded', this.data.historicalCandles);
      }
    } catch (e) {
      log.error('Historical data fetch failed', { error: e.message });
    }
  }

  /** Fetch quotes for specific option instruments */
  async fetchOptionQuotes(instruments) {
    try {
      // Clear stale data before each fetch — prevents old expiry/symbol leakage
      this.data.optionsQuotes.clear();
      const result = await this.kite.getQuotes(instruments);
      for (const [key, data] of Object.entries(result)) {
        this.data.optionsQuotes.set(key, {
          ltp: data.last_price,
          oi: data.oi,
          volume: data.volume,
          bidPrice: data.depth?.buy?.[0]?.price || 0,
          askPrice: data.depth?.sell?.[0]?.price || 0,
          bidQty: data.depth?.buy?.[0]?.quantity || 0,
          askQty: data.depth?.sell?.[0]?.quantity || 0,
          ohlc: data.ohlc,
          lastUpdated: Date.now()
        });
      }
      this.emit('options-update', this.data.optionsQuotes);
      return this.data.optionsQuotes;
    } catch (e) {
      log.error('Option quotes fetch failed', { error: e.message });
      return this.data.optionsQuotes;
    }
  }

  /** Get current snapshot */
  getSnapshot() {
    return {
      niftySpot: this.data.niftySpot,
      niftyOHLC: this.data.niftyOHLC,
      niftyChange: this.data.niftyChange,
      niftyChangePct: this.data.niftyChangePct,
      indiaVIX: this.data.indiaVIX,
      candleCount: this.data.historicalCandles.length,
      optionsCount: this.data.optionsQuotes.size,
      lastUpdate: this.data.lastUpdate
    };
  }
}

export default MarketDataEngine;
