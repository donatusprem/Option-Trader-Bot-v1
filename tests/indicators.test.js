import test from 'node:test';
import assert from 'node:assert/strict';
import TechnicalIndicators from '../src/analytics/indicators.js';

function makeCandles(count = 80) {
  const candles = [];
  let price = 24000;

  for (let i = 0; i < count; i++) {
    const open = price;
    price += i % 5 === 0 ? -8 : 12;
    const close = price;
    candles.push({
      date: new Date(Date.UTC(2026, 0, 1, 9, 15 + i * 5)).toISOString(),
      open,
      high: Math.max(open, close) + 15,
      low: Math.min(open, close) - 15,
      close,
      volume: 100000 + i * 1000
    });
  }

  return candles;
}

test('computeAll returns core indicators for sufficient candles', () => {
  const result = TechnicalIndicators.computeAll(makeCandles(), {
    rsi: { period: 14 },
    macd: { fast: 12, slow: 26, signal: 9 },
    bollinger: { period: 20, stdDev: 2 },
    ema: { fast: 9, medium: 21, slow: 50 },
    atr: { period: 14 },
    adx: { period: 14, threshold: 22 },
    supertrend: { period: 10, multiplier: 3 },
    vwap: { enabled: true }
  });

  assert.ok(result);
  assert.ok(Number.isFinite(result.rsi));
  assert.ok(Number.isFinite(result.ema.fast));
  assert.ok(Number.isFinite(result.atr));
  assert.ok(Number.isFinite(result.adx));
  assert.ok(result.supertrend.trend === 'UP' || result.supertrend.trend === 'DOWN');
  assert.ok(Number.isFinite(result.vwap.vwap));
});

test('resample aggregates candle windows', () => {
  const resampled = TechnicalIndicators.resample(makeCandles(30), 15);

  assert.equal(resampled.length, 2);
  assert.ok(resampled[0].high >= resampled[0].open);
  assert.ok(resampled[0].volume > 0);
});
