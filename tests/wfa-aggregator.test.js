import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateMinutesToFiveMin } from '../src/analytics/wfa/aggregator.js';

const minute = (dateStr, o, h, l, c, v = 100) => ({ date: dateStr, open: o, high: h, low: l, close: c, volume: v });

test('aggregates 5 consecutive 1m candles into one 5m candle', () => {
  const m = [
    minute('2026-01-27T09:15:00+0530', 100, 105, 99, 102),
    minute('2026-01-27T09:16:00+0530', 102, 106, 101, 104),
    minute('2026-01-27T09:17:00+0530', 104, 107, 103, 105),
    minute('2026-01-27T09:18:00+0530', 105, 108, 104, 107),
    minute('2026-01-27T09:19:00+0530', 107, 110, 106, 109),
  ];
  const out = aggregateMinutesToFiveMin(m);
  assert.equal(out.length, 1);
  assert.equal(out[0].open, 100);            // first 1m open
  assert.equal(out[0].high, 110);            // max of highs
  assert.equal(out[0].low, 99);              // min of lows
  assert.equal(out[0].close, 109);           // last 1m close
  assert.equal(out[0].volume, 500);          // sum of volumes
  assert.equal(out[0].date, '2026-01-27T09:15:00+0530');  // bucket-start timestamp
});

test('aggregates many minutes into multiple 5m buckets', () => {
  const m = [];
  for (let i = 0; i < 15; i++) {
    const mins = String(15 + i).padStart(2, '0');
    m.push(minute(`2026-01-27T09:${mins}:00+0530`, i, i + 1, i - 1, i));
  }
  const out = aggregateMinutesToFiveMin(m);
  assert.equal(out.length, 3);
  // bucket boundaries are :15, :20, :25
  assert.equal(out[0].date.endsWith('09:15:00+0530'), true);
  assert.equal(out[1].date.endsWith('09:20:00+0530'), true);
  assert.equal(out[2].date.endsWith('09:25:00+0530'), true);
});

test('handles partial buckets at end of session (4 minutes left over)', () => {
  const m = [];
  for (let i = 0; i < 9; i++) {
    const mins = String(15 + i).padStart(2, '0');
    m.push(minute(`2026-01-27T09:${mins}:00+0530`, 100, 100, 100, 100));
  }
  const out = aggregateMinutesToFiveMin(m);
  // 5 minutes = 1 complete bucket; 4 left over = 1 incomplete bucket (still emitted)
  assert.equal(out.length, 2);
});

test('skips minute candles that arent in any 5m bucket if bucketing fails', () => {
  // Note: real NSE 1m candles always start at :15 with 5-min alignment.
  // This test verifies bucketing key by minute floor.
  const m = [
    minute('2026-01-27T09:17:00+0530', 100, 100, 100, 100), // belongs to 09:15 bucket
    minute('2026-01-27T09:22:00+0530', 200, 200, 200, 200), // belongs to 09:20 bucket
  ];
  const out = aggregateMinutesToFiveMin(m);
  assert.equal(out.length, 2);
  assert.equal(out[0].date.endsWith('09:15:00+0530'), true);
  assert.equal(out[1].date.endsWith('09:20:00+0530'), true);
});

test('empty input returns empty array', () => {
  assert.deepEqual(aggregateMinutesToFiveMin([]), []);
});

test('preserves chronological order', () => {
  const m = [
    minute('2026-01-27T09:25:00+0530', 100, 100, 100, 100),
    minute('2026-01-27T09:15:00+0530', 50, 50, 50, 50),
    minute('2026-01-27T09:20:00+0530', 75, 75, 75, 75),
  ];
  const out = aggregateMinutesToFiveMin(m);
  // input was unsorted; output must be sorted ascending by bucket time
  assert.equal(out.length, 3);
  assert.ok(out[0].date < out[1].date);
  assert.ok(out[1].date < out[2].date);
});
