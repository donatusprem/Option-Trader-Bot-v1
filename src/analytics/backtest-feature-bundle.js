/**
 * BacktestFeatureBundle — `compute()` provider for WFA / single-window backtests.
 *
 * Phase 3.5 (default mode): derived composite from `fii.ratio` only.
 *   score = 0.30 * (ratio - 0.5) * 2     // range ≈ [-0.3, +0.3]
 *   Ceiling means hard-reject band (|score| ≥ 0.5) is unreachable from fii alone.
 *
 * Phase 7.0 (rich mode, opt-in): adds per-bar replay of additional macro
 * components so WFA mirrors the live composite gate the strategy actually faces:
 *
 *   - Synthetic GIFT bias (gap-based, weight 0.35)  → reachable: ±0.35
 *   - FII ratio                  (weight 0.30)      → reachable: ±0.30
 *   - USD/INR daily bias         (weight 0.15)      → reachable: ±0.15
 *   - Constituent breadth daily  (weight 0.20)      → reachable: ±0.20
 *
 * Combined ceiling ≈ ±1.0; hard-reject band (|score| ≥ 0.5) becomes reachable
 * on aligned days, mirroring live `FiiCompositeScore.compute()`.
 *
 * Activation: pass `{ rich: true, ... }` to the constructor. Default ctor
 * preserves Phase 3.5 fii-only behavior for back-compat with existing WFAs.
 *
 * Usage in scripts:
 *   const bundle = new BacktestFeatureBundle({
 *     rich: process.env.WFA_MACRO_RICH === '1',
 *     usdInrPath: 'data_bank/historical/usd_inr_daily.json',
 *     breadthPath: 'data_bank/historical/breadth_daily.json',
 *   });
 *   const engine = new BacktestEngineV5(null, Strategy, { featureBundle: bundle });
 */

import { syntheticGiftFromGap, SYNTHETIC_GIFT_BIAS_MAP } from './synthetic-gift.js';
import { DailyMacroFile } from './daily-macro-file.js';

const W_GIFT = 0.35;
const W_FII = 0.30;
const W_USD = 0.15;
const W_BREADTH = 0.20;

export class BacktestFeatureBundle {
  /**
   * @param {object} [opts]
   * @param {boolean} [opts.rich=false]      — enable Phase 7.0 multi-component composite
   * @param {string}  [opts.usdInrPath]      — daily USD/INR file (rich mode)
   * @param {string}  [opts.oilGoldPath]     — daily oil/gold file (rich mode, currently unused in score)
   * @param {string}  [opts.breadthPath]     — daily constituent breadth file (rich mode)
   */
  constructor(opts = {}) {
    this.rich = !!opts.rich;
    this.usdInrFile = this.rich ? new DailyMacroFile(opts.usdInrPath || null) : null;
    this.oilGoldFile = this.rich ? new DailyMacroFile(opts.oilGoldPath || null) : null;
    this.breadthFile = this.rich ? new DailyMacroFile(opts.breadthPath || null) : null;
  }

  /**
   * @param {object} ctx
   * @param {object} [ctx.fii]           — { ratio: 0..1 }
   * @param {string} [ctx.barDate]       — YYYY-MM-DD (rich mode)
   * @param {number} [ctx.dayOpen]       — first open of current trading day (rich mode)
   * @param {number} [ctx.prevDayClose]  — last close of previous trading day (rich mode)
   */
  compute(ctx = {}) {
    if (!this.rich) return this._fiiOnlyCompose(ctx);
    return this._richCompose(ctx);
  }

  // ── Phase 3.5 fii-only path ───────────────────────────────────────────
  _fiiOnlyCompose(ctx) {
    const fii = ctx.fii;
    if (!fii || typeof fii.ratio !== 'number' || !Number.isFinite(fii.ratio)) {
      return { fiiComposite: null };
    }
    const fiiScore = (fii.ratio - 0.5) * 2;
    const score = +(W_FII * fiiScore).toFixed(3);
    return {
      fiiComposite: {
        score,
        components: { fiiScore, giftScore: 0, usdScore: 0, breadthScore: 0 },
        ts: null,
      },
      giftNifty: null,
      constituents: null,
      usdInr: null,
      oilGold: null,
    };
  }

  // ── Phase 7.0 rich-mode path ──────────────────────────────────────────
  _richCompose(ctx) {
    const { fii, barDate, dayOpen, prevDayClose } = ctx;

    // GIFT — synthetic from cash gap
    const gift = syntheticGiftFromGap(prevDayClose, dayOpen);
    const giftScore = gift ? gift.score : 0;

    // FII — from per-bar fii ctx
    let fiiScore = 0;
    if (fii && typeof fii.ratio === 'number' && Number.isFinite(fii.ratio)) {
      fiiScore = (fii.ratio - 0.5) * 2;
    }

    // USD/INR — daily history file lookup; format: { "YYYY-MM-DD": { close, prevClose } }
    // Score from delta: +0.5 if up ≥0.15%, -0.5 if down ≥0.15%, else 0
    // Back-compat: also supports legacy { intradayTrend: 'INR_STRONG'|'INR_WEAK'|'FLAT' }
    let usdScore = 0;
    let usdRecord = null;
    if (this.usdInrFile && barDate) {
      usdRecord = this.usdInrFile.lookup(barDate);
      if (usdRecord?.intradayTrend === 'INR_STRONG') usdScore = 0.5;
      else if (usdRecord?.intradayTrend === 'INR_WEAK') usdScore = -0.5;
      else if (usdRecord?.close && usdRecord?.prevClose) {
        const changePct = (usdRecord.close - usdRecord.prevClose) / usdRecord.prevClose;
        if (changePct >= 0.0015) usdScore = 0.5;
        else if (changePct <= -0.0015) usdScore = -0.5;
      }
    }

    // Constituent breadth — daily history file
    // Format: { "YYYY-MM-DD": { close, prevClose } } — score from % change
    // Back-compat: also supports legacy { breadthScore: -1..+1 }
    let breadthScore = 0;
    let breadthRecord = null;
    if (this.breadthFile && barDate) {
      breadthRecord = this.breadthFile.lookup(barDate);
      if (breadthRecord && Number.isFinite(breadthRecord.breadthScore)) {
        breadthScore = breadthRecord.breadthScore;
      } else if (breadthRecord?.close && breadthRecord?.prevClose) {
        const pctChange = (breadthRecord.close - breadthRecord.prevClose) / breadthRecord.prevClose;
        breadthScore = Math.max(-1, Math.min(1, pctChange * 20));
      }
    }

    // Oil/Gold — file optional, currently not weighted into composite
    let oilGoldRecord = null;
    if (this.oilGoldFile) oilGoldRecord = this.oilGoldFile.lookup(barDate);

    const score = +(
      W_GIFT * giftScore + W_FII * fiiScore + W_USD * usdScore + W_BREADTH * breadthScore
    ).toFixed(3);

    return {
      fiiComposite: {
        score,
        components: { giftScore, fiiScore, usdScore, breadthScore },
        ts: null,
      },
      giftNifty: gift ? { last: dayOpen, prevClose: prevDayClose, change: gift.gap, basis: null, bias: gift.bias, ts: null, source: 'synthetic-gap' } : null,
      usdInr: usdRecord ? { ...usdRecord, date: barDate } : null,
      breadth: breadthRecord,
      oilGold: oilGoldRecord,
    };
  }

  /** API parity with MacroFeatureBundle. */
  getBundle(ctx) { return this.compute(ctx); }
}

export const COMPOSITE_WEIGHTS = { W_GIFT, W_FII, W_USD, W_BREADTH };
export default BacktestFeatureBundle;
