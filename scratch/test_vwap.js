
import TechnicalIndicators from '../src/analytics/indicators.js';

const candles = [
    // Previous day EOD
    { date: '2026-04-23T15:25:00+05:30', open: 22000, high: 22010, low: 21990, close: 22005, volume: 1000 },
    { date: '2026-04-23T15:30:00+05:30', open: 22005, high: 22015, low: 22000, close: 22010, volume: 1000 },
    // Today market open
    { date: '2026-04-24T09:15:00+05:30', open: 22100, high: 22120, low: 22090, close: 22110, volume: 5000 },
    { date: '2026-04-24T09:20:00+05:30', open: 22110, high: 22130, low: 22110, close: 22125, volume: 5000 }
];

const result = TechnicalIndicators.VWAP(candles);
console.log('VWAP Result:', JSON.stringify(result, null, 2));

// Expected: VWAP should only consider the last 2 candles (today).
// Typical price 1: (22100 + 22120 + 22090 + 22110) / 4 ? No, (H+L+C)/3 = (22120+22090+22110)/3 = 22106.66
// TPV 1: 22106.66 * 5000 = 110533333
// Typical price 2: (22130+22110+22125)/3 = 22121.66
// TPV 2: 22121.66 * 5000 = 110608333
// Cum TPV: 221141666
// Cum Vol: 10000
// VWAP: 22114.16

// Let's see what the code does.
