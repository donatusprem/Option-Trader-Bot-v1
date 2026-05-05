
import { RegimeDetectorV2 } from '../src/analytics/regime-detector-v2.js';
import { ProbabilityEngine } from '../src/analytics/probability-engine.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('Diagnostic');

async function runLiveDiagnostic() {
  const regimeDetector = new RegimeDetectorV2();
  const probEngine = new ProbabilityEngine();

  // 1. Current Data Points (May 5, 2026 - 08:52 AM)
  const spot = 24119.30; // Yesterday Close
  const giftNifty = 24070.50; // Current GIFT
  const gap = giftNifty - spot;
  const estimatedOpen = giftNifty;
  
  // 2. Macro Factors
  const vix = 22; // Estimated spike from yesterday's ~18
  const pcr = 1.05; // Slightly bullish but cooling
  const crude = 113.16; // CRITICAL
  const adrAvg = -1.5; // ADRs down ~1.5%

  log.info('═══════════════════════════════════════════════');
  log.info('  PRE-MARKET LIVE DIAGNOSTIC — MAY 5, 2026');
  log.info('═══════════════════════════════════════════════');
  log.info(`Spot: ${spot} | GIFT: ${giftNifty} | Gap: ${gap.toFixed(2)}`);
  log.info(`Crude: $${crude} | VIX (Est): ${vix} | ADRs: ${adrAvg}%`);

  // 3. Mock 5m candles for regime detection (using yesterday's volatility + today's gap)
  const mockCandles = Array(100).fill(0).map((_, i) => ({
    close: spot - (i * (gap / 100)),
    high: spot + 10,
    low: spot - 10,
    volume: 1000000,
    date: new Date().toISOString()
  }));

  const regime = regimeDetector.detect(mockCandles, vix, pcr);
  
  // 4. Probability Analysis
  const marketState = {
    spot: estimatedOpen,
    pcr: pcr,
    vix: vix,
    regime: regime.regime,
    fiiData: { ratio: 0.4, net: -2000, bias: 'Bearish' }, // Estimated flip
    dayOfWeek: 2, // Tuesday
    timeToExpiry: 2, // Thursday Expiry
    atmIV: 21,
    maxPain: 24100
  };

  const prob = probEngine.computeProbability(marketState);

  log.info('-----------------------------------------------');
  log.info(`REGIME: ${regime.regime} (Confidence: ${regime.confidence}%)`);
  log.info(`PROBABILITY: ${prob.direction} (Confidence: ${(prob.confidence * 100).toFixed(1)}%)`);
  log.info(`  UP:   ${(prob.probabilities.up * 100).toFixed(1)}%`);
  log.info(`  DOWN: ${(prob.probabilities.down * 100).toFixed(1)}%`);
  log.info(`  FLAT: ${(prob.probabilities.flat * 100).toFixed(1)}%`);
  log.info('-----------------------------------------------');
  
  log.info('ANALYTICAL VERDICT:');
  if (prob.probabilities.down > 0.6) {
    log.info('⚠️ HIGH PROBABILITY BEARISH EXPANSION');
    log.info('Logic: Gap down + High VIX + Crude Spike = Institutional Liquidation.');
  } else if (regime.regime === 'VOLATILE') {
    log.info('⏳ VOLATILITY EXPANSION EXPECTED');
    log.info('Logic: Contradicting signals (Yesterday Buy vs Today War News) will create whipsaws.');
  }
  log.info('═══════════════════════════════════════════════');
}

runLiveDiagnostic();
