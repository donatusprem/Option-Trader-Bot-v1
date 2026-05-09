# PHASE 1: DATA EXPANSION — Detailed Specifications

**Duration**: 2 weeks (10 working days)
**Owner**: Opus 4.7 (after Phase 0 completion)
**Blocking**: Phase 2+ (probability-engine wiring uses these features)
**Test Target**: `npm test` ≥ 69/69 + ≥ 5 new data-source tests; `npm run wfa` runs against composite-feature pipeline without errors.

---

## OBJECTIVE

Add 5 new data sources to feed the probability engine and regime detector with overnight + cross-asset context. Each source is wired through a unified `src/data-sources/` module so Phase 2 can consume them via a single `MacroFeatureBundle` shape.

**Final feature bundle (delivered to probability-engine):**
```
{
  giftNifty: { last, change, basis, bias },
  constituents: { netBuy, netSell, advDecline, breadthScore },
  usdInr: { last, change, intradayTrend },
  oilGold: { brent, gold, riskOff },
  fiiComposite: { score, components: {...} }
}
```

---

## PHASE 1 STRUCTURE

```
src/data-sources/
  ├── gift-nifty.js          # Source #1
  ├── constituents.js        # Source #2
  ├── usd-inr.js             # Source #3
  ├── oil-gold.js            # Source #4
  ├── fii-composite.js       # Source #5
  ├── feature-bundle.js      # Aggregator
  └── http-client.js         # Shared retrying fetch wrapper

tests/data-sources/
  ├── gift-nifty.test.js
  ├── constituents.test.js
  ├── usd-inr.test.js
  ├── oil-gold.test.js
  ├── fii-composite.test.js
  └── feature-bundle.test.js
```

---

## DAY 1-2 — SOURCE #1: GIFT NIFTY FUTURES

**Effort**: LOW · **Payoff**: HIGH · **Why first**: simplest integration, biggest signal lift on overnight bias.

### Goal
Capture GIFT Nifty (NSEIX) futures last price + basis vs Nifty spot pre-open. Provides overnight FII positioning leading indicator (4 PM IST → 5 AM IST coverage when NSE is closed).

### Data Source
- **Primary**: Kite instruments — search for `tradingsymbol` matching `GIFTNIFTY*` on `NSEIX` exchange.
- **Fallback**: Yahoo Finance `^NSEI=F` or `NIFTY_F1.NS` if Kite doesn't expose GIFT.

### Create: `src/data-sources/gift-nifty.js`
```javascript
import { createLogger } from '../utils/logger.js';
import { fetchWithRetry } from './http-client.js';

const log = createLogger('GiftNifty');

export default class GiftNiftyTracker {
  constructor(kiteClient) {
    this.kite = kiteClient;
    this.cache = { last: null, prevClose: null, change: null, ts: null, bias: 'NEUTRAL' };
    this.giftToken = null;
  }

  async resolveToken() {
    if (this.giftToken) return this.giftToken;
    const instruments = await this.kite.getInstruments('NSEIX');
    // Pick nearest weekly GIFTNIFTY contract
    const gifts = instruments
      .filter(i => i.tradingsymbol?.startsWith('GIFTNIFTY'))
      .sort((a, b) => new Date(a.expiry) - new Date(b.expiry));
    this.giftToken = gifts[0]?.instrument_token || null;
    return this.giftToken;
  }

  async fetchLatest(spotPrice) {
    try {
      const token = await this.resolveToken();
      if (!token) return this.cache;
      const ltp = await this.kite.getLTP([token]);
      const last = ltp[token]?.last_price;
      if (!last) return this.cache;

      const basis = spotPrice ? last - spotPrice : null;
      const change = this.cache.prevClose ? last - this.cache.prevClose : null;
      const bias = this._computeBias(basis, change);

      this.cache = { last, prevClose: this.cache.prevClose ?? last, change, basis, ts: Date.now(), bias };
      return this.cache;
    } catch (e) {
      log.warn('GIFT fetch failed', { error: e.message });
      return this.cache;
    }
  }

  _computeBias(basis, change) {
    if (basis == null) return 'NEUTRAL';
    if (basis > 30 && change > 0) return 'STRONG_BULL';
    if (basis > 10) return 'BULL';
    if (basis < -30 && change < 0) return 'STRONG_BEAR';
    if (basis < -10) return 'BEAR';
    return 'NEUTRAL';
  }

  setPrevClose(close) { this.cache.prevClose = close; }
  getSnapshot() { return this.cache; }
}
```

### Wire into `src/index.js`
```javascript
// Top:
import GiftNiftyTracker from './data-sources/gift-nifty.js';

// Constructor:
this.giftNifty = new GiftNiftyTracker(this.kite);

// In start(), after market data init:
await this.giftNifty.fetchLatest(this.marketData.data.niftySpot);

// In _evaluationLoop(), every 5 cycles (~25s):
if (this.evalCount % 5 === 0) {
  this.giftNifty.fetchLatest(this.marketData.data.niftySpot);
}

// In getSystemState():
giftNifty: this.giftNifty.getSnapshot(),
```

### Validation
```bash
npm test -- tests/data-sources/gift-nifty.test.js
# Expected: passes (mocked Kite client)

# Live: print snapshot at startup
node -e "import('./src/data-sources/gift-nifty.js').then(m => { /* mock + log */ })"
# Expected: { last, basis, bias } populated within 30s
```

---

## DAY 3-5 — SOURCE #2: NIFTY 50 CONSTITUENT VOLUME PROFILES

**Effort**: HIGH · **Payoff**: HIGH · **Why mid**: highest engineering cost; depends on shared http-client + bundle aggregator.

### Goal
For top-20 Nifty 50 constituents by weight (HDFC, RIL, INFY, etc.), compute intraday POC/VAH/VAL and net buyer/seller bias. Aggregate into a single `breadthScore` ∈ [-1, +1] where +1 = unanimous bullish.

### Constituents List (Day 3)
Hardcode top-20 with weights in `config/nifty-constituents.json`:
```json
{
  "lastUpdated": "2026-05-08",
  "stocks": [
    { "symbol": "HDFCBANK", "weight": 0.117, "token": 341249 },
    { "symbol": "RELIANCE", "weight": 0.094, "token": 738561 },
    { "symbol": "ICICIBANK", "weight": 0.084, "token": 1270529 },
    { "symbol": "INFY", "weight": 0.057, "token": 408065 },
    { "symbol": "ITC", "weight": 0.046, "token": 424961 },
    { "symbol": "TCS", "weight": 0.041, "token": 2953217 },
    { "symbol": "LT", "weight": 0.038, "token": 2939649 },
    { "symbol": "AXISBANK", "weight": 0.034, "token": 1510401 },
    { "symbol": "BHARTIARTL", "weight": 0.033, "token": 2714625 },
    { "symbol": "KOTAKBANK", "weight": 0.029, "token": 492033 },
    { "symbol": "MARUTI", "weight": 0.025, "token": 2815745 },
    { "symbol": "M&M", "weight": 0.024, "token": 519937 },
    { "symbol": "SBIN", "weight": 0.024, "token": 779521 },
    { "symbol": "HINDUNILVR", "weight": 0.022, "token": 356865 },
    { "symbol": "BAJFINANCE", "weight": 0.020, "token": 81153 },
    { "symbol": "SUNPHARMA", "weight": 0.018, "token": 857857 },
    { "symbol": "TATAMOTORS", "weight": 0.017, "token": 884737 },
    { "symbol": "NTPC", "weight": 0.016, "token": 2977281 },
    { "symbol": "TITAN", "weight": 0.015, "token": 897537 },
    { "symbol": "ULTRACEMCO", "weight": 0.014, "token": 2952193 }
  ]
}
```
Tokens are placeholders — Day 3 first task is a one-shot script (`scripts/resolve-constituent-tokens.js`) that calls `kite.getInstruments('NSE')` and writes back resolved tokens.

### Create: `src/data-sources/constituents.js`
```javascript
import VolumeProfileEngine from '../analytics/volume-profile.js';
import constituentsCfg from '../../config/nifty-constituents.json' with { type: 'json' };

export default class ConstituentBreadth {
  constructor(kite, marketData) {
    this.kite = kite;
    this.marketData = marketData;
    this.profiles = new Map(); // symbol → VolumeProfileEngine
    for (const s of constituentsCfg.stocks) {
      this.profiles.set(s.symbol, new VolumeProfileEngine(0.05));
    }
    this.snapshot = { netBuy: 0, netSell: 0, advDecline: 0, breadthScore: 0 };
  }

  /** Subscribe constituents to ticker */
  subscribe(ticker) {
    const tokens = constituentsCfg.stocks.map(s => s.token).filter(Boolean);
    ticker.subscribe(tokens);
  }

  /** Process tick → update individual profile */
  onTick(tick) {
    const stock = constituentsCfg.stocks.find(s => s.token === tick.instrument_token);
    if (!stock) return;
    const profile = this.profiles.get(stock.symbol);
    profile.addTrade({ price: tick.last_price, volume: tick.volume_traded || 0, timestamp: Date.now() });
  }

  /** Compute weighted breadth — call every 60s */
  computeBreadth() {
    let netBuy = 0, netSell = 0, advDecline = 0, weightedScore = 0;
    for (const s of constituentsCfg.stocks) {
      const profile = this.profiles.get(s.symbol);
      const summary = profile.getSummary();
      if (!summary?.poc) continue;

      // Direction: current price vs POC
      const ltp = this.marketData.data.constituentPrices?.[s.symbol] ?? summary.poc;
      const dir = ltp > summary.vah ? 1 : ltp < summary.val ? -1 : 0;

      if (dir > 0) { netBuy += s.weight; advDecline += 1; }
      else if (dir < 0) { netSell += s.weight; advDecline -= 1; }
      weightedScore += dir * s.weight;
    }
    this.snapshot = {
      netBuy: +netBuy.toFixed(3),
      netSell: +netSell.toFixed(3),
      advDecline,
      breadthScore: +weightedScore.toFixed(3)
    };
    return this.snapshot;
  }

  getSnapshot() { return this.snapshot; }
}
```

### Wire into `src/index.js`
```javascript
import ConstituentBreadth from './data-sources/constituents.js';

// Constructor:
this.constituents = new ConstituentBreadth(this.kite, this.marketData);

// In start(), after ticker connect:
this.constituents.subscribe(this.ticker);
this.ticker.on('ticks', (ticks) => {
  for (const t of ticks) this.constituents.onTick(t);
});

// In _evaluationLoop(), every 12 cycles (~60s):
if (this.evalCount % 12 === 0) this.constituents.computeBreadth();
```

### Validation
- Snapshot populates within 2 min of market open
- `breadthScore` swings between ±0.5 on quiet days, ±0.9 on trend days
- Test: synthetic ticks for HDFCBANK + RELIANCE → expect `netBuy ≥ weight sum`

---

## DAY 6 — SOURCE #3: USD/INR SPOT

**Effort**: MEDIUM · **Payoff**: MEDIUM

### Data Source
- **Primary**: `https://query1.finance.yahoo.com/v7/finance/quote?symbols=USDINR=X`
- **Fallback**: NSE FX section scrape (only if Yahoo blocked)

### Create: `src/data-sources/usd-inr.js`
```javascript
import { fetchWithRetry } from './http-client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('UsdInr');
const URL = 'https://query1.finance.yahoo.com/v7/finance/quote?symbols=USDINR=X';

export default class UsdInrTracker {
  constructor() {
    this.cache = { last: null, prevClose: null, change: null, intradayTrend: 'FLAT', ts: null };
  }

  async fetchLatest() {
    try {
      const data = await fetchWithRetry(URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const q = data.quoteResponse?.result?.[0];
      if (!q) return this.cache;
      const last = q.regularMarketPrice;
      const prevClose = q.regularMarketPreviousClose;
      const change = +(last - prevClose).toFixed(4);
      const intradayTrend = change > 0.05 ? 'INR_WEAK' : change < -0.05 ? 'INR_STRONG' : 'FLAT';
      this.cache = { last, prevClose, change, intradayTrend, ts: Date.now() };
    } catch (e) {
      log.warn('USD/INR fetch failed', { error: e.message });
    }
    return this.cache;
  }

  getSnapshot() { return this.cache; }
}
```

Poll every 5 min in `_evaluationLoop`.

### Why It Matters
INR weakness (USDINR ↑) often coincides with FII selling → bearish bias for Nifty. Used as a tilt input in Source #5.

---

## DAY 7 — SOURCE #4: OIL + GOLD

**Effort**: LOW · **Payoff**: LOW-MEDIUM

### Data Source
Yahoo Finance: `BZ=F` (Brent crude), `GC=F` (Gold futures). Same `fetchWithRetry` wrapper.

### Create: `src/data-sources/oil-gold.js`
```javascript
import { fetchWithRetry } from './http-client.js';

const URL = 'https://query1.finance.yahoo.com/v7/finance/quote?symbols=BZ=F,GC=F';

export default class OilGoldTracker {
  constructor() {
    this.cache = { brent: null, gold: null, brentChange: null, goldChange: null, riskOff: false, ts: null };
  }

  async fetchLatest() {
    const data = await fetchWithRetry(URL, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    const results = data.quoteResponse?.result || [];
    const brent = results.find(r => r.symbol === 'BZ=F');
    const gold = results.find(r => r.symbol === 'GC=F');
    if (!brent || !gold) return this.cache;

    const bChg = +((brent.regularMarketPrice - brent.regularMarketPreviousClose) / brent.regularMarketPreviousClose * 100).toFixed(2);
    const gChg = +((gold.regularMarketPrice - gold.regularMarketPreviousClose) / gold.regularMarketPreviousClose * 100).toFixed(2);

    // Risk-off: gold up + oil up sharply (geopolitical) OR gold up + equities likely down
    const riskOff = gChg > 0.5 && (bChg > 1.5 || bChg < -1.5);

    this.cache = {
      brent: brent.regularMarketPrice,
      gold: gold.regularMarketPrice,
      brentChange: bChg,
      goldChange: gChg,
      riskOff,
      ts: Date.now()
    };
    return this.cache;
  }

  getSnapshot() { return this.cache; }
}
```

Poll every 10 min in `_evaluationLoop`.

---

## DAY 8 — SOURCE #5: COMPOSITE FII POSITIONING SCORE

**Effort**: MEDIUM · **Payoff**: MEDIUM

### Goal
Single normalized score ∈ [-1, +1] blending GIFT bias + cash-market FII flows + USD/INR + breadth. Surfaced to probability engine + dashboard ribbon.

### Create: `src/data-sources/fii-composite.js`
```javascript
export default class FiiCompositeScore {
  constructor({ giftNifty, fiiTracker, usdInr, constituents }) {
    this.gift = giftNifty;
    this.fii = fiiTracker;       // existing src/analytics/fii-scraper.js
    this.usd = usdInr;
    this.cons = constituents;
    this.snapshot = { score: 0, components: {}, ts: null };
  }

  compute() {
    const g = this.gift?.getSnapshot();
    const f = this.fii?.getBias?.() || { ratio: 0.5 };
    const u = this.usd?.getSnapshot();
    const c = this.cons?.getSnapshot();

    // Each component normalized to [-1, +1]
    const giftScore = this._mapBias(g?.bias);
    const fiiScore = (f.ratio - 0.5) * 2;
    const usdScore = u?.intradayTrend === 'INR_STRONG' ? 0.5 : u?.intradayTrend === 'INR_WEAK' ? -0.5 : 0;
    const breadthScore = c?.breadthScore || 0;

    // Weighted blend
    const score = +(0.35 * giftScore + 0.30 * fiiScore + 0.15 * usdScore + 0.20 * breadthScore).toFixed(3);

    this.snapshot = {
      score,
      components: { giftScore, fiiScore, usdScore, breadthScore },
      ts: Date.now()
    };
    return this.snapshot;
  }

  _mapBias(bias) {
    return { STRONG_BULL: 1, BULL: 0.5, NEUTRAL: 0, BEAR: -0.5, STRONG_BEAR: -1 }[bias] ?? 0;
  }

  getSnapshot() { return this.snapshot; }
}
```

### Wire into Probability Engine (deferred to Phase 2)
Phase 1 only exposes the score via `getSystemState()`. Phase 2 reads `marketState.fiiComposite` inside `probability-engine.js` feature vector.

---

## DAY 9 — UNIFIED FEATURE BUNDLE + HTTP CLIENT

### Create: `src/data-sources/http-client.js`
```javascript
import { createLogger } from '../utils/logger.js';
const log = createLogger('HttpClient');

export async function fetchWithRetry(url, opts = {}, { retries = 3, backoffMs = 500 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), opts.timeoutMs || 5000);
      const res = await fetch(url, { ...opts, signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      log.debug(`fetch retry ${i + 1}/${retries}`, { url, err: e.message });
      await new Promise(r => setTimeout(r, backoffMs * (i + 1)));
    }
  }
  throw lastErr;
}
```

### Create: `src/data-sources/feature-bundle.js`
```javascript
export default class MacroFeatureBundle {
  constructor(deps) { this.deps = deps; }

  getBundle() {
    return {
      giftNifty: this.deps.giftNifty?.getSnapshot() || null,
      constituents: this.deps.constituents?.getSnapshot() || null,
      usdInr: this.deps.usdInr?.getSnapshot() || null,
      oilGold: this.deps.oilGold?.getSnapshot() || null,
      fiiComposite: this.deps.fiiComposite?.compute() || null
    };
  }
}
```

### Wire into `getSystemState()` in `src/index.js`
```javascript
return {
  // ... existing fields ...
  macro: this.featureBundle.getBundle(),
};
```

---

## DAY 10 — TESTS + DASHBOARD + WFA SMOKE TEST

### Tests
| File | Coverage |
|---|---|
| `tests/data-sources/gift-nifty.test.js` | bias mapping, fallback when token unresolved |
| `tests/data-sources/constituents.test.js` | weighted breadth math, tick routing |
| `tests/data-sources/usd-inr.test.js` | intradayTrend thresholds (mocked fetch) |
| `tests/data-sources/oil-gold.test.js` | riskOff trigger conditions |
| `tests/data-sources/fii-composite.test.js` | weighted blend, missing-component fallback |
| `tests/data-sources/feature-bundle.test.js` | aggregation contract |

Target: ≥ 5 new tests pass → total 74+/74+ pass.

### Dashboard (additive — NO breaking changes)
Add a `MacroRibbon` section in `dashboard/index.html` consuming `liveMacro` state seeded from `init.macro` and the new `macro-update` WS event:
```javascript
// In init handler:
setLiveMacro(msg.macro || null);

// New handler:
case 'macro-update': setLiveMacro(msg.data); break;
```

Bot-side broadcast in `_evaluationLoop` every 60s:
```javascript
if (this.evalCount % 12 === 0) {
  this._broadcastDashboard('macro-update', this.featureBundle.getBundle());
}
```

### WFA Smoke Test
```bash
npm test                                 # ≥ 74/74
npm run wfa 2024-01-01 2024-12-31        # full year, regime+macro composite
```
Expected: completes without errors. Macro features feed through; PF target ≥ 1.0 (Phase 1 doesn't change strategy logic, just exposes data — no PF improvement expected yet).

---

## PHASE 1 FINAL CHECKLIST FOR OPUS 4.7

```
□ Day 1-2: GIFT Nifty
  □ Create src/data-sources/gift-nifty.js
  □ Create src/data-sources/http-client.js
  □ Wire into src/index.js (constructor + start + eval loop)
  □ Test: tests/data-sources/gift-nifty.test.js
  □ Validation: snapshot populated at startup

□ Day 3-5: Constituents
  □ Run scripts/resolve-constituent-tokens.js → fills config/nifty-constituents.json
  □ Create src/data-sources/constituents.js
  □ Subscribe ticker, route ticks
  □ Test: tests/data-sources/constituents.test.js
  □ Validation: breadthScore swings between ±0.9 on trend day

□ Day 6: USD/INR
  □ Create src/data-sources/usd-inr.js (uses http-client)
  □ Wire 5-min poll into _evaluationLoop
  □ Test: tests/data-sources/usd-inr.test.js

□ Day 7: Oil/Gold
  □ Create src/data-sources/oil-gold.js
  □ Wire 10-min poll
  □ Test: tests/data-sources/oil-gold.test.js

□ Day 8: FII Composite
  □ Create src/data-sources/fii-composite.js
  □ Wire compute() in eval loop
  □ Test: tests/data-sources/fii-composite.test.js

□ Day 9: Feature Bundle
  □ Create src/data-sources/feature-bundle.js
  □ Inject into getSystemState() as `macro`
  □ Test: tests/data-sources/feature-bundle.test.js

□ Day 10: Dashboard + WFA + Changelog
  □ Add MacroRibbon to dashboard/index.html
  □ Add macro-update WS event handler
  □ npm test → ≥ 74/74
  □ npm run wfa 2024-01-01 2024-12-31 → completes
  □ Append docs/CHANGELOG.md with Phase 1 session notes
  □ Commit: "Phase 1: Data Expansion — 5 sources + macro bundle"

✅ DONE: Move to Phase 2 (Trend Detection Overhaul)
```

---

## DEPENDENCIES + RISKS

| Risk | Mitigation |
|---|---|
| Yahoo Finance rate-limits | `fetchWithRetry` exponential backoff + 5-min cache TTL |
| Constituent tokens drift on index rebalance | Quarterly check via `resolve-constituent-tokens.js`; log warning if any token resolves to null |
| GIFT Nifty symbol pattern change | Token resolver is pattern-based (`GIFTNIFTY*`) — broad match survives weekly contract rolls |
| Tick volume on 20 constituents bloats logs | Filter constituent ticks out of WS broadcast; only emit aggregated `breadthScore` |
| Phase 2 hasn't wired probability engine yet | Phase 1 stops at `getSystemState()` exposure — no probability-engine surgery this phase |

---

## ACCEPTANCE CRITERIA

- [ ] All 5 sources have a `getSnapshot()` method returning a stable shape
- [ ] `getSystemState().macro` exposes the full bundle without throwing when any source is null/stale
- [ ] Dashboard renders the `MacroRibbon` with all 5 fields
- [ ] `npm test` ≥ 74/74 pass
- [ ] No regression: existing 69 tests still pass
- [ ] WFA window completes without errors on 2024 data
- [ ] CHANGELOG documents what changed and why

---

**Next Spec**: `docs/PHASE-2-TREND-DETECTION.md` — to be authored when Phase 1 is signed off.
