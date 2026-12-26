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
  constructor(kiteClient, ticker = null) {
    super();
    this.kite = kiteClient;
    this.ticker = ticker;
    this.data = {
      niftySpot: null,
      niftyOHLC: null,
      niftyToken: config.instrument.indexToken,
      indiaVIX: null,
      // Nifty Futures data for Bias Engine
      niftyFuturesToken: null,
      niftyFutures: null,        // { ltp, oi, prevClose, prevOI }
      futuresBasis: null,        // futures LTP - spot LTP
      futuresOIBuildup: null,    // LONG_BUILDUP | SHORT_BUILDUP | SHORT_COVERING | LONG_UNWINDING
      optionsQuotes: new Map(),
      historicalCandles: [],
      candles1m: [],             // Real-time 1m precision
      currentMinuteCandle: null,  // Currently forming candle
      currentFuturesCandle: null, // Currently forming futures 1m candle (for VP)
      lastUpdate: null
    };
    this._intervals = [];
  }

  /** Start all polling loops and WebSocket listener */
  start() {
    log.info('Starting market data engine');

    if (this.ticker) {
      this._setupTicker();
    }

    // Safety Polling (Reduced frequency as fallbacks)
    this._poll('ltp', 60000, () => this._fetchLTP()); // 1m fallback
    this._poll('vix', 60000, () => this._fetchVIX()); // 1m fallback
    this._poll('futures', 60000, () => this._fetchFutures()); // 1m fallback

    // Signals use completed 5-minute bars, so a 5-minute refresh could be a whole bar late
    this._poll('historical', 60000, () => this._fetchHistorical());

    // Initial data load
    this._fetchLTP();
    this._fetchVIX();
    this._fetchFutures();
    this._fetchHistorical();
  }

  _setupTicker() {
    log.info('Setting up WebSocket ticker listeners');
    this.ticker.on('ticks', (ticks) => {
      this._processTicks(ticks);
    });

    // Subscribe to Nifty Index and India VIX immediately
    this.ticker.subscribe([config.instrument.indexToken, config.instrument.vixToken]);
  }

  _processTicks(ticks) {
    for (const tick of ticks) {
      if (tick.instrument_token === config.instrument.indexToken) {
        this.data.niftySpot = tick.last_price;
        this.data.niftyOHLC = tick.ohlc;
        this.data.lastUpdate = Date.now();
        
        // 1-Minute Aggregation
        this._update1mCandle(tick);

        this.emit('price-update', {
          spot: this.data.niftySpot,
          ohlc: this.data.niftyOHLC,
          change: tick.net_change,
          changePct: tick.net_change ? (tick.net_change / (tick.last_price - tick.net_change)) * 100 : 0
        });
      } else if (tick.instrument_token === config.instrument.vixToken) {
        this.data.indiaVIX = tick.last_price;
        this.emit('vix-update', { vix: this.data.indiaVIX });
      } else if (this.data.niftyFuturesToken && tick.instrument_token === this.data.niftyFuturesToken) {
        if (this.data.niftyFutures) {
          this.data.niftyFutures.ltp = tick.last_price;
          this.data.niftyFutures.volume = tick.volume_traded;
        }
        if (this.data.currentMinuteCandle) {
          this.data.currentMinuteCandle.volume = tick.volume_traded || this.data.currentMinuteCandle.volume;
        }
        // Phase 9.1: Build real-time futures 1m candle for Volume Profile
        this._updateFuturesCandle(tick.last_price, tick.volume_traded, tick.timestamp);
      } else {
        // Option tick or unknown
        this.data.optionsQuotes.set(tick.instrument_token, {
          ltp: tick.last_price,
          oi: tick.oi,
          volume: tick.volume,
          bidPrice: tick.depth?.buy?.[0]?.price || 0,
          askPrice: tick.depth?.sell?.[0]?.price || 0,
          lastUpdated: Date.now()
        });
      }
    }
  }
  _updateFuturesCandle(price, volume, timestamp) {
    const minute = new Date(timestamp || Date.now()).setSeconds(0, 0);
    if (!this.data.currentFuturesCandle || this.data.currentFuturesCandle.date.getTime() !== minute) {
      if (this.data.currentFuturesCandle) {
        this.data.candlesFutures1m = this.data.candlesFutures1m || [];
        this.data.candlesFutures1m.push(this.data.currentFuturesCandle);
        if (this.data.candlesFutures1m.length > 500) this.data.candlesFutures1m.shift();
      }
      this.data.currentFuturesCandle = {
        date: new Date(minute),
        open: price, high: price, low: price, close: price, volume: volume || 0
      };
    } else {
      const c = this.data.currentFuturesCandle;
      c.high = Math.max(c.high, price);
      c.low = Math.min(c.low, price);
      c.close = price;
      c.volume = (c.volume || 0) + (volume || 0);
    }
  }

  /**
   * Aggregate ticks into 1-minute OHLCV candles
   */
  _update1mCandle(tick) {
    const timestamp = tick.timestamp || new Date();
    const minute = new Date(timestamp).setSeconds(0, 0); // Floor to minute

    if (!this.data.currentMinuteCandle || this.data.currentMinuteCandle.date.getTime() !== minute) {
      // Close previous candle and start new one
      if (this.data.currentMinuteCandle) {
        this.data.candles1m.push(this.data.currentMinuteCandle);
        if (this.data.candles1m.length > 500) this.data.candles1m.shift(); // Keep last 500m
        this.emit('candle-1m-closed', this.data.currentMinuteCandle);
      }

      this.data.currentMinuteCandle = {
        date: new Date(minute),
        open: tick.last_price,
        high: tick.last_price,
        low: tick.last_price,
        close: tick.last_price,
        volume: tick.volume_traded || 0,
        ticks: 1
      };
    } else {
      // Update existing candle
      const c = this.data.currentMinuteCandle;
      c.high = Math.max(c.high, tick.last_price);
      c.low = Math.min(c.low, tick.last_price);
      c.close = tick.last_price;
      c.volume = tick.volume_traded || c.volume; // Cumulative from tick
      c.ticks++;
    }
    
    // Emit real-time update for chart drawing
    this.emit('candle-update', this.data.currentMinuteCandle);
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

        // Polling fallback: update candle logic
        this._update1mCandle({
          last_price: this.data.niftySpot,
          volume_traded: niftyData.volume || 0,
          timestamp: new Date()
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
        // Sub to futures token if we haven't already to get real-time proxy volume
        if (!this.data.niftyFuturesToken && futData.instrument_token) {
          this.data.niftyFuturesToken = futData.instrument_token;
          if (this.ticker) {
            this.ticker.subscribe([this.data.niftyFuturesToken]);
          }
        }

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
        const maxCandles = config.historical?.maxCandlesStored || 500;
        this.data.historicalCandles = result.candles.map(c => ({
          date: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5]
        })).slice(-maxCandles);
        log.info(`Loaded ${this.data.historicalCandles.length} historical candles (capped at ${maxCandles})`);
        this.emit('historical-loaded', this.data.historicalCandles);
      }
    } catch (e) {
      log.error('Historical data fetch failed', { error: e.message });
    }
  }

  /** Fetch quotes for specific option instruments */
  async fetchOptionQuotes(instruments) {
    try {
      const result = await this.kite.getQuotes(instruments);
      if (!result) throw new Error('empty quote response');
      // Replace the previous chain only once new prices are here: open trades still need the
      // last ones if this call fails. Live ticks (numeric keys) are left alone.
      for (const key of this.data.optionsQuotes.keys()) {
        if (typeof key === 'string') this.data.optionsQuotes.delete(key);
      }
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
