/**
 * Options Chain Builder — fetches, filters, and organizes the Nifty options chain.
 * Handles strike selection, DTE filtering, IV/Greeks computation.
 */

import { createLogger } from '../utils/logger.js';
import { getNextWeeklyExpiry, getDTE, dteToYears, getNiftyExpiryPrefix } from '../utils/date-utils.js';
import { impliedVolatility, bsmDelta, bsmGamma, bsmTheta, bsmVega, roundToTick } from '../utils/math.js';
import config from '../../config/default.json' with { type: 'json' };
import strategyConfig from '../../config/strategies.json' with { type: 'json' };

const log = createLogger('OptionsChain');
const RISK_FREE_RATE = 0.065; // ~6.5% (India 10Y yield approx)

export class OptionsChainBuilder {
  constructor(kiteClient, marketData) {
    this.kite = kiteClient;
    this.marketData = marketData;
    this.chain = new Map(); // strike -> { CE: {...}, PE: {...} }
    this.instruments = []; // cached instrument list for current expiry
    this.currentExpiry = null;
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

    const expiry = getNextWeeklyExpiry();
    const dte = getDTE(expiry);
    const T = dteToYears(dte);
    const prefix = getNiftyExpiryPrefix(expiry);

    log.info(`Building chain: Spot=${spot}, Expiry=${expiry.toISOString().split('T')[0]}, DTE=${dte.toFixed(1)}, Prefix=${prefix}`);

    // Define strike range: ATM ± 10 strikes (50-point intervals)
    const atmStrike = Math.round(spot / 50) * 50;
    const strikeRange = 10;
    const strikes = [];
    for (let i = -strikeRange; i <= strikeRange; i++) {
      strikes.push(atmStrike + i * 50);
    }

    // Build instrument symbols to quote
    const instrumentsToQuote = [];
    const instrumentMap = new Map(); // symbol -> { strike, type }

    for (const strike of strikes) {
      const ceSymbol = `NFO:${prefix}${strike}CE`;
      const peSymbol = `NFO:${prefix}${strike}PE`;
      instrumentsToQuote.push(ceSymbol, peSymbol);
      instrumentMap.set(ceSymbol, { strike, type: 'CE' });
      instrumentMap.set(peSymbol, { strike, type: 'PE' });
    }

    // Fetch quotes in batches of 200 (Kite limit ~500)
    const quotes = await this.marketData.fetchOptionQuotes(instrumentsToQuote);

    // Build the chain with Greeks
    this.chain.clear();
    this.currentExpiry = expiry;

    for (const [symbol, quoteData] of quotes) {
      const meta = instrumentMap.get(symbol);
      if (!meta) continue;

      const { strike, type } = meta;
      if (!this.chain.has(strike)) {
        this.chain.set(strike, { strike, distance: strike - spot, distancePct: ((strike - spot) / spot * 100) });
      }

      const optionPrice = quoteData.ltp;
      if (optionPrice <= 0) {
        this.chain.get(strike)[type] = { symbol, price: 0, oi: quoteData.oi, volume: quoteData.volume };
        continue;
      }

      // Compute IV and Greeks
      const iv = impliedVolatility(type, optionPrice, spot, strike, T, RISK_FREE_RATE);
      const delta = iv ? bsmDelta(type, spot, strike, T, RISK_FREE_RATE, iv) : null;
      const gamma = iv ? bsmGamma(spot, strike, T, RISK_FREE_RATE, iv) : null;
      const theta = iv ? bsmTheta(type, spot, strike, T, RISK_FREE_RATE, iv) : null;
      const vega = iv ? bsmVega(spot, strike, T, RISK_FREE_RATE, iv) : null;

      this.chain.get(strike)[type] = {
        symbol,
        price: optionPrice,
        bid: quoteData.bidPrice,
        ask: quoteData.askPrice,
        spread: quoteData.askPrice - quoteData.bidPrice,
        oi: quoteData.oi,
        volume: quoteData.volume,
        iv: iv ? (iv * 100).toFixed(1) : null,
        delta: delta?.toFixed(3),
        gamma: gamma?.toFixed(5),
        theta: theta?.toFixed(2),
        vega: vega?.toFixed(2),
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
}

export default OptionsChainBuilder;
