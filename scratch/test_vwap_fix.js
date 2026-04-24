
import TechnicalIndicators from '../src/analytics/indicators.js';

const mockCandlesWithVolume = [
    { date: '2026-04-23T15:30:00+05:30', open: 22000, high: 22010, low: 21990, close: 22000, volume: 1000 }, // Prev day
    { date: '2026-04-24T09:15:00+05:30', open: 22100, high: 22120, low: 22090, close: 22110, volume: 5000 },
    { date: '2026-04-24T09:20:00+05:30', open: 22110, high: 22130, low: 22110, close: 22125, volume: 5000 }
];

const mockCandlesNoVolume = [
    { date: '2026-04-24T09:15:00+05:30', open: 22100, high: 22120, low: 22090, close: 22110, volume: 0 },
    { date: '2026-04-24T09:20:00+05:30', open: 22110, high: 22130, low: 22110, close: 22125, volume: 0 }
];

console.log('--- Testing VWAP with Volume ---');
const res1 = TechnicalIndicators.VWAP(mockCandlesWithVolume);
console.log(JSON.stringify(res1, null, 2));

console.log('\n--- Testing Synthetic VWAP (No Volume) ---');
const res2 = TechnicalIndicators.VWAP(mockCandlesNoVolume);
console.log(JSON.stringify(res2, null, 2));

// Verify Sigma calculation
// TP1 = (22120+22090+22110)/3 = 22106.666...
// TP2 = (22130+22110+22125)/3 = 22121.666...
// Volume is equal (5000 each), so VWAP = (TP1 + TP2) / 2 = 22114.166...
// Correctness of Sigma: 
// Variance = ( (TP1 - VWAP)^2 + (TP2 - VWAP)^2 ) / 2
// TP1-VWAP = -7.5
// TP2-VWAP = 7.5
// Variance = (56.25 + 56.25) / 2 = 56.25
// Sigma = sqrt(56.25) = 7.5

if (res1.sigma === 7.5) {
    console.log('\n✅ Sigma calculation is correct (7.5)');
} else {
    console.log(`\n❌ Sigma calculation failed: expected 7.5, got ${res1.sigma}`);
}

if (res2 && res2.isSynthetic) {
    console.log('✅ Synthetic VWAP correctly identified');
} else {
    console.log('❌ Synthetic VWAP check failed');
}

if (res1.candleCount === 2) {
    console.log('✅ Backwards scanning correctly filtered today\'s 2 candles');
} else {
    console.log(`❌ Filter failed: expected 2 candles, got ${res1.candleCount}`);
}
