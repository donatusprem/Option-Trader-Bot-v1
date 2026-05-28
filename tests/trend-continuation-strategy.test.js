import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DirectionalStrategy } from '../src/strategies/directional.js';

// ── Mocks ───────────────────────────────────────────────────────────────
const mockOptionsChain = {
  currentExpiry: '2026-05-26',
  currentLotSize: 75,
  selectStrike(optionType, criteria) {
    return {
      symbol: `NIFTY26MAY25000${optionType === 'CE' ? 'CE' : 'PE'}`,
      strike: 25000,
      price: 100,
      delta: optionType === 'CE' ? 0.6 : -0.6,
      iv: 0.15
    };
  },
  getPCR() { return 1.0; },
  getMaxPain() { return 25000; }
};

const mockMarketData = {
  data: {
    niftySpot: 25000,
    indiaVIX: 15,
    timestamp: Date.now()
  }
};

const testCfg = {
  trendContinuationMode: true,
  trendContinuation: {
    atrMult: 1.5,
    rrTarget: 2.0
  },
  strikeSelection: {
    mode: 'ITM',
    preferredDelta: 0.6
  },
  exitRules: {
    targetProfitPct: 40,
    trailingStopPct: 10,
    trailingActivationPct: 20,
    maxPremiumLossPct: 30
  },
  indicators: {
    atr: { period: 14 }
  }
};

function generateMockCandles(length = 100, priceStart = 25000, step = 0) {
  const candles = [];
  // Use a fixed start date aligned to the market open: 09:15 UTC (May 25, 2026)
  const startDate = new Date(Date.UTC(2026, 4, 25, 9, 15));
  for (let i = 0; i < length; i++) {
    const currentPrice = priceStart + i * step;
    const date = new Date(startDate.getTime() + i * 60 * 1000);
    candles.push({
      date: date.toISOString(),
      open: currentPrice,
      high: currentPrice + 5,
      low: currentPrice - 5,
      close: currentPrice,
      volume: 1000
    });
  }
  return candles;
}

// ── Tests ────────────────────────────────────────────────────────────────
describe('Trend-Continuation Strategy in DirectionalStrategy', () => {
  test('Instantiates strategy and handles trendContinuationMode flag', () => {
    const strategy = new DirectionalStrategy(mockOptionsChain, mockMarketData, testCfg);
    assert.equal(strategy.cfg.trendContinuationMode, true);
  });

  test('Remains NEUTRAL in a RANGE regime', async () => {
    const strategy = new DirectionalStrategy(mockOptionsChain, mockMarketData, testCfg);
    const candles = generateMockCandles(100, 25000, 0); // Flat price
    const regime = { regime: 'RANGE', confidence: 80 };
    
    const rec = await strategy.evaluate(candles, regime);
    assert.equal(rec, null, 'Expected no trade in RANGE regime');
    assert.equal(strategy.getLastSignal().direction, 'NEUTRAL');
  });

  test('Fires BUY_PUT (Short PE) on VWAP loss in TREND_DOWN regime', async () => {
    const strategy = new DirectionalStrategy(mockOptionsChain, mockMarketData, testCfg);
    
    // We generate price starting above VWAP, then closing below VWAP
    // For simpler mocking, we can stub VWAPEngine.calculate or construct precise candles
    // Candles: 80 flat close at 25000, candle 81 at 25000, last candle 82 drops to 24900
    const candles = generateMockCandles(100, 25000, 0);
    // Mutate candles at the end to simulate VWAP crossing
    // Let's set previous bar close at 25100 (high), VWAP is ~25000.
    // Spot is 24800 (crossed below VWAP of 25000)
    for (let i = 0; i < 98; i++) {
      candles[i].close = 25000;
      candles[i].high = 25005;
      candles[i].low = 24995;
    }
    // Previous close above VWAP
    candles[98].close = 25050; 
    candles[98].high = 25060;
    candles[98].low = 25040;
    
    // Last candle crosses below
    candles[99].close = 24950;
    candles[99].high = 24960;
    candles[99].low = 24940;

    mockMarketData.data.niftySpot = 24950;
    mockMarketData.data.timestamp = new Date(Date.UTC(2026, 4, 25, 9, 15 + 99)).getTime();

    const regime = { regime: 'TRENDING_DOWN', confidence: 90 };
    const rec = await strategy.evaluate(candles, regime);

    assert.ok(rec, 'Expected a trade recommendation');
    assert.equal(rec.action, 'BUY');
    assert.equal(rec.optionType, 'PE');
    assert.equal(rec.direction, 'BUY_PUT');
    assert.ok(rec.stopLoss < rec.premium, 'Premium SL translated correctly');
    assert.ok(rec.target > rec.premium, 'Premium Target is positive');
  });

  test('Fires BUY_CALL (Long CE) on VWAP gain in TREND_UP regime', async () => {
    const strategy = new DirectionalStrategy(mockOptionsChain, mockMarketData, testCfg);
    
    const candles = generateMockCandles(100, 25000, 0);
    for (let i = 0; i < 98; i++) {
      candles[i].close = 25000;
      candles[i].high = 25005;
      candles[i].low = 24995;
    }
    // Previous close below VWAP
    candles[98].close = 24950;
    candles[98].high = 24960;
    candles[98].low = 24940;

    // Last candle crosses above
    candles[99].close = 25050; // Spot > VWAP
    candles[99].high = 25060;
    candles[99].low = 25040;

    mockMarketData.data.niftySpot = 25050;
    mockMarketData.data.timestamp = new Date(Date.UTC(2026, 4, 25, 9, 15 + 99)).getTime();

    const regime = { regime: 'TRENDING_UP', confidence: 90 };
    const rec = await strategy.evaluate(candles, regime);

    assert.ok(rec, 'Expected a trade recommendation');
    assert.equal(rec.action, 'BUY');
    assert.equal(rec.optionType, 'CE');
    assert.equal(rec.direction, 'BUY_CALL');
    assert.ok(rec.stopLoss < rec.premium, 'Premium SL below entry premium');
    assert.ok(rec.target > rec.premium, 'Premium target above entry premium');
  });
});
