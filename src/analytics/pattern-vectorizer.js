/**
 * Pattern Vectorizer — Converts market state into 12D vectors.
 */
export class PatternVectorizer {
  /**
   * Vectorize a market state.
   * 
   * @param {Object} view - TimeframeView (m1, m5, m15)
   * @param {Object} structure - SMC structure
   * @param {Object} extras - { vix, fii, dte, etc }
   * @returns {number[]} 12-dimensional vector
   */
  static vectorize(view, structure, extras = {}) {
    const m1 = view.m1 || [];
    const m5 = view.m5 || [];
    const last1m = m1[m1.length - 1] || {};
    const last5m = m5[m5.length - 1] || {};
    
    const spot = last1m.close || 0;
    const { htf = {}, mtf = {}, ltf = {} } = structure;
    const { vix = 15, fii = 'Neutral', dte = 4 } = extras;

    const vector = [];

    // 1. RSI (1m)
    vector.push((last1m.rsi || 50) / 100);

    // 2. MACD Histogram (1m normalized by ATR)
    const atr = last1m.atr || 10;
    const macdHist = last1m.macd?.histogram || 0;
    vector.push(Math.tanh(macdHist / (atr || 1)));

    // 3. VWAP Distance (Normalized %)
    const vwap = last1m.vwap || spot;
    const vwapDist = spot ? (spot - vwap) / spot : 0;
    vector.push(Math.tanh(vwapDist * 100)); 

    // 4. EMA 9/21 Spread (Normalized %)
    const ema9 = last1m.ema9 || spot;
    const ema21 = last1m.ema21 || spot;
    const emaSpread = spot ? (ema9 - ema21) / spot : 0;
    vector.push(Math.tanh(emaSpread * 100));

    // 5. ATR Ratio (Relative Momentum)
    // Assume baseline ATR is 1.0 (mean)
    vector.push(Math.min(atr / 15, 3)); 

    // 6. FII Sentiment (-1 to 1)
    const fiiMap = { 'Strong Bullish': 1, 'Bullish': 0.5, 'Neutral': 0, 'Bearish': -0.5, 'Strong Bearish': -1 };
    vector.push(fiiMap[fii] || 0);

    // 7. FVG Density (Count in mtf)
    const fvgCount = (mtf.fvgs || []).length;
    vector.push(Math.min(fvgCount / 5, 1));

    // 8. Order Block Intensity
    const obCount = (mtf.orderBlocks || []).length;
    vector.push(Math.min(obCount / 5, 1));

    // 9. Sweep Type (Bullish=+1, Bearish=-1, None=0)
    const lastSweep = mtf.sweeps?.[0];
    vector.push(lastSweep ? (lastSweep.type === 'BULL' ? 1 : -1) : 0);

    // 10. Trigger Strength (Body Pct)
    const bodyPct = ltf.trigger?.bodyPct || 0.5;
    vector.push(bodyPct);

    // 11. India VIX (Normalized 0-1 based on 10-40 range)
    vector.push(Math.max(0, Math.min(1, (vix - 10) / 30)));

    // 12. DTE (Time decay pressure)
    vector.push(Math.min(dte / 7, 1));

    return vector;
  }
}

export default PatternVectorizer;
