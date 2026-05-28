/**
 * Stateful SMC Engine — processes 1m or 5m candles incrementally.
 * Optimized for O(N) backtesting.
 */
export class SMCEngineIncremental {
  constructor(config = {}) {
    this.swingLength = config.swingLength || 5;
    this.fvgMinSize = config.fvgMinSize || 5;
    
    this.candles = [];
    this.swings = { highs: [], lows: [] };
    this.fvgs = { bullish: [], bearish: [] };
    this.orderBlocks = { bullish: [], bearish: [] };
    this.breakerBlocks = { bullish: [], bearish: [] };
    this.trend = 'NEUTRAL';
    this.lastBOS = null;
    this.lastCHoCH = null;
    this.sweeps = [];
    
    this.maxHistory = Math.max(500, this.swingLength * 10);
  }

  /**
   * Add a single candle and update internal state.
   * @param {Object} candle
   */
  addCandle(candle) {
    this.candles.push(candle);
    if (this.candles.length > this.maxHistory) {
      this.candles.shift();
      // Adjust swing indices if necessary, or just use absolute time
    }

    const i = this.candles.length - 1 - this.swingLength;
    if (i >= this.swingLength) {
      this._checkSwingAt(i);
    }

    this._analyzeStructure();
    this._detectFVGs();
    this._detectSweeps();
    
    return this.getState();
  }

  _checkSwingAt(i) {
    const currentHigh = this.candles[i].high;
    const currentLow = this.candles[i].low;
    let isHigh = true;
    let isLow = true;

    for (let j = i - this.swingLength; j <= i + this.swingLength; j++) {
      if (i === j) continue;
      if (this.candles[j].high > currentHigh) isHigh = false;
      if (this.candles[j].low < currentLow) isLow = false;
    }

    if (isHigh) {
      this.swings.highs.push({ index: i, price: currentHigh, time: this.candles[i].date });
    }
    if (isLow) {
      this.swings.lows.push({ index: i, price: currentLow, time: this.candles[i].date });
    }

    // Limit swing history
    if (this.swings.highs.length > 50) this.swings.highs.shift();
    if (this.swings.lows.length > 50) this.swings.lows.shift();
  }

  _analyzeStructure() {
    if (this.swings.highs.length < 2 || this.swings.lows.length < 2) return;

    const lastCandle = this.candles[this.candles.length - 1];
    const recentHighs = this.swings.highs.slice(-3);
    const recentLows = this.swings.lows.slice(-3);

    // Trend Detection
    if (recentHighs[recentHighs.length-1].price > recentHighs[recentHighs.length-2].price &&
        recentLows[recentLows.length-1].price > recentLows[recentLows.length-2].price) {
      this.trend = 'UPTREND';
    } else if (recentHighs[recentHighs.length-1].price < recentHighs[recentHighs.length-2].price &&
               recentLows[recentLows.length-1].price < recentLows[recentLows.length-2].price) {
      this.trend = 'DOWNTREND';
    }

    // BOS/CHoCH
    if (this.trend === 'UPTREND') {
       const lastHigh = recentHighs[recentHighs.length-1];
       if (lastCandle.close > lastHigh.price) {
         this.lastBOS = { type: 'BOS_BULLISH', price: lastHigh.price, time: lastCandle.date };
       }
       const lastLow = recentLows[recentLows.length-1];
       if (lastCandle.close < lastLow.price) {
         this.lastCHoCH = { type: 'CHOCH_BEARISH', price: lastLow.price, time: lastCandle.date };
         this.trend = 'DOWNTREND';
       }
    } else if (this.trend === 'DOWNTREND') {
       const lastLow = recentLows[recentLows.length-1];
       if (lastCandle.close < lastLow.price) {
         this.lastBOS = { type: 'BOS_BEARISH', price: lastLow.price, time: lastCandle.date };
       }
       const lastHigh = recentHighs[recentHighs.length-1];
       if (lastCandle.close > lastHigh.price) {
         this.lastCHoCH = { type: 'CHOCH_BULLISH', price: lastHigh.price, time: lastCandle.date };
         this.trend = 'UPTREND';
       }
    }
  }

  _getVolAverage(candles, length = 20) {
    if (candles.length < length) return 0;
    let sum = 0;
    for (let i = candles.length - 1; i >= candles.length - length; i--) {
      sum += candles[i].volume || 0;
    }
    return sum / length;
  }

  _detectFVGs() {
    if (this.candles.length < 3) return;
    const i = this.candles.length - 1;
    const c1 = this.candles[i - 2];
    const c2 = this.candles[i - 1];
    const c3 = this.candles[i];

    // Bullish FVG
    if (c3.low > c1.high && (c3.low - c1.high) >= this.fvgMinSize) {
      this.fvgs.bullish.push({ top: c3.low, bottom: c1.high, time: c2.date, mitigated: false });
      
      // Create Bullish OB by searching backwards up to 10 candles before the FVG (c2 is the gap candle)
      const fvgIndex = this.candles.length - 2;
      for (let j = fvgIndex - 1; j >= Math.max(0, fvgIndex - 10); j--) {
        const c = this.candles[j];
        if (c.close < c.open) { // Down candle
          this.orderBlocks.bullish.push({ top: c.high, bottom: c.low, time: c.date, mitigated: false });
          break;
        }
      }
    }

    // Bearish FVG
    if (c3.high < c1.low && (c1.low - c3.high) >= this.fvgMinSize) {
      this.fvgs.bearish.push({ top: c1.low, bottom: c3.high, time: c2.date, mitigated: false });
      
      // Create Bearish OB by searching backwards up to 10 candles before the FVG
      const fvgIndex = this.candles.length - 2;
      for (let j = fvgIndex - 1; j >= Math.max(0, fvgIndex - 10); j--) {
        const c = this.candles[j];
        if (c.close > c.open) { // Up candle
          this.orderBlocks.bearish.push({ top: c.high, bottom: c.low, time: c.date, mitigated: false });
          break;
        }
      }
    }

    // 1. Check FVG mitigation using Consequent Encroachment (50% midpoint close-past)
    this.fvgs.bullish.forEach(f => {
      if (!f.mitigated) {
        const midpoint = (f.top + f.bottom) / 2;
        if (c3.close < midpoint) f.mitigated = true;
      }
    });
    this.fvgs.bearish.forEach(f => {
      if (!f.mitigated) {
        const midpoint = (f.top + f.bottom) / 2;
        if (c3.close > midpoint) f.mitigated = true;
      }
    });

    // 2. Check OB mitigation and Breaker Block conversion
    this.orderBlocks.bullish.forEach(ob => {
      if (!ob.mitigated && c3.low < ob.bottom) {
        ob.mitigated = true;
        // Flip to Bearish Breaker Block
        this.breakerBlocks.bearish.push({
          top: ob.top,
          bottom: ob.bottom,
          time: ob.time,
          brokenAt: c3.date,
          mitigated: false
        });
      }
    });
    this.orderBlocks.bearish.forEach(ob => {
      if (!ob.mitigated && c3.high > ob.top) {
        ob.mitigated = true;
        // Flip to Bullish Breaker Block
        this.breakerBlocks.bullish.push({
          top: ob.top,
          bottom: ob.bottom,
          time: ob.time,
          brokenAt: c3.date,
          mitigated: false
        });
      }
    });

    // 3. Check Breaker Block mitigation (fully traded back through in opposite direction, gating same-candle breakout)
    this.breakerBlocks.bullish.forEach(b => {
      if (!b.mitigated && c3.date !== b.brokenAt && c3.low < b.bottom) b.mitigated = true;
    });
    this.breakerBlocks.bearish.forEach(b => {
      if (!b.mitigated && c3.date !== b.brokenAt && c3.high > b.top) b.mitigated = true;
    });

    // Cleanup history
    if (this.fvgs.bullish.length > 20) this.fvgs.bullish = this.fvgs.bullish.filter(f => !f.mitigated || Date.now() - new Date(f.time) < 3600000);
    if (this.fvgs.bearish.length > 20) this.fvgs.bearish = this.fvgs.bearish.filter(f => !f.mitigated || Date.now() - new Date(f.time) < 3600000);
  }

  _detectSweeps() {
    this.sweeps = []; // Reset sweeps at the very start to avoid phantom sweeps persisting on low volume
    if (this.candles.length < 20) return;
    const lastCandle = this.candles[this.candles.length - 1];
    
    // Volume Confirmation: sweep candle volume must be >= 1.5x of 20-bar average
    const avgVol = this._getVolAverage(this.candles, 20);
    const volumeConfirmed = avgVol > 0 ? (lastCandle.volume >= avgVol * 1.5) : true;
    if (!volumeConfirmed) return;

    const recentHighs = this.swings.highs.slice(-5);
    const recentLows = this.swings.lows.slice(-5);

    for (const low of recentLows) {
      if (lastCandle.low < low.price && lastCandle.close > low.price) {
        this.sweeps.push({ type: 'BULL', sweptLevel: low.price, time: lastCandle.date });
      }
    }
    for (const high of recentHighs) {
      if (lastCandle.high > high.price && lastCandle.close < high.price) {
        this.sweeps.push({ type: 'BEAR', sweptLevel: high.price, time: lastCandle.date });
      }
    }
  }

  getState() {
    return {
      trend: this.trend,
      lastBOS: this.lastBOS,
      lastCHoCH: this.lastCHoCH,
      sweeps: this.sweeps,
      fvgs: {
        bullish: this.fvgs.bullish.filter(f => !f.mitigated),
        bearish: this.fvgs.bearish.filter(f => !f.mitigated)
      },
      orderBlocks: {
        bullish: this.orderBlocks.bullish.filter(ob => !ob.mitigated),
        bearish: this.orderBlocks.bearish.filter(ob => !ob.mitigated)
      },
      breakerBlocks: {
        bullish: this.breakerBlocks.bullish.filter(b => !b.mitigated),
        bearish: this.breakerBlocks.bearish.filter(b => !b.mitigated)
      }
    };
  }
}

export default SMCEngineIncremental;
