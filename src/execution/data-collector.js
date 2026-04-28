/**
 * Data Collector — records a high-frequency "Heartbeat" of market state
 * and signal scores for backtesting and strategy optimization.
 */

import { existsSync, mkdirSync, appendFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('DataCollector');
const HEARTBEAT_DIR = path.resolve(__dirname, '../../data/historical/heartbeat');

export class DataCollector {
  constructor() {
    if (!existsSync(HEARTBEAT_DIR)) {
      mkdirSync(HEARTBEAT_DIR, { recursive: true });
    }
    this.todayFile = path.join(HEARTBEAT_DIR, `${new Date().toISOString().split('T')[0]}.jsonl`);
  }

  /**
   * Record a snapshot of the current system state.
   * @param {object} marketData - raw market data
   * @param {object} signal - current signal generator output
   * @param {object} context - additional context (PCR, Buildup, etc)
   */
  record(marketData, signal, context) {
    try {
      const snapshot = {
        timestamp: new Date().toISOString(),
        niftySpot: marketData.niftySpot,
        vix: marketData.indiaVIX,
        pcr: context.pcr,
        atmBuildup: context.atmBuildup ? {
          strike: context.atmBuildup.strike,
          ce: context.atmBuildup.CE?.buildup,
          pe: context.atmBuildup.PE?.buildup
        } : null,
        signal: signal ? {
          direction: signal.direction,
          score: signal.score,
          indicators: signal.indicators,
          fullSignals: signal.signals?.map(s => ({ name: s.name, score: s.score, reason: s.reason })),
          smc: context.smc,
          mtf: context.mtf
        } : null
      };

      appendFileSync(this.todayFile, JSON.stringify(snapshot) + '\n');
    } catch (e) {
      log.error('Failed to record heartbeat snapshot', { error: e.message });
    }
  }
}

export default DataCollector;
