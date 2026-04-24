
import { SignalGenerator } from '../src/analytics/signals.js';

const mockCandles = [
    { date: '2026-04-24T09:15:00+05:30', open: 22100, high: 22120, low: 22090, close: 22110, volume: 0 },
    { date: '2026-04-24T09:20:00+05:30', open: 22110, high: 22130, low: 22110, close: 22125, volume: 0 },
    // Need at least 50 candles for TechnicalIndicators.computeAll
];

// Let's create 50 candles
for (let i = 0; i < 50; i++) {
    mockCandles.push({
        date: `2026-04-24T09:25:00+05:30`, // Simplified dates
        open: 22100, high: 22150, low: 22050, close: 22120, volume: 0
    });
}

const context = {
    params: {
        vwap: { enabled: true },
        rsi: { period: 14 },
        ema: { fast: 9, medium: 21, slow: 50 },
        supertrend: { period: 10, multiplier: 3 }
    }
};

console.log('--- Testing SignalGenerator with 0-volume candles ---');
const signal = SignalGenerator.generate(mockCandles, 15, context);

const vwapSignal = signal.signals.find(s => s.name === 'VWAP');
if (vwapSignal) {
    console.log(`✅ VWAP Signal found: ${vwapSignal.direction} (${vwapSignal.value})`);
    console.log(`   VWAP value: ${signal.indicators.vwap}`);
} else {
    console.log('❌ VWAP Signal NOT found (likely still returning null)');
}
