/**
 * WFA Aggregator — 1-minute to 5-minute candle aggregation with
 * session-aligned bucketing (09:15 IST market open).
 *
 * Used by the Walk-Forward Analysis pipeline and build-5m-bank script
 * to produce clean 5-min candle data from raw 1-min historical exports.
 *
 * Bucket logic: minute-of-day floor to nearest 5-min aligned to 09:15.
 *   09:15–09:19 → bucket key "09:15"
 *   09:20–09:24 → bucket key "09:20"
 *   etc.
 */

const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST

/**
 * Aggregate 1-minute candles into session-aligned 5-minute candles.
 *
 * @param {Array<{date, open, high, low, close, volume}>} minuteCandles
 * @returns {Array} 5-minute OHLCV candles sorted ascending by time
 */
export function aggregateMinutesToFiveMin(minuteCandles) {
  if (!minuteCandles || minuteCandles.length === 0) return [];

  const buckets = new Map();

  for (const c of minuteCandles) {
    // Parse date string directly to preserve declared timezone (avoids local-TZ shift
    // from Date.getHours() when the runtime TZ differs from IST).
    const origStr = typeof c.date === 'string' ? c.date : c.date.toISOString();
    const tsMatch = origStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?([+-]\d{4}|[+-]\d{2}:\d{2}|Z)?/);

    let yyyy, mm, dd, hour, minute, tz;
    if (tsMatch) {
      [, yyyy, mm, dd, hour, minute, tz] = tsMatch;
      hour = Number(hour);
      minute = Number(minute);
      tz = tz || '+0530';
      if (tz.includes(':')) tz = tz.replace(':', '');
      if (tz === 'Z') tz = '+0000';
    } else {
      // Fallback: best-effort via Date (for non-string inputs already in local IST runtime)
      const d = c.date instanceof Date ? c.date : new Date(c.date);
      yyyy = d.getFullYear();
      mm = String(d.getMonth() + 1).padStart(2, '0');
      dd = String(d.getDate()).padStart(2, '0');
      hour = d.getHours();
      minute = d.getMinutes();
      tz = '+0530';
    }

    const totalMinutes = hour * 60 + minute;
    const offsetFromOpen = totalMinutes - MARKET_OPEN_MIN;

    // Floor to nearest 5-min bucket relative to market open
    const bucketIdx = Math.floor(offsetFromOpen / 5);
    const bucketMinute = MARKET_OPEN_MIN + bucketIdx * 5;
    const bucketHour = Math.floor(bucketMinute / 60);
    const bucketMin = bucketMinute % 60;

    const hh = String(bucketHour).padStart(2, '0');
    const mn = String(bucketMin).padStart(2, '0');
    const bucketKey = `${yyyy}-${mm}-${dd}T${hh}:${mn}:00${tz}`;

    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(c);
  }

  // Sort bucket keys chronologically, then aggregate each bucket
  const sortedKeys = [...buckets.keys()].sort();
  const out = [];

  for (const key of sortedKeys) {
    const bucket = buckets.get(key);
    if (bucket.length === 0) continue;

    // Sort candles within bucket by time
    bucket.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    out.push({
      date: key,
      open: bucket[0].open,
      high: Math.max(...bucket.map(c => c.high)),
      low: Math.min(...bucket.map(c => c.low)),
      close: bucket[bucket.length - 1].close,
      volume: bucket.reduce((s, c) => s + (c.volume || 0), 0),
    });
  }

  return out;
}

export default { aggregateMinutesToFiveMin };
