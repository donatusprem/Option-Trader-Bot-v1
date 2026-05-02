/**
 * AVWAP + Volume + OI Signal Hunt — research only, no trading rules.
 *
 * Goal: find whether AVWAP-from-prior-day-H/L touches, conditioned on OI
 * delta and futures-volume z-score, have a forward-return edge worth wiring
 * into a strategy. Output is a stratified table the human can read.
 *
 * Input: futures 1m candles file with {date, open, high, low, close, volume, oi}.
 * Defaults to the existing single-contract slice; pass --file=... to override.
 *
 * NOT a backtest. No commissions, slippage, or position management. Forward
 * returns are pure mid-to-mid futures price changes — they tell us whether a
 * signal exists, not whether we can trade it profitably.
 */

import { readFileSync, writeFileSync, existsSync } from 'fs';
import path from 'path';
import { AVWAPEngine } from '../src/indicators/avwap.js';

const ARGS = Object.fromEntries(process.argv.slice(2).map(a => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));

const INPUT = ARGS.file
  || path.resolve('data_bank/historical/nifty_fut_continuous_minute_wfa.json');
const FALLBACK = path.resolve('data_bank/historical/nifty_fut_minute_wfa.json');
const OUTPUT = path.resolve('data/avwap-volume-research.json');

const TOUCH_TOLERANCE_PCT = 0.0008; // 0.08% of price ≈ 18-25 NIFTY pts
const FWD_HORIZONS_MIN = [15, 30, 60];
const VOL_LOOKBACK = 30;            // bars for vol z-score
const OI_LOOKBACK = 5;              // bars for OI delta
const SESSION_START_MIN = 9 * 60 + 15;

function main() {
  const file = existsSync(INPUT) ? INPUT : FALLBACK;
  const tag = file === INPUT ? 'continuous' : 'single-contract-fallback';
  console.log(`Loading futures data from ${file} (${tag})`);
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  const candles = (pkg.candles || []).map(c => ({
    ...c,
    date: new Date(c.date),
  }));
  console.log(`  ${candles.length} candles`);
  if (candles.length < 1000) {
    console.error('Insufficient data — at least 1000 candles needed for meaningful stats.');
    process.exit(1);
  }

  // Group by session day (UTC date — historical data is IST-as-UTC by convention)
  const sessions = bucketBySession(candles);
  console.log(`  ${sessions.size} sessions`);

  const events = [];
  const avwap = new AVWAPEngine();
  let prevSession = null;

  for (const [day, bars] of sessions) {
    if (bars.length === 0) continue;

    // Seed anchors from PRIOR day's stats. First day in dataset has no prior — skip.
    if (prevSession) {
      avwap.clear();
      const prevHighBar = pickByExtreme(prevSession, 'high', Math.max);
      const prevLowBar = pickByExtreme(prevSession, 'low', Math.min);
      const prevCloseBar = prevSession[prevSession.length - 1];
      avwap.addAnchor('pdh', prevHighBar, { price: prevHighBar.high });
      avwap.addAnchor('pdl', prevLowBar, { price: prevLowBar.low });
      avwap.addAnchor('pdc', prevCloseBar, { price: prevCloseBar.close });
      avwap.addAnchor('session', bars[0], { price: bars[0].open });
    }

    // Walk the session bar-by-bar, update AVWAPs, detect touches.
    const volWindow = [];
    const oiWindow = [];

    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i];
      volWindow.push(bar.volume || 0);
      if (volWindow.length > VOL_LOOKBACK) volWindow.shift();
      oiWindow.push(bar.oi || 0);
      if (oiWindow.length > OI_LOOKBACK + 1) oiWindow.shift();

      const snap = avwap.update(bar);
      if (!prevSession) continue; // need prior-day anchors

      const ctx = barContext(bar, volWindow, oiWindow);

      for (const anchorName of ['pdh', 'pdl', 'pdc']) {
        const a = snap[anchorName];
        if (!a || a.vwap == null) continue;

        const dist = Math.abs(bar.close - a.vwap) / bar.close;
        if (dist > TOUCH_TOLERANCE_PCT) continue;

        // Direction of the touch: is price crossing from above or below?
        const prevClose = i > 0 ? bars[i - 1].close : bar.close;
        const sideBefore = prevClose > a.vwap ? 'above' : 'below';

        // Forward returns
        const fwd = {};
        for (const h of FWD_HORIZONS_MIN) {
          const ahead = bars[i + h];
          fwd[`r${h}m`] = ahead ? (ahead.close - bar.close) / bar.close : null;
        }

        events.push({
          ts: bar.date.toISOString(),
          anchor: anchorName,
          spot: bar.close,
          avwap: +a.vwap.toFixed(2),
          sideBefore,
          volZ: ctx.volZ,
          oiDelta: ctx.oiDelta,
          oiDeltaPct: ctx.oiDeltaPct,
          ...fwd,
        });
      }
    }

    prevSession = bars;
  }

  console.log(`Captured ${events.length} AVWAP-touch events`);

  // Stratified summary: by anchor × side × volZ bucket × oiDelta sign
  const buckets = {};
  for (const e of events) {
    if (e.r30m == null) continue;
    const volBucket = e.volZ == null ? 'na' : e.volZ > 1 ? 'high' : e.volZ < -0.5 ? 'low' : 'mid';
    const oiBucket = e.oiDelta == null ? 'na' : e.oiDelta > 0 ? 'oi_up' : e.oiDelta < 0 ? 'oi_down' : 'flat';
    const key = `${e.anchor}|${e.sideBefore}|${volBucket}|${oiBucket}`;
    if (!buckets[key]) buckets[key] = { count: 0, sum15: 0, sum30: 0, sum60: 0, win30: 0 };
    const b = buckets[key];
    b.count++;
    if (e.r15m != null) b.sum15 += e.r15m;
    if (e.r30m != null) {
      b.sum30 += e.r30m;
      // "win" = forward return > 0 in the direction implied by the touch:
      //   touched from above → expect bounce up
      //   touched from below → expect rejection down
      const expected = e.sideBefore === 'above' ? e.r30m : -e.r30m;
      if (expected > 0) b.win30++;
    }
    if (e.r60m != null) b.sum60 += e.r60m;
  }

  const summary = Object.entries(buckets)
    .filter(([, b]) => b.count >= 5)
    .map(([key, b]) => {
      const [anchor, side, vol, oi] = key.split('|');
      return {
        anchor, side, vol, oi,
        n: b.count,
        meanR15bps: +(b.sum15 / b.count * 10000).toFixed(1),
        meanR30bps: +(b.sum30 / b.count * 10000).toFixed(1),
        meanR60bps: +(b.sum60 / b.count * 10000).toFixed(1),
        winRate30: +(b.win30 / b.count * 100).toFixed(1),
      };
    })
    .sort((a, b) => b.n - a.n);

  // Headline numbers
  const totalEvents = events.length;
  const allBucketsCount = summary.reduce((s, r) => s + r.n, 0);
  const headline = {
    inputFile: file,
    totalCandles: candles.length,
    sessions: sessions.size,
    totalTouchEvents: totalEvents,
    bucketsAnalysed: summary.length,
    bucketsCoverage: `${allBucketsCount}/${totalEvents} events in buckets with n>=5`,
    note: tag === 'single-contract-fallback'
      ? 'Using single-contract fallback (~75 days). Stats are tentative — re-run after continuous-futures harvest completes.'
      : 'Using continuous near-month futures dataset.',
  };

  writeFileSync(OUTPUT, JSON.stringify({ headline, summary, events }, null, 2));
  console.log(`\n✅ Wrote ${OUTPUT}`);
  console.log('\nTop buckets by sample size:');
  console.log('anchor    side    vol     oi        n     mean30bps  win30%');
  for (const r of summary.slice(0, 15)) {
    console.log(
      `${r.anchor.padEnd(8)}  ${r.side.padEnd(6)}  ${r.vol.padEnd(6)}  ${r.oi.padEnd(8)}  ${String(r.n).padEnd(5)} ${String(r.meanR30bps).padStart(8)}    ${String(r.winRate30).padStart(5)}`
    );
  }
}

function bucketBySession(candles) {
  const out = new Map();
  for (const c of candles) {
    const day = c.date.toISOString().split('T')[0];
    const m = c.date.getUTCHours() * 60 + c.date.getUTCMinutes();
    if (m < SESSION_START_MIN) continue; // pre-market
    if (!out.has(day)) out.set(day, []);
    out.get(day).push(c);
  }
  return out;
}

function pickByExtreme(bars, field, fn) {
  let best = bars[0];
  for (const b of bars) if (fn(b[field], best[field]) === b[field]) best = b;
  return best;
}

function barContext(bar, volWindow, oiWindow) {
  const v = bar.volume || 0;
  const volMean = mean(volWindow);
  const volStd = std(volWindow, volMean);
  const volZ = volStd > 0 ? +(((v - volMean) / volStd).toFixed(2)) : null;

  const oiPrev = oiWindow.length > 1 ? oiWindow[0] : null;
  const oiNow = bar.oi || 0;
  const oiDelta = oiPrev != null ? oiNow - oiPrev : null;
  const oiDeltaPct = oiPrev > 0 ? +(((oiNow - oiPrev) / oiPrev * 100).toFixed(3)) : null;

  return { volZ, oiDelta, oiDeltaPct };
}

function mean(xs) { return xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0; }
function std(xs, m) {
  if (xs.length < 2) return 0;
  const v = xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length;
  return Math.sqrt(v);
}

main();
