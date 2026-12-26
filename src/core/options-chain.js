/**
 * Options Chain Builder — fetches, filters, and organizes the Nifty options chain.
 * Handles strike selection, DTE filtering, IV/Greeks computation.
 */

import { createLogger } from '../utils/logger.js';
import InstrumentCache from './instrument-cache.js';
import { getDTE, dteToYears } from '../utils/date-utils.js';
import { impliedVolatility, bsmDelta, bsmGamma, bsmTheta, bsmVega, roundToTick } from '../utils/math.js';
import config from '../../config/default.json' with { type: 'json' };
import strategyConfig from '../../config/strategies.json' with { type: 'json' };

const log = createLogger('OptionsChain');
const RISK_FREE_RATE = 0.065; // ~6.5% (India 10Y yield approx)

export class OptionsChainBuilder {
  constructor(kiteClient, marketData, { instruments = new InstrumentCache(kiteClient) } = {}) {
    this.instrumentCache = instruments;
    this.kite = kiteClient;
    this.marketData = marketData;
    this.chain = new Map(); // strike -> { CE: {...}, PE: {...} }
    this.instruments = []; // cached instrument list for current expiry
    this.currentExpiry = null;
    this.currentLotSize = config.instrument.lotSize;
  }

  async _nearestExpiryContracts() {
    try {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      const options = (await this.instrumentCache.getExchange('NFO')).filter(c =>
        c.name === 'NIFTY' && (c.instrument_type === 'CE' || c.instrument_type === 'PE') && c.expiry >= today);
      const nearest = options.reduce((min, c) => (!min || c.expiry < min ? c.expiry : min), null);
      return options.filter(c => c.expiry === nearest);
    } catch (e) {
      log.error('Contract list unavailable', { error: e.message });
      return [];
    }
  }

  /**
   * Build the options chain for the nearest weekly expiry.
   * Fetches instruments, filters relevant strikes, gets quotes, computes Greeks.
   * @param {number} [spotPrice] - override spot, otherwise from market data
   * @returns {Map} strike -> { CE, PE, strikeDistance, ... }
   */
  async buildChain(spotPrice = null) {
    const spot = spotPrice || this.marketData.data.niftySpot;
    if (!spot) {
      log.warn('No spot price available, skipping chain build');
      return this.chain;
    }

    // Contracts come from the exchange's own list. Guessing symbols breaks in holiday weeks,
    // when the expiry moves, and whenever NSE changes the lot size.
    const contracts = await this._nearestExpiryContracts();
    if (!contracts.length) {
      log.error('No NIFTY option contracts available, chain left empty');
      this.chain.clear();
      return this.chain;
    }
    const expiry = new Date(`${contracts[0].expiry}T10:00:00Z`); // 15:30 IST
    this.currentLotSize = contracts[0].lot_size;
    const dte = getDTE(expiry);
    const T = dteToYears(dte);

    log.info(`Building chain: Spot=${spot}, Expiry=${contracts[0].expiry}, DTE=${dte.toFixed(1)}, Lot=${this.currentLotSize}`);

    // ATM ± 20 strikes (50-point intervals)
    const atmStrike = Math.round(spot / 50) * 50;
    const instrumentsToQuote = [];
    const instrumentMap = new Map(); // symbol -> { strike, type, token }
    for (const c of contracts) {
      if (Math.abs(c.strike - atmStrike) > 20 * 50) continue;
      const symbol = `NFO:${c.tradingsymbol}`;
      instrumentsToQuote.push(symbol);
      instrumentMap.set(symbol, { strike: c.strike, type: c.instrument_type, token: c.instrument_token });
    }

    // Fetch quotes in batches of 200 (Kite limit ~500)
    const quotes = await this.marketData.fetchOptionQuotes(instrumentsToQuote);

    // Keep previous chain for OI Buildup detection
    const prevChain = new Map(this.chain);
    this.chain.clear();
    this.currentExpiry = expiry;

    for (const [symbol, quoteData] of quotes) {
      const meta = instrumentMap.get(symbol);
      if (!meta) continue;

      const { strike, type, token } = meta;
      if (!this.chain.has(strike)) {
        this.chain.set(strike, { strike, distance: strike - spot, distancePct: ((strike - spot) / spot * 100) });
      }

      const optionPrice = quoteData.ltp;
      if (optionPrice <= 0) {
        this.chain.get(strike)[type] = { symbol, price: 0, oi: quoteData.oi, volume: quoteData.volume };
        continue;
      }

      const prevOption = prevChain.get(strike)?.[type];
      let oiChange = 0;
      let priceChange = 0;
      let buildup = 'Neutral';

      if (prevOption) {
          oiChange = (quoteData.oi || 0) - (prevOption.oi || 0);
          priceChange = optionPrice - prevOption.price;
          
          if (priceChange > 0 && oiChange > 0) buildup = 'Long Buildup';
          else if (priceChange < 0 && oiChange > 0) buildup = 'Short Build';
          else if (priceChange < 0 && oiChange < 0) buildup = 'Long Unwinding';
          else if (priceChange > 0 && oiChange < 0) buildup = 'Short Covering';
      }

      // Compute IV and Greeks
      const iv = impliedVolatility(type, optionPrice, spot, strike, T, RISK_FREE_RATE);
      const delta = iv ? bsmDelta(type, spot, strike, T, RISK_FREE_RATE, iv) : null;
      const gamma = iv ? bsmGamma(spot, strike, T, RISK_FREE_RATE, iv) : null;
      const theta = iv ? bsmTheta(type, spot, strike, T, RISK_FREE_RATE, iv) : null;
      const vega = iv ? bsmVega(spot, strike, T, RISK_FREE_RATE, iv) : null;

      this.chain.get(strike)[type] = {
        symbol,
        instrument_token: token,
        price: optionPrice,
        bid: quoteData.bidPrice,
        ask: quoteData.askPrice,
        spread: quoteData.askPrice - quoteData.bidPrice,
        oi: quoteData.oi,
        volume: quoteData.volume,
        oiChange,
        buildup,
        iv: iv ? (iv * 100).toFixed(1) : null,
        delta: delta != null ? +delta.toFixed(3) : null,
        gamma: gamma != null ? +gamma.toFixed(5) : null,
        theta: theta != null ? +theta.toFixed(2) : null,
        vega: vega != null ? +vega.toFixed(2) : null,
        intrinsic: type === 'CE' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0),
        timeValue: optionPrice - (type === 'CE' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0)),
        moneyness: type === 'CE'
          ? (spot > strike ? 'ITM' : spot === strike ? 'ATM' : 'OTM')
          : (spot < strike ? 'ITM' : spot === strike ? 'ATM' : 'OTM'),
        dte: dte.toFixed(1),
        T
      };
    }

    log.info(`Chain built: ${this.chain.size} strikes, ATM=${atmStrike}`);
    return this.chain;
  }

  /**
   * Select the best strike for a directional trade.
   * @param {'CE'|'PE'} type - Call or Put
   * @param {object} [criteria] - override default selection criteria
   * @returns {object|null} best option contract data
   */
  selectStrike(type, criteria = {}) {
    const spot = this.marketData.data.niftySpot;
    if (!spot) return null;

    const {
      mode = 'OTM',      // 'ATM', 'OTM', 'ITM'
      otmOffset = 1,      // number of strikes OTM
      minOI = 50000,
      maxSpreadPct = 5,   // max bid-ask spread as % of price
    } = criteria;

    const atmStrike = Math.round(spot / 50) * 50;
    let targetStrike;

    if (mode === 'ATM') {
      targetStrike = atmStrike;
    } else if (mode === 'OTM') {
      targetStrike = type === 'CE'
        ? atmStrike + otmOffset * 50
        : atmStrike - otmOffset * 50;
    } else { // ITM
      targetStrike = type === 'CE'
        ? atmStrike - otmOffset * 50
        : atmStrike + otmOffset * 50;
    }

    // Search for the best available strike near target
    const candidates = [];
    for (const [strike, data] of this.chain) {
      const opt = data[type];
      if (!opt || opt.price <= 0) continue;

      const spreadPct = opt.price > 0 ? (opt.spread / opt.price * 100) : 100;
      if (spreadPct > maxSpreadPct) continue;

      candidates.push({
        ...opt,
        strike,
        distanceFromTarget: Math.abs(strike - targetStrike),
        distanceFromATM: Math.abs(strike - atmStrike),
        spreadPct
      });
    }

    if (candidates.length === 0) {
      log.warn(`No suitable ${type} strike found near ${targetStrike}`);
      return null;
    }

    // Sort by distance from target, then by OI (liquidity)
    candidates.sort((a, b) => {
      if (a.distanceFromTarget !== b.distanceFromTarget) {
        return a.distanceFromTarget - b.distanceFromTarget;
      }
      return (b.oi || 0) - (a.oi || 0);
    });

    const best = candidates[0];
    log.info(`Selected ${type}: Strike=${best.strike}, Price=${best.price}, IV=${best.iv}%, Delta=${best.delta}`);
    return best;
  }

  /** Get the full chain as a sorted array */
  getChainArray() {
    return Array.from(this.chain.values())
      .sort((a, b) => a.strike - b.strike);
  }

  /** Get ATM IV for calls and puts */
  getATMIV() {
    const spot = this.marketData.data.niftySpot;
    if (!spot) return null;
    const atmStrike = Math.round(spot / 50) * 50;
    const data = this.chain.get(atmStrike);
    if (!data) return null;
    return {
      callIV: data.CE?.iv ? parseFloat(data.CE.iv) : null,
      putIV: data.PE?.iv ? parseFloat(data.PE.iv) : null,
      avgIV: data.CE?.iv && data.PE?.iv
        ? (parseFloat(data.CE.iv) + parseFloat(data.PE.iv)) / 2
        : null
    };
  }

  /** Calculate Put-Call Ratio across the tracked chain strikes */
  getPCR() {
    let totalCE = 0;
    let totalPE = 0;
    for (const [_, data] of this.chain) {
      totalCE += (data.CE?.oi || 0);
      totalPE += (data.PE?.oi || 0);
    }
    if (totalCE === 0) return 1;
    return totalPE / totalCE;
  }

  /** Get total options volume across all strikes */
  getTotalVolume() {
    let totalVolume = 0;
    let ceVolume = 0;
    let peVolume = 0;
    for (const [_, data] of this.chain) {
      ceVolume += (data.CE?.volume || 0);
      peVolume += (data.PE?.volume || 0);
    }
    totalVolume = ceVolume + peVolume;
    return { total: totalVolume, ce: ceVolume, pe: peVolume };
  }

  /** Get volume-weighted average price for options */
  getVWAP() {
    const volData = this.getTotalVolume();
    if (volData.total === 0) return null;
    
    // Calculate weighted prices from strikes
    let totalWeightedPrice = 0;
    let count = 0;
    for (const [strike, data] of this.chain) {
      const strikeVol = (data.CE?.volume || 0) + (data.PE?.volume || 0);
      if (strikeVol > 0) {
        const cePrice = data.CE?.price || 0;
        const pePrice = data.PE?.price || 0;
        totalWeightedPrice += (cePrice + pePrice) * strikeVol / 2;
        count += strikeVol;
      }
    }
    return count > 0 ? totalWeightedPrice / count : null;
  }

  /** Calculate the Max Pain Strike */
  getMaxPain() {
    if (this.chain.size === 0) return null;
    let minPain = Infinity;
    let maxPainStrike = null;

    // Check intrinsic loss for Seller at every evaluated strike
    for (const [evalStrike, _] of this.chain) {
      let painAtStrike = 0;

      for (const [actStrike, data] of this.chain) {
          // CE Buyer intrinsic value (loss to CE seller)
          if (data.CE?.oi) {
             const intrinsicCE = Math.max(0, evalStrike - actStrike);
             painAtStrike += intrinsicCE * data.CE.oi;
          }
          // PE Buyer intrinsic value (loss to PE seller)
          if (data.PE?.oi) {
             const intrinsicPE = Math.max(0, actStrike - evalStrike);
             painAtStrike += intrinsicPE * data.PE.oi;
          }
      }

      if (painAtStrike < minPain) {
          minPain = painAtStrike;
          maxPainStrike = evalStrike;
      }
    }
    return maxPainStrike;
  }

  /** Identify major support and resistance zones from OI clusters */
  getSupportResistance() {
    const arr = this.getChainArray();
    if (arr.length === 0) return null;

    const resistance = arr
      .map(s => ({ strike: s.strike, oi: s.CE?.oi || 0 }))
      .sort((a, b) => b.oi - a.oi)
      .slice(0, 3);

    const support = arr
      .map(s => ({ strike: s.strike, oi: s.PE?.oi || 0 }))
      .sort((a, b) => b.oi - a.oi)
      .slice(0, 3);

    return {
      resistance: resistance[0], // Main wall
      support: support[0],       // Main floor
      resistanceZones: resistance,
      supportZones: support
    };
  }
}

export default OptionsChainBuilder;
