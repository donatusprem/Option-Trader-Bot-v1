# Phase 1 — AVWAP + Volume Profile Foundations

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace degenerate spot-fed VWAP/Volume-Profile with futures-fed AVWAP and Volume Profile, fix VP bugs, and prove non-regression on 2022-2023 WFA before any architectural change.

**Architecture:** Keep current pipeline (`directional.evaluateIncremental` → `setupDetector.detect`). Swap inputs only: V5 engine loads futures candles alongside spot, feeds futures bars to AVWAPEngine and VolumeProfile, passes the AVWAP snapshot through to setup-detector, and setup-detector's VWAP gate is replaced by an AVWAP-session gate. No new modules in this phase.

**Tech Stack:** Node.js 20+, native test runner (`node:test`), existing JSON candle files.

**Source spec:** [docs/superpowers/specs/2026-05-02-confluence-signal-architecture-design.md](docs/superpowers/specs/2026-05-02-confluence-signal-architecture-design.md) §5 Phase 1.

---

## File Structure

| File | Action | Responsibility |
|---|---|---|
| `src/analytics/volume-profile.js` | Modify | Fix `_getSentiment` bug; add `update(candle)` overload; add `addCandle(candle)` and prior-session snapshot retention. |
| `src/analytics/backtest-v5.js` | Modify | Load futures candles by timestamp; feed VP and AVWAP from futures bars; instantiate `AVWAPEngine` with session/PDH/PDL anchors; pass AVWAP snapshot to strategy. |
| `src/strategies/directional.js` | Modify | Extend `evaluateIncremental` signature to accept `avwap` param; pass it through to setup-detector. |
| `src/analytics/setup-detector.js` | Modify | Accept `avwap` in `detect`; replace VWAP-on-spot gate with AVWAP-session gate. Keep existing `vwap` param (unused in this phase) for backwards compat. |
| `tests/volume-profile.test.js` | Create | Sentiment with current price, candle overload, prior-session retention. |
| `tests/avwap.test.js` | Create | Single anchor, multi-anchor, zero-volume guard, mid-stream anchor add. |
| `tests/backtest-v5-futures.test.js` | Create | Futures map alignment, basis-aware AVWAP gate, smoke 5-day run. |

---

## Task 1: Fix `_getSentiment` bug in volume-profile.js

**Files:**
- Test: `tests/volume-profile.test.js`
- Modify: `src/analytics/volume-profile.js:84-101`

The bug: `getLevels()` calls `this._getSentiment()` with no argument at line 90, but `_getSentiment(currentPrice)` needs price to classify. Effect: every call returns NEUTRAL.

- [ ] **Step 1: Write the failing test**

Create `tests/volume-profile.test.js`:

```javascript
import test from 'node:test';
import assert from 'node:assert';
import VolumeProfileEngine from '../src/analytics/volume-profile.js';

test('getLevels(currentPrice) returns BULLISH_BIAS when price > POC', () => {
  const vp = new VolumeProfileEngine(0.5);
  // Stack volume so POC = 100
  vp.update(100, 500);
  vp.update(101, 50);
  vp.update(99, 50);

  const levels = vp.getLevels(102);
  assert.strictEqual(levels.poc, 100);
  assert.strictEqual(levels.sentiment, 'BULLISH_BIAS');
});

test('getLevels(currentPrice) returns EXTREME_BEARISH below VAL', () => {
  const vp = new VolumeProfileEngine(0.5);
  for (let p = 95; p <= 105; p += 0.5) vp.update(p, 100);
  vp.update(100, 1000); // dominant POC

  const levels = vp.getLevels(80);
  assert.strictEqual(levels.sentiment, 'EXTREME_BEARISH');
});

test('getLevels() without currentPrice returns NEUTRAL (legacy callers)', () => {
  const vp = new VolumeProfileEngine(0.5);
  vp.update(100, 500);
  const levels = vp.getLevels();
  assert.strictEqual(levels.sentiment, 'NEUTRAL');
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/volume-profile.test.js`
Expected: 2 fails (sentiment === 'NEUTRAL' instead of 'BULLISH_BIAS' / 'EXTREME_BEARISH'), 1 pass.

- [ ] **Step 3: Fix the bug in volume-profile.js**

Modify `src/analytics/volume-profile.js`. Change `getLevels()` (lines 84-92) to accept `currentPrice`:

```javascript
  getLevels(currentPrice) {
    return {
      poc: this.poc,
      vaHigh: this.vaHigh,
      vaLow: this.vaLow,
      totalVolume: this.totalVolume,
      sentiment: this._getSentiment(currentPrice),
    };
  }
```

The `_getSentiment(currentPrice)` body at line 94 already handles `undefined` by returning NEUTRAL — no change needed there.

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/volume-profile.test.js`
Expected: 3 pass.

- [ ] **Step 5: Run full suite to confirm no regression**

Run: `npm test`
Expected: 37/37 (existing 34 + new 3) pass.

- [ ] **Step 6: Commit**

```bash
git add src/analytics/volume-profile.js tests/volume-profile.test.js
git commit -m "fix: pass currentPrice to volume-profile getLevels for live sentiment"
```

---

## Task 2: Add `addCandle(candle)` overload to volume-profile.js

The existing `update(price, volume)` strips OHLC. For futures bars we want the typical price `(H+L+C)/3` weighted by volume. Adding `addCandle()` keeps backward compat and lets V5 stop pre-flattening.

**Files:**
- Test: `tests/volume-profile.test.js`
- Modify: `src/analytics/volume-profile.js`

- [ ] **Step 1: Add failing test**

Append to `tests/volume-profile.test.js`:

```javascript
test('addCandle uses typical price (H+L+C)/3 weighted by volume', () => {
  const vp = new VolumeProfileEngine(0.5);
  // tp = (110 + 90 + 100)/3 = 100, vol = 500
  vp.addCandle({ high: 110, low: 90, close: 100, volume: 500 });
  // tp = (102 + 98 + 100)/3 = 100, vol = 100 — same bucket
  vp.addCandle({ high: 102, low: 98, close: 100, volume: 100 });

  const levels = vp.getLevels(100);
  assert.strictEqual(levels.poc, 100);
  assert.strictEqual(levels.totalVolume, 600);
});

test('addCandle ignores zero-volume bars (spot-NIFTY guard)', () => {
  const vp = new VolumeProfileEngine(0.5);
  vp.addCandle({ high: 110, low: 90, close: 100, volume: 0 });
  vp.addCandle({ high: 110, low: 90, close: 100, volume: undefined });

  const levels = vp.getLevels(100);
  assert.strictEqual(levels.poc, null);
  assert.strictEqual(levels.totalVolume, 0);
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/volume-profile.test.js`
Expected: 2 new tests fail with `vp.addCandle is not a function`.

- [ ] **Step 3: Implement `addCandle`**

Add this method to `VolumeProfileEngine` class in `src/analytics/volume-profile.js`, just below `update`:

```javascript
  /**
   * Volume-weighted update from a full candle. Uses typical price (H+L+C)/3.
   * Skips zero-volume bars — running on volumeless data (spot NIFTY) makes
   * the profile degenerate to a TWAP histogram.
   */
  addCandle(candle) {
    if (!candle) return;
    const vol = candle.volume;
    if (!vol || vol <= 0) return;
    const tp = (candle.high + candle.low + candle.close) / 3;
    this.update(tp, vol);
  }
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/volume-profile.test.js`
Expected: 5 pass.

- [ ] **Step 5: Run full suite**

Run: `npm test`
Expected: 39/39 pass.

- [ ] **Step 6: Commit**

```bash
git add src/analytics/volume-profile.js tests/volume-profile.test.js
git commit -m "feat: addCandle overload on volume-profile uses typical-price weighting"
```

---

## Task 3: AVWAPEngine smoke tests

The engine exists but has no dedicated tests. Lock in its behavior before downstream wiring.

**Files:**
- Create: `tests/avwap.test.js`

- [ ] **Step 1: Write the tests**

Create `tests/avwap.test.js`:

```javascript
import test from 'node:test';
import assert from 'node:assert';
import { AVWAPEngine } from '../src/indicators/avwap.js';

test('single anchor: VWAP equals weighted typical price across bars', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const c2 = { date: '2026-04-30T09:16:00.000Z', high: 105, low: 95, close: 100, volume: 20 };

  eng.addAnchor('session', c1);
  eng.update(c2);

  const snap = eng.snapshot();
  // tp1 = 95, tp2 = 100; cumPV = 95*10 + 100*20 = 2950; cumVol = 30; vwap = 98.333...
  assert.ok(Math.abs(snap.session.vwap - (2950 / 30)) < 1e-9);
  assert.ok(snap.session.bands.upper1 > snap.session.vwap);
  assert.ok(snap.session.bands.lower1 < snap.session.vwap);
});

test('multi-anchor: each anchor independent', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const c2 = { date: '2026-04-30T09:16:00.000Z', high: 105, low: 95, close: 100, volume: 20 };
  const c3 = { date: '2026-04-30T09:17:00.000Z', high: 110, low: 100, close: 105, volume: 30 };

  eng.addAnchor('session', c1);
  eng.update(c2);
  eng.addAnchor('mid', c2); // anchor at c2 — should only see c2 onwards
  eng.update(c3);

  const snap = eng.snapshot();
  // session: avg of c1..c3 weighted by vol
  // mid: avg of c2..c3 weighted by vol
  assert.ok(snap.session.vwap < snap.mid.vwap, 'mid anchor reflects later bars only');
});

test('zero-volume bar is skipped (no NaN, no contribution)', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const cZero = { date: '2026-04-30T09:16:00.000Z', high: 200, low: 200, close: 200, volume: 0 };

  eng.addAnchor('session', c1);
  eng.update(cZero);

  const snap = eng.snapshot();
  assert.strictEqual(snap.session.vwap, 95); // unchanged by zero-vol bar
});

test('removeAnchor drops snapshot key', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };

  eng.addAnchor('session', c1);
  assert.ok('session' in eng.snapshot());
  eng.removeAnchor('session');
  assert.ok(!('session' in eng.snapshot()));
});

test('list returns active anchor names', () => {
  const eng = new AVWAPEngine();
  const c = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  eng.addAnchor('a', c);
  eng.addAnchor('b', c);
  assert.deepStrictEqual(eng.list().sort(), ['a', 'b']);
});
```

- [ ] **Step 2: Run tests to verify they pass**

Run: `node --test tests/avwap.test.js`
Expected: 5 pass (the engine already implements the behavior — these tests document and lock it).

- [ ] **Step 3: Run full suite**

Run: `npm test`
Expected: 44/44 pass.

- [ ] **Step 4: Commit**

```bash
git add tests/avwap.test.js
git commit -m "test: lock AVWAPEngine behavior — anchors, multi-anchor, zero-vol guard"
```

---

## Task 4: Load futures candles by timestamp in V5 engine

The futures file is `data_bank/historical/nifty_fut_continuous_minute_wfa.json` (123,949 candles, OI included). Load it into a Map keyed by ISO timestamp string so each spot bar can find its futures peer in O(1).

**Files:**
- Test: `tests/backtest-v5-futures.test.js`
- Modify: `src/analytics/backtest-v5.js`

- [ ] **Step 1: Write the failing test**

Create `tests/backtest-v5-futures.test.js`:

```javascript
import test from 'node:test';
import assert from 'node:assert';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';

test('_loadFutures returns a Map keyed by ISO timestamp string', () => {
  const eng = new BacktestEngineV5(null, class {});
  const map = eng._loadFutures();
  assert.ok(map instanceof Map);
  assert.ok(map.size > 0, 'futures map should have candles');

  // Pick any key and verify the value is a candle with OHLC + volume
  const firstKey = map.keys().next().value;
  const c = map.get(firstKey);
  assert.ok(typeof c.high === 'number');
  assert.ok(typeof c.low === 'number');
  assert.ok(typeof c.close === 'number');
  assert.ok(c.volume >= 0);
});

test('_loadFutures returns empty Map if file missing', () => {
  const eng = new BacktestEngineV5(null, class {});
  // Monkey-patch path so the file lookup fails
  const orig = eng._futuresPath;
  eng._futuresPath = '/nonexistent/path.json';
  const map = eng._loadFutures();
  assert.ok(map instanceof Map);
  assert.strictEqual(map.size, 0);
  eng._futuresPath = orig;
});
```

- [ ] **Step 2: Run test to verify failure**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: fails — `_loadFutures` not defined.

- [ ] **Step 3: Implement `_loadFutures`**

Modify `src/analytics/backtest-v5.js`. Add this method below `_loadVix` (around line 268):

```javascript
  _loadFutures() {
    const p = this._futuresPath || path.resolve(`data_bank/historical/nifty_fut_continuous_minute_wfa.json`);
    const map = new Map();
    if (!existsSync(p)) return map;
    const data = JSON.parse(readFileSync(p, 'utf8')).candles;
    for (const c of data) {
      // Spot file timestamps are stored as `YYYY-MM-DDTHH:MM:SS.000Z` strings;
      // futures file uses `YYYY-MM-DDTHH:MM:SS+0530`. Normalize both to the
      // same Date.toISOString() form so spot-bar lookups hit on key equality.
      const iso = new Date(c.date).toISOString();
      map.set(iso, {
        date: new Date(c.date),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume || 0,
        oi: c.oi || 0,
      });
    }
    return map;
  }
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: 2 pass.

- [ ] **Step 5: Commit**

```bash
git add src/analytics/backtest-v5.js tests/backtest-v5-futures.test.js
git commit -m "feat: load continuous-futures candles by ISO timestamp in V5 engine"
```

---

## Task 5: Feed futures bars to VolumeProfile in V5 main loop

Stop feeding spot bars (volume = 0) to volume profile. Look up the futures peer and feed that.

**Files:**
- Test: `tests/backtest-v5-futures.test.js`
- Modify: `src/analytics/backtest-v5.js:50-95`

- [ ] **Step 1: Add failing test**

Append to `tests/backtest-v5-futures.test.js`:

```javascript
test('V5 run on 1 day of 2022 produces non-zero volume-profile volume', async () => {
  const FakeStrategy = class {
    constructor() { this.setupDetector = { rejectionCounts: {} }; }
    async evaluateIncremental() { return null; }
    setCapital() {}
  };
  const eng = new BacktestEngineV5({ getProfile: () => ({}) }, FakeStrategy);

  // Pick a date we know has futures data (2022-01-03 is the first day in aeron7)
  const result = await eng.run({
    fromDate: '2022-01-03',
    toDate: '2022-01-03',
    interval: 'minute',
    capital: 100000,
  });

  // We expose vpTotalVolume as a diagnostic (see impl).
  assert.ok(result.diagnostics && result.diagnostics.vpTotalVolume > 0,
    `expected vpTotalVolume > 0 but got ${result.diagnostics?.vpTotalVolume}`);
});
```

- [ ] **Step 2: Run test — expect failure**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: assertion fails — diagnostics.vpTotalVolume missing or 0.

- [ ] **Step 3: Wire futures into the V5 loop**

In `src/analytics/backtest-v5.js`:

(a) Add to the constructor section near other `_load*` calls (just after line 60 where `vixMap` is loaded):

```javascript
    const futuresMap = this._loadFutures();
```

(b) Replace line 95 (`volumeProfile.update(bar.close, bar.volume);`) with:

```javascript
      // Volume profile and AVWAP run on FUTURES bars (real volume).
      // Spot has no tape — feeding it volumeless bars made VP/VWAP degenerate.
      const futBar = futuresMap.get(barDateFull) || null;
      if (futBar) volumeProfile.addCandle(futBar);
```

(c) Add to the return object at line 187 (extend, do not replace):

```javascript
    const metrics = this._computeMetrics(trades, capital);
    return {
      trades,
      metrics,
      rejections: {
        setup: strategy.setupDetector.rejectionCounts,
        engine: engineRejections,
      },
      diagnostics: {
        vpTotalVolume: volumeProfile.totalVolume,
        futuresMapSize: futuresMap.size,
      },
    };
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: 3 pass.

- [ ] **Step 5: Run full suite**

Run: `npm test`
Expected: 47/47 pass.

- [ ] **Step 6: Commit**

```bash
git add src/analytics/backtest-v5.js tests/backtest-v5-futures.test.js
git commit -m "feat: feed V5 volume-profile from futures bars instead of volumeless spot"
```

---

## Task 6: Instantiate AVWAPEngine in V5 with session/PDH/PDL anchors

Phase-1 anchor scope: `session` (resets daily at first 09:15 bar) plus PDH/PDL anchors (registered at session start from prior day's high/low). Structural anchors (BoS, sweep) are deferred to Phase 2 with the ContextEngine.

**Files:**
- Test: `tests/backtest-v5-futures.test.js`
- Modify: `src/analytics/backtest-v5.js`

- [ ] **Step 1: Add failing test**

Append to `tests/backtest-v5-futures.test.js`:

```javascript
test('V5 run produces avwap snapshot keys session/pdh/pdl', async () => {
  const captured = [];
  const FakeStrategy = class {
    constructor() { this.setupDetector = { rejectionCounts: {} }; }
    async evaluateIncremental(args) {
      if (args.avwap) captured.push(Object.keys(args.avwap));
      return null;
    }
    setCapital() {}
  };
  const eng = new BacktestEngineV5({ getProfile: () => ({}) }, FakeStrategy);

  await eng.run({
    fromDate: '2022-01-04', // second day so PDH/PDL exist
    toDate: '2022-01-04',
    interval: 'minute',
    capital: 100000,
  });

  // Find any call where all three anchors are present
  const found = captured.find(keys =>
    keys.includes('session') && keys.includes('pdh') && keys.includes('pdl')
  );
  assert.ok(found, `expected session+pdh+pdl in some call; got samples: ${JSON.stringify(captured.slice(0,3))}`);
});
```

- [ ] **Step 2: Run test — expect failure**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: fails — `args.avwap` undefined.

- [ ] **Step 3: Wire AVWAPEngine in V5**

In `src/analytics/backtest-v5.js`:

(a) Add import at top (after line 13):

```javascript
import { AVWAPEngine } from '../indicators/avwap.js';
```

(b) Inside `run()`, just below `const volumeProfile = new VolumeProfile(0.5);` (line 52), add:

```javascript
    const avwap = new AVWAPEngine();
```

(c) Add a daily anchor manager. Track previous-day high/low across the loop — initialize before the loop (around line 76, before `const trades = [];`):

```javascript
    let prevDayHigh = null, prevDayLow = null;
    let curDayHigh = -Infinity, curDayLow = Infinity;
    let curDayDate = null;
```

(d) At the top of the simulation loop (just after `const futBar = futuresMap.get(barDateFull) || null;` from Task 5), add anchor management:

```javascript
      // Daily roll: when date changes, promote curDay → prevDay and seed anchors
      if (futBar) {
        if (curDayDate && barDate !== curDayDate) {
          prevDayHigh = curDayHigh;
          prevDayLow = curDayLow;
          curDayHigh = -Infinity;
          curDayLow = Infinity;
        }
        if (barDate !== curDayDate) {
          // First futures bar of the day — re-seed anchors
          avwap.clear();
          avwap.addAnchor('session', futBar);
          if (prevDayHigh != null) {
            avwap.addAnchor('pdh', { ...futBar, high: prevDayHigh, low: prevDayHigh, close: prevDayHigh });
          }
          if (prevDayLow != null) {
            avwap.addAnchor('pdl', { ...futBar, high: prevDayLow, low: prevDayLow, close: prevDayLow });
          }
          curDayDate = barDate;
        }
        avwap.update(futBar);
        curDayHigh = Math.max(curDayHigh, futBar.high);
        curDayLow = Math.min(curDayLow, futBar.low);
      }
```

Place this block right after the `if (futBar) volumeProfile.addCandle(futBar);` line.

(e) Pass `avwap` snapshot through to the strategy. Find the `await strategy.evaluateIncremental({...})` call (around line 164) and extend the args:

```javascript
        const rec = await strategy.evaluateIncremental({
          view,
          vwap: vwapState,
          smc: smcState,
          vix: currentVix,
          fii: mockMarketData.data.fiiBias,
          avwap: avwap.snapshot(),
        });
```

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: 4 pass.

- [ ] **Step 5: Run full suite**

Run: `npm test`
Expected: 47/47 pass (no count change — Task 6 added 1 test but Task 5 also added 1, total still 47 since the prior count was 47 after Task 5).

Actually verify count by running. If `npm test` reports 48 with all green, we're good.

- [ ] **Step 6: Commit**

```bash
git add src/analytics/backtest-v5.js tests/backtest-v5-futures.test.js
git commit -m "feat: AVWAP session/PDH/PDL anchors fed by futures bars in V5"
```

---

## Task 7: Plumb `avwap` through `directional.evaluateIncremental`

Strategy receives the snapshot and forwards it to `setupDetector.detect`. Pure plumbing — no logic changes.

**Files:**
- Modify: `src/strategies/directional.js:398-416`

- [ ] **Step 1: Extend `evaluateIncremental` signature**

In `src/strategies/directional.js`, modify line 398:

```javascript
  async evaluateIncremental({ view, vwap, smc, vix, fii, avwap }) {
```

Then modify the `setupDetector.detect` call at line 410-416:

```javascript
    const setup = this.setupDetector.detect({ 
      view, 
      structure, 
      preMarket: { fii_sentiment: fii?.sentiment }, 
      vwap, 
      smc,
      avwap,
    });
```

- [ ] **Step 2: Run full suite to confirm no regression**

Run: `npm test`
Expected: same count green (48 from Task 6). Plumbing-only change.

- [ ] **Step 3: Commit**

```bash
git add src/strategies/directional.js
git commit -m "feat: forward avwap snapshot through directional.evaluateIncremental"
```

---

## Task 8: Replace VWAP-on-spot gate with AVWAP-session gate in setup-detector

Current gate at [setup-detector.js:144-151](src/analytics/setup-detector.js#L144-L151) compares `spot < vwap.vwap`. Replace with a comparison against the session AVWAP from futures, with a basis tolerance to avoid spot-vs-futures rounding.

**Files:**
- Test: `tests/backtest-v5-futures.test.js`
- Modify: `src/analytics/setup-detector.js:69, 143-151`

- [ ] **Step 1: Write the failing test**

Append to `tests/backtest-v5-futures.test.js`:

```javascript
test('AVWAP gate rejects BUY_CALL when spot is materially below session AVWAP', async () => {
  const SetupDetector = (await import('../src/analytics/setup-detector.js')).default;
  const det = new SetupDetector();

  const view = {
    m1: [{ close: 17000, high: 17005, low: 16995, open: 17000 }],
    m5: [], m15: [],
  };
  const structure = {
    htf: { bias: 'BULL', structure: 'TREND_UP' },
    mtf: { fvgs: [], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_CALL', type: 'engulf', invalidation: 16980 } },
  };
  const avwap = {
    session: { vwap: 17100, sd: 5, bands: { upper1: 17105, lower1: 17095, upper2: 17110, lower2: 17090 }, anchoredAt: '2022-01-04T09:15:00Z', anchorPrice: 17050 },
  };

  const result = det.detect({ view, structure, preMarket: {}, vwap: null, smc: null, avwap });
  assert.strictEqual(result.setup, null);
  assert.match(result.reason, /AVWAP/);
});

test('AVWAP gate within basis-tolerance does not reject', async () => {
  const SetupDetector = (await import('../src/analytics/setup-detector.js')).default;
  const det = new SetupDetector();

  // spot 17095, session AVWAP 17100 — diff = 5pt = 0.029% < 0.10% tolerance
  const view = {
    m1: [{ close: 17095, high: 17100, low: 17090, open: 17095 }],
    m5: [], m15: [],
  };
  const structure = {
    htf: { bias: 'BULL', structure: 'TREND_UP' },
    mtf: { fvgs: [], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_CALL', type: 'engulf', invalidation: 17075 } },
  };
  const avwap = {
    session: { vwap: 17100, sd: 3, bands: { upper1: 17103, lower1: 17097, upper2: 17106, lower2: 17094 }, anchoredAt: '...', anchorPrice: 17050 },
  };

  const result = det.detect({ view, structure, preMarket: {}, vwap: null, smc: null, avwap });
  // Should pass the AVWAP gate; will still reject for "MTF no-zone" (no zones), but
  // the rejection reason must NOT be AVWAP.
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP/);
  }
});
```

- [ ] **Step 2: Run test — expect failure**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: first new test fails because the existing VWAP gate uses the old `vwap` param. The reason will not include "AVWAP".

- [ ] **Step 3: Replace the VWAP gate**

In `src/analytics/setup-detector.js`:

(a) Modify the `detect` signature at line 69:

```javascript
  detect({ view, structure, preMarket, vwap, smc, avwap }) {
```

(b) Replace the VWAP gate block (lines 143-151) with:

```javascript
    // ─── Gate 4: AVWAP Confluence (futures-fed, session anchor) ──────────
    // Replaces the previous spot-VWAP gate. Spot has no tape, so spot-VWAP
    // was a TWAP in disguise. Session AVWAP from continuous futures is the
    // real liquidity-weighted reference. Basis tolerance (0.10% of spot)
    // accounts for spot-vs-futures premium without giving up the gate.
    const sessionAvwap = avwap?.session?.vwap;
    if (sessionAvwap && spot) {
      const tol = spot * 0.001; // 0.10%
      if (directionIsBull && spot < sessionAvwap - tol) {
        return this._reject(`AVWAP CONFLICT: BUY_CALL spot ${spot.toFixed(0)} < session AVWAP ${sessionAvwap.toFixed(0)} - tol`);
      }
      if (!directionIsBull && spot > sessionAvwap + tol) {
        return this._reject(`AVWAP CONFLICT: BUY_PUT spot ${spot.toFixed(0)} > session AVWAP ${sessionAvwap.toFixed(0)} + tol`);
      }
    }
```

The legacy `vwap` param is now unused but kept in the signature for backwards compatibility with `directional.js`'s non-incremental path (line 135), which still passes it.

- [ ] **Step 4: Run test to verify pass**

Run: `node --test tests/backtest-v5-futures.test.js`
Expected: 6 pass.

- [ ] **Step 5: Run full suite**

Run: `npm test`
Expected: All previous passes + 2 new = 50/50 (verify count is monotonic green).

- [ ] **Step 6: Commit**

```bash
git add src/analytics/setup-detector.js tests/backtest-v5-futures.test.js
git commit -m "feat: replace setup-detector VWAP-on-spot gate with AVWAP-session-on-futures"
```

---

## Task 9: Smoke WFA non-regression check

Run the existing 4-combo smoke against 2022-2023 with new pipeline; verify it completes and that AVWAP rejections appear in the diagnostic counters.

**Files:**
- Run only — no edits.

- [ ] **Step 1: Run the smoke WFA**

Run: `npm run wfa -- --smoke` (or whatever the existing smoke flag is — see `scripts/run-wfa.js`).

If no smoke flag exists, run:

```bash
node scripts/run-wfa.js --years=2022,2023 --max-windows=2 --workers=2 --combos=4
```

(Inspect `scripts/run-wfa.js` for the actual flag names; substitute equivalents.)

- [ ] **Step 2: Inspect output**

Look for:
- Process completes without crash.
- `aggRejections.setup.AVWAP` (or similar bucket) is non-zero — proof the gate fires.
- Window-level PnL is within ±20% of baseline (Session 6 noted the 4-combo smoke is degenerate, so we're checking non-explosion, not lift).

- [ ] **Step 3: If smoke shows total trades = 0**

That likely means AVWAP gate is over-rejecting. Lower tolerance from `0.001` to `0.002` (0.20%) in setup-detector.js and re-run. Document the change reason in the commit message.

- [ ] **Step 4: Commit a CHANGELOG note with the smoke result**

Append a sub-section to the Session 7 CHANGELOG entry (or start a Session 8 entry if a day boundary has passed):

```markdown
### Phase 1 smoke result

- WFA 2022-2023 smoke (4-combo × 2-window): completed in [N]s, [M] trades, AVWAP rejections [X], no crash.
- VP totalVolume per window: [Y] (was 0 before; futures wiring confirmed).
- Pipeline non-regression: [pass/fail].
```

```bash
git add docs/CHANGELOG.md
git commit -m "docs: log Phase 1 WFA smoke result"
```

---

## Task 10: Phase 1 done — handoff to Phase 2 brainstorm

- [ ] **Step 1: Verify exit criteria**

From spec §5 Phase 1:
- Smoke-run WFA shows non-zero VWAP-rejection variance ✓ (Task 9)
- 2022-2023 PnL within ±10% of baseline ✓ (Task 9 — but note ±20% from this plan; if tighter is needed, raise it as a finding)

- [ ] **Step 2: Update CHANGELOG with Phase 1 closure note**

Add a "Phase 1 closed" line to the Session entry pointing to the next-phase spec section §5 Phase 2.

- [ ] **Step 3: Commit**

```bash
git add docs/CHANGELOG.md
git commit -m "docs: close Phase 1 — AVWAP/VP foundations live, ready for Phase 2"
```

- [ ] **Step 4: Stop and notify**

Phase 2 (`ContextEngine` + `ConfluenceDetector`) starts in a fresh session with its own brainstorming-skill pass to refine the architecture against what we learned in Phase 1's smoke result.

---

## Self-review checklist (run after writing the plan)

- [x] Spec §5 Phase 1 fully covered: VP bug fix (Task 1), composite groundwork (Task 2 — naked POC retention deferred to Phase 2 since Phase 1's interim architecture doesn't need it yet — flagged), AVWAP wiring (Tasks 5-6), VWAP gate replacement (Tasks 7-8), WFA smoke (Task 9). Naked POC retention is intentionally deferred — it's only needed once `ConfluenceDetector` consumes prior-session POCs in Phase 2; surfacing this in plan §"What this plan does NOT do" below.
- [x] No placeholders. Every code block contains real code.
- [x] Type consistency: `addCandle({high, low, close, volume})` is consistent across volume-profile changes; `avwap.session.vwap` consistent across V5/directional/setup-detector.
- [x] Type consistency check on `avwap` snapshot shape: `{ session: { vwap, sd, bands: { upper1, lower1, upper2, lower2 }, anchoredAt, anchorPrice, meta } }` — matches what `AVWAPEngine.snapshot()` produces (verified against [src/indicators/avwap.js:79-98](src/indicators/avwap.js#L79-L98)).

## What this plan does NOT do (intentional Phase 1 scope)

- No `ContextEngine` or `ConfluenceDetector` modules — Phase 2.
- No naked-POC tracking across sessions — Phase 2 (ConfluenceDetector consumes it).
- No structural anchors (BoS, sweep, VIX-spike) on AVWAP — Phase 2.
- No OI integration — Phase 3.
- No XGBoost — Phase 4 if at all.
- No regime-detector changes — separate spec if Phase 2 evidence motivates it.
