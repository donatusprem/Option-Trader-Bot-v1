/**
 * scripts/signal-edge-probe.js
 *
 * Signal-quality probe. For a library of simple, economically-motivated setups it
 * measures the FORWARD SPOT RETURN aligned to the signal's direction — i.e. does the
 * trigger actually predict where price goes next, BEFORE option pricing / theta /
 * exits muddy the picture? Edge is reported per regime and per horizon.
 *
 * This isolates SIGNAL quality from execution. A setup that can't beat ~0 here will
 * not be rescued by a clever exit. Use it to decide which setups deserve to become
 * real strategies.
 *
 *   Usage:  FROM=2015-01-01 node scripts/signal-edge-probe.js
 *   Env:    FROM (start date, default 2015-01-01), HORIZONS (csv bars, default 3,6,12)
 *
 * NOTE: data_bank timestamps are IST-wall-clock stored as UTC ("Z"), so 09:15 IST
 * appears as 03:45. All time windows below are in that UTC frame (225 = 09:15).
 */
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FROM = process.env.FROM || '2015-01-01';
const HORIZONS = (process.env.HORIZONS || '3,6,12').split(',').map(Number);

const all = JSON.parse(fs.readFileSync(path.join(ROOT, 'data_bank/historical/nifty_5minute_full.json'), 'utf8'));
const data = all.filter(c => c.date >= FROM);
const N = data.length;
const close = data.map(c => c.close), high = data.map(c => c.high), low = data.map(c => c.low);
const day = data.map(c => c.date.slice(0, 10));
const mins = data.map(c => +c.date.slice(11, 13) * 60 + +c.date.slice(14, 16)); // UTC minutes

// ── O(N) indicators ────────────────────────────────────────────────────────
const ema = (arr, p) => { const k = 2 / (p + 1); const o = Array(arr.length); let e = arr[0]; o[0] = e; for (let i = 1; i < arr.length; i++) { e = arr[i] * k + e * (1 - k); o[i] = e; } return o; };
const ema20 = ema(close, 20), ema50 = ema(close, 50);
function rsiSeries(c, p = 14) { const o = Array(c.length).fill(null); let g = 0, l = 0; for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); } g /= p; l /= p; o[p] = 100 - 100 / (1 + (l === 0 ? 100 : g / l)); for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + Math.max(d, 0)) / p; l = (l * (p - 1) + Math.max(-d, 0)) / p; o[i] = 100 - 100 / (1 + (l === 0 ? 100 : g / l)); } return o; }
const RSI = rsiSeries(close, 14);
const bbU = Array(N).fill(null), bbL = Array(N).fill(null);
{ let s = 0, s2 = 0; const p = 20; for (let i = 0; i < N; i++) { s += close[i]; s2 += close[i] * close[i]; if (i >= p) { s -= close[i - p]; s2 -= close[i - p] * close[i - p]; } if (i >= p - 1) { const m = s / p; const sd = Math.sqrt(Math.max(0, s2 / p - m * m)); bbU[i] = m + 2 * sd; bbL[i] = m - 2 * sd; } } }
function supertrend(h, l, c, p = 7, mult = 2.5) { const atr = Array(c.length); let a = h[0] - l[0]; atr[0] = a; for (let i = 1; i < c.length; i++) { const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])); a = i <= p ? (a * i + tr) / (i + 1) : (a * (p - 1) + tr) / p; atr[i] = a; } const dir = Array(c.length); let up = 0, dn = 0, t = 1; for (let i = 0; i < c.length; i++) { const mid = (h[i] + l[i]) / 2, bu = mid + mult * atr[i], bl = mid - mult * atr[i]; if (i === 0) { up = bl; dn = bu; dir[i] = 1; continue; } up = c[i - 1] > up ? Math.max(bl, up) : bl; dn = c[i - 1] < dn ? Math.min(bu, dn) : bu; if (c[i] > dn) t = 1; else if (c[i] < up) t = -1; dir[i] = t; } return dir; }
const ST = supertrend(high, low, close, 7, 2.5);
const vwap = Array(N).fill(null);
{ let cd = null, pv = 0, vv = 0; for (let i = 0; i < N; i++) { if (day[i] !== cd) { cd = day[i]; pv = 0; vv = 0; } const v = data[i].volume || 1, tp = (high[i] + low[i] + close[i]) / 3; pv += tp * v; vv += v; vwap[i] = pv / vv; } }
const pdh = {}, pdl = {}, orh = {}, orl = {};
{ const days = [...new Set(day)]; const dh = {}, dl = {}; for (let i = 0; i < N; i++) { dh[day[i]] = Math.max(dh[day[i]] ?? -1e9, high[i]); dl[day[i]] = Math.min(dl[day[i]] ?? 1e9, low[i]); } for (let k = 1; k < days.length; k++) { pdh[days[k]] = dh[days[k - 1]]; pdl[days[k]] = dl[days[k - 1]]; } for (let i = 0; i < N; i++) { const d = day[i]; if (mins[i] >= 225 && mins[i] <= 240) { orh[d] = Math.max(orh[d] ?? -1e9, high[i]); orl[d] = Math.min(orl[d] ?? 1e9, low[i]); } } }
const reg = i => { const t = (ema20[i] - ema50[i]) / ema50[i]; return t > 0.001 ? 'TREND_UP' : t < -0.001 ? 'TREND_DOWN' : 'RANGE'; };

// ── run one horizon ──────────────────────────────────────────────────────────
function run(H) {
  const setups = {}; const firedToday = {};
  const fresh = (s, d) => { const k = s + d; if (firedToday[k]) return false; firedToday[k] = true; return true; };
  const rec = (name, i, dir) => { if (!dir) return; const d = day[i], j = i + H; if (j >= N || day[j] !== d) return; const ret = dir * (close[j] - close[i]) / close[i] * 100; setups[name] = setups[name] || {}; for (const b of ['ALL', reg(i)]) { const o = setups[name][b] = setups[name][b] || { n: 0, sum: 0, win: 0 }; o.n++; o.sum += ret; if (ret > 0) o.win++; } };
  for (let i = 51; i < N; i++) {
    const d = day[i];
    if (mins[i] < 240 || mins[i] >= 570) continue;
    if (ST[i] !== ST[i - 1]) rec('ST_flip', i, ST[i]);
    if (mins[i] <= 390 && orh[d] != null) { if (close[i] > orh[d] && close[i - 1] <= orh[d] && fresh('ORBl', d)) rec('ORB', i, 1); else if (close[i] < orl[d] && close[i - 1] >= orl[d] && fresh('ORBs', d)) rec('ORB', i, -1); }
    if (close[i] > vwap[i] && close[i - 1] <= vwap[i - 1] && ema20[i] > ema50[i]) rec('VWAP_trend', i, 1);
    else if (close[i] < vwap[i] && close[i - 1] >= vwap[i - 1] && ema20[i] < ema50[i]) rec('VWAP_trend', i, -1);
    if (RSI[i] != null) { if (RSI[i] < 30 && RSI[i - 1] >= 30) rec('RSI_fade', i, 1); else if (RSI[i] > 70 && RSI[i - 1] <= 70) rec('RSI_fade', i, -1); }
    if (bbL[i] != null) { if (close[i] < bbL[i]) rec('BB_fade', i, 1); else if (close[i] > bbU[i]) rec('BB_fade', i, -1); }
    if (pdh[d] != null) { if (close[i] > pdh[d] && close[i - 1] <= pdh[d] && fresh('PDHl', d)) rec('PDx_break', i, 1); else if (close[i] < pdl[d] && close[i - 1] >= pdl[d] && fresh('PDLs', d)) rec('PDx_break', i, -1); }
  }
  return setups;
}

console.log(`Signal-edge probe | ${FROM} → end | ${N} bars | edge = mean signed forward spot return %\n`);
for (const H of HORIZONS) {
  console.log(`══ horizon ${H} bars (${H * 5} min) ═══════════════════════════`);
  console.log('setup        bucket        n      mean%   win%');
  const s = run(H);
  for (const [name, bk] of Object.entries(s)) for (const b of ['ALL', 'TREND_UP', 'TREND_DOWN', 'RANGE']) { const o = bk[b]; if (!o || o.n < 20) continue; const flag = (o.sum / o.n) > 0.01 && (o.win / o.n) > 0.52 ? '  <= edge' : ''; console.log(name.padEnd(12), b.padEnd(12), String(o.n).padStart(6), (o.sum / o.n).toFixed(3).padStart(8), (100 * o.win / o.n).toFixed(0).padStart(6), flag); }
  console.log('');
}
