/**
 * Context Engine v3 — Stateful Market Context.
 * 
 * Manages the lifecycle of institutional anchors (AVWAP), Volume Profile history,
 * and macro events (VIX spikes). Produces a unified "Snapshot" for the ConfluenceDetector.
 * 
 * Spec: Phase 2 — Context Engine + Confluence Detector (§4)
 */

import { AVWAPEngine } from '../indicators/avwap.js';
import { VolumeProfileEngine } from './volume-profile.js';
import { createLogger } from '../utils/logger.js';
import systemConfig from '../../config/default.json' with { type: 'json' };

const log = createLogger('ContextEngine');

export class ContextEngine {
  constructor(config = {}) {
    this.options = {
      vpTickSize: config.vpTickSize || 0.5,
      vpHistoryDays: config.vpHistoryDays || systemConfig.system?.maxHistoryDays || 5,
      vixSpikeStdevs: config.vixSpikeStdevs || 2,
      vixWindowBars: config.vixWindowBars || systemConfig.system?.vixWindowBars || 60,
      maxAnchors: config.maxAnchors || 8,
    };

    this.avwap = new AVWAPEngine();
    this.vpToday = new VolumeProfileEngine(this.options.vpTickSize);

    // VP History (Naked POCs)
    this.vpHistorical = []; // [{ date, poc, vah, val, untouched: true }]

    // Options Volume Tracking
    this.optionsVolumeHistory = []; // [{ timestamp, total, ce, pe }]
    this.lastOptionsVolume = { total: 0, ce: 0, pe: 0 };

    // State tracking
    this.curDayDate = null;
    this.vixBuffer = []; // Circular buffer for rolling mean/stdev
    this.vixSpikeActive = false;
    this.vixSpikeCounter = 0; // For debounce clearing

    // Anchor IDs for diffing
    this._lastBosId = { BULL: null, BEAR: null };
    this._lastSweepId = null;
    this._lastFutClose = null;

    // Static vs Dynamic anchor tracking
    this.staticAnchors = new Set(['session', 'pdh', 'pdl', 'or_high', 'or_low']);
    this.dynamicAnchors = []; // [name] — oldest at head

    // Intraday tracking for OR
    this.intradayHigh = -Infinity;
    this.intradayLow = Infinity;
    this.orSettled = false;
    
    this.optionsChain = null; // Will be set via setOptionsChain()
  }

  /**
   * Set the options chain for volume tracking
   */
  setOptionsChain(optionsChain) {
    this.optionsChain = optionsChain;
  }

  /**
   * Update options volume from chain
   */
  _updateOptionsVolume() {
    if (!this.optionsChain?.getTotalVolume) return;
    
    const vol = this.optionsChain.getTotalVolume();
    this.lastOptionsVolume = vol;
    
    // Only add to history if volume changed significantly (>5%)
    const lastEntry = this.optionsVolumeHistory[this.optionsVolumeHistory.length - 1];
    if (!lastEntry || Math.abs(vol.total - lastEntry.total) / (lastEntry.total || 1) > 0.05) {
      this.optionsVolumeHistory.push({
        timestamp: Date.now(),
        ...vol
      });
      // Cap history
      if (this.optionsVolumeHistory.length > 100) {
        this.optionsVolumeHistory.shift();
      }
    }
  }

  /**
   * Update the engine.
   * @param {Object} bar - { futuresCandle, vix, structure }
   * @returns {Object} snapshot
   */
  update({ futuresCandle, vix, structure }) {
    if (!futuresCandle) return this.snapshot(vix);

    const barDate = futuresCandle.date.toISOString().split('T')[0];
    const tMin = futuresCandle.date.getUTCHours() * 60 + futuresCandle.date.getUTCMinutes();

    // 1. Session Roll
    if (barDate !== this.curDayDate) {
      this._handleSessionRoll(barDate, futuresCandle);
    }

    // 2. Track Extremes
    this.intradayHigh = Math.max(this.intradayHigh, futuresCandle.high);
    this.intradayLow = Math.min(this.intradayLow, futuresCandle.low);

    // 3. Opening Range (09:15 - 09:29 IST)
    // 09:15 IST = 03:45 UTC
    // 09:30 IST = 04:00 UTC
    if (!this.orSettled && tMin >= 4 * 60) { // 04:00 UTC
      this.orSettled = true;
      this.avwap.addAnchor('or_high', { ...futuresCandle, high: this.intradayHigh, low: this.intradayHigh, close: this.intradayHigh }, { type: 'or-high' });
      this.avwap.addAnchor('or_low', { ...futuresCandle, high: this.intradayLow, low: this.intradayLow, close: this.intradayLow }, { type: 'or-low' });
    }

    // 4. VP Naked POC Tagging
    this._tagNakedPOCs(futuresCandle);

    // 5. Structure Diffs (BoS / Sweep)
    if (structure) {
      this._processStructureDiffs(structure, futuresCandle);
    }

    // 6. VIX Spike Detection
    if (vix) {
      this._processVixSpike(vix, futuresCandle);
    }

    // 7. Update Sub-Engines
    this.avwap.update(futuresCandle);
    this.vpToday.addCandle(futuresCandle);
    this._lastFutClose = futuresCandle.close;
    
    // 8. Update Options Volume
    this._updateOptionsVolume();

    return this.snapshot(vix);
  }

  snapshot(vix) {
    const avwapSnapshot = this.avwap.snapshot();
    const vpLevels = this.vpToday.getLevels(this._lastFutClose);

    return {
      avwap: avwapSnapshot,
      vp: {
        developing: vpLevels,
        naked: this.vpHistorical.filter(h => h.untouched)
      },
      optionsVolume: {
        current: this.lastOptionsVolume,
        history: this.optionsVolumeHistory.slice(-10) // last 10 updates
      },
      macro: {
        vix: vix || null,
        vixSpike: this.vixSpikeActive
      }
    };
  }

  _handleSessionRoll(newDate, firstCandle) {
    // Save yesterday's POC to history before reset
    if (this.curDayDate !== null) {
      const levels = this.vpToday.getLevels();
      this.vpHistorical.push({
        date: this.curDayDate,
        poc: levels.poc,
        vah: levels.vaHigh,
        val: levels.vaLow,
        untouched: true
      });
      // Cap history
      if (this.vpHistorical.length > this.options.vpHistoryDays) {
        this.vpHistorical.shift();
      }

      // Yesterday's High/Low for AVWAP PDH/PDL
      const yHigh = this.intradayHigh;
      const yLow = this.intradayLow;

      this.avwap.clear();
      this.dynamicAnchors = [];
      this._lastBosId = { BULL: null, BEAR: null };
      this._lastSweepId = null;

      // Seed PDH/PDL
      this.avwap.addAnchor('pdh', { ...firstCandle, high: yHigh, low: yHigh, close: yHigh }, { type: 'pdh' });
      this.avwap.addAnchor('pdl', { ...firstCandle, high: yLow, low: yLow, close: yLow }, { type: 'pdl' });
    } else {
      this.avwap.clear();
    }

    this.curDayDate = newDate;
    this.intradayHigh = firstCandle.high;
    this.intradayLow = firstCandle.low;
    this.orSettled = false;

    // New Session Anchor
    this.avwap.addAnchor('session', firstCandle, { type: 'session' });
    this.vpToday.reset();
  }

  _tagNakedPOCs(candle) {
    for (const h of this.vpHistorical) {
      if (h.untouched) {
        if (candle.low <= h.poc + this.options.vpTickSize && candle.high >= h.poc - this.options.vpTickSize) {
          h.untouched = false;
          log.info(`Naked POC from ${h.date} TAGGED at ${h.poc}`);
        }
      }
    }
  }

  _processStructureDiffs(structure, candle) {
    // 1. BoS (HTF only)
    const htfBos = structure.htf?.lastBoS;
    if (htfBos) {
      const id = String(htfBos.level);
      if (id !== this._lastBosId[htfBos.direction]) {
        this._lastBosId[htfBos.direction] = id;
        const anchorName = htfBos.direction === 'BULL' ? 'last_bos_bull' : 'last_bos_bear';
        const anchorCandle = { ...candle, open: htfBos.level, high: htfBos.level, low: htfBos.level, close: htfBos.level };
        this._registerDynamicAnchor(anchorName, anchorCandle, { type: 'bos', direction: htfBos.direction });
      }
    }

    // 2. Sweep (MTF)
    const sweep = structure.mtf?.sweeps?.[0];
    if (sweep) {
      const id = `${sweep.type}:${sweep.sweptLevel}`;
      if (id !== this._lastSweepId) {
        this._lastSweepId = id;
        const anchorCandle = { ...candle, open: sweep.sweptLevel, high: sweep.sweptLevel, low: sweep.sweptLevel, close: sweep.sweptLevel };
        this._registerDynamicAnchor('last_sweep', anchorCandle, { type: 'sweep', direction: sweep.type });
      }
    }
  }

  _processVixSpike(vix, candle) {
    if (this.vixBuffer.length >= this.options.vixWindowBars) {
      this.vixBuffer.shift();
    }
    this.vixBuffer.push(vix);

    if (this.vixBuffer.length < this.options.vixWindowBars) return;

    const mean = this.vixBuffer.reduce((a, b) => a + b, 0) / this.vixBuffer.length;
    const variance = this.vixBuffer.reduce((a, b) => a + (b - mean) ** 2, 0) / this.vixBuffer.length;
    const sd = Math.sqrt(variance);

    // Require minimum SD to avoid false positives when all values are identical
    if (sd < 1) return;

    const threshold = mean + this.options.vixSpikeStdevs * sd;
    const isSpike = sd >= 1 && vix >= threshold;

    if (isSpike && !this.vixSpikeActive) {
      this.vixSpikeActive = true;
      this._registerDynamicAnchor('vix_spike', candle, { type: 'vix-spike', vix });
      log.info(`VIX SPIKE detected: ${vix.toFixed(2)} (mean: ${mean.toFixed(2)}, sd: ${sd.toFixed(2)})`);
    } else if (this.vixSpikeActive) {
      // Clear if VIX < mean + 1sd for 5 bars
      if (vix < mean + sd) {
        this.vixSpikeCounter++;
        if (this.vixSpikeCounter >= 5) {
          this.vixSpikeActive = false;
          this.vixSpikeCounter = 0;
          log.info(`VIX Spike cleared.`);
        }
      } else {
        this.vixSpikeCounter = 0;
      }
    }
  }

  _registerDynamicAnchor(name, candle, meta) {
    // Evict oldest dynamic if at cap
    if (!this.avwap.anchors.has(name)) {
      const currentDynamic = Array.from(this.avwap.anchors.keys()).filter(n => !this.staticAnchors.has(n));
      if (currentDynamic.length >= (this.options.maxAnchors - this.staticAnchors.size)) {
        const oldest = this.dynamicAnchors.shift();
        if (oldest) this.avwap.removeAnchor(oldest);
      }
      this.dynamicAnchors.push(name);
    } else {
      // If already exists, move to end of LRU
      this.dynamicAnchors = this.dynamicAnchors.filter(n => n !== name);
      this.dynamicAnchors.push(name);
    }

    this.avwap.addAnchor(name, candle, meta);
  }
}

export default ContextEngine;
