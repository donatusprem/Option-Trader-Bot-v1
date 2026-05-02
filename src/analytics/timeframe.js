/**
 * Multi-timeframe candle resampler — aligns to NIFTY's 09:15 IST market open.
 *
 * The existing TechnicalIndicators.resample() chunks N consecutive bars without
 * regard to the wall clock. That produces "5-minute candles" that span across
 * days or start at random times like 09:17–09:22 — invalid for SMC analysis.
 *
 * This builds candles aligned to the market session:
 *   m5  → buckets [09:15, 09:20), [09:20, 09:25), ...
 *   m15 → buckets [09:15, 09:30), [09:30, 09:45), ...
 *
 * One bucket per (date × bucket-index) so a bar never crosses midnight.
 */

const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST

/**
 * @param {Array<{date,open,high,low,close,volume}>} candles1m  — source 1-min candles
 * @param {number} factorMinutes  — target timeframe (5, 15, etc.)
 * @returns {Array} resampled candles, sorted ascending by time
 */
export function resampleTo(candles1m, factorMinutes) {
  if (!candles1m || candles1m.length === 0) return [];
  if (factorMinutes <= 1) return candles1m.slice();

  const buckets = new Map();

  for (const c of candles1m) {
    const d = c.date instanceof Date ? c.date : new Date(c.date);
    // Use UTC methods because the historical dataset encodes IST times as UTC (e.g. 09:15:00Z)
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    const offsetFromOpen = minutes - MARKET_OPEN_MIN;

    // Skip pre-market bars; they don't fit the session-aligned grid
    if (offsetFromOpen < 0) continue;

    const bucketIdx = Math.floor(offsetFromOpen / factorMinutes);
    // Sortable key: ISO date + zero-padded bucket index
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}#${String(bucketIdx).padStart(4, '0')}`;

    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(c);
  }

  const sortedKeys = [...buckets.keys()].sort();
  const out = [];

  for (const key of sortedKeys) {
    const bucket = buckets.get(key);
    if (bucket.length === 0) continue;
    bucket.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    out.push({
      date: bucket[0].date,
      open: bucket[0].open,
      high: Math.max(...bucket.map(c => c.high)),
      low: Math.min(...bucket.map(c => c.low)),
      close: bucket[bucket.length - 1].close,
      volume: bucket.reduce((s, c) => s + (c.volume || 0), 0),
    });
  }

  return out;
}

/**
 * Build the full multi-TF view from 1-minute candles.
 * Single source of truth for downstream analysis.
 *
 * @param {Array} candles1m
 * @returns {{ m1, m5, m15 }}
 */
export function buildTimeframeView(candles1m) {
  return {
    m1: candles1m,
    m5: resampleTo(candles1m, 5),
    m15: resampleTo(candles1m, 15),
  };
}

export default { resampleTo, buildTimeframeView };
