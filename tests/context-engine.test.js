import test from 'node:test';
import assert from 'node:assert/strict';
import { ContextEngine } from '../src/analytics/context-engine.js';

function makeCandle(dateStr, price = 24000, volume = 1000) {
  return {
    date: new Date(dateStr),
    open: price,
    high: price + 10,
    low: price - 10,
    close: price,
    volume
  };
}

test('ContextEngine Anchor Lifecycle', async (t) => {
  const engine = new ContextEngine({ vixWindowBars: 5 }); // Short window for testing

  await t.test('Session roll and static anchors', () => {
    // Day 1
    const c1 = makeCandle('2026-05-01T03:45:00Z', 24000); // 09:15 IST
    engine.update({ futuresCandle: c1 });

    let snapshot = engine.snapshot();
    assert.ok(snapshot.avwap.session, 'Should have session anchor');
    assert.equal(snapshot.avwap.session.anchorPrice, 24000);

    // Opening Range (09:30 IST = 04:00 UTC)
    const c2 = makeCandle('2026-05-01T04:00:00Z', 24100);
    engine.update({ futuresCandle: c2 });

    snapshot = engine.snapshot();
    assert.ok(snapshot.avwap.or_high, 'Should have or_high anchor');
    assert.ok(snapshot.avwap.or_low, 'Should have or_low anchor');
    assert.equal(snapshot.avwap.or_high.anchorPrice, 24110); // high of c2
  });

  await t.test('BoS and Sweep anchors', () => {
    const c3 = makeCandle('2026-05-01T04:05:00Z', 24200);
    const structure = {
      htf: { lastBoS: { direction: 'BULL', level: 24150 } },
      mtf: { sweeps: [{ type: 'BULL', sweptLevel: 24050 }] }
    };

    engine.update({ futuresCandle: c3, structure });
    let snapshot = engine.snapshot();

    assert.ok(snapshot.avwap.last_bos_bull, 'Should have bos anchor');
    assert.equal(snapshot.avwap.last_bos_bull.anchorPrice, 24150);
    assert.ok(snapshot.avwap.last_sweep, 'Should have sweep anchor');
    assert.equal(snapshot.avwap.last_sweep.anchorPrice, 24050);
  });

  await t.test('VIX Spike detection', () => {
    // Fill buffer with 15
    for (let i = 0; i < 5; i++) {
      engine.update({ futuresCandle: makeCandle('2026-05-01T04:10:00Z'), vix: 15 });
    }
    assert.equal(engine.vixSpikeActive, false);

    // Spike to 35 (Mean~19, SD~8, Threshold~35)
    engine.update({ futuresCandle: makeCandle('2026-05-01T04:15:00Z'), vix: 35 });
    assert.equal(engine.vixSpikeActive, true);

    let snapshot = engine.snapshot();
    assert.ok(snapshot.avwap.vix_spike, 'Should have vix_spike anchor');
  });
});

test('ContextEngine Naked POC Tracker', async (t) => {
  const engine = new ContextEngine({ vpHistoryDays: 2 });

  await t.test('Session roll saves POC', () => {
    // Day 1: Price 24000
    engine.update({ futuresCandle: makeCandle('2026-05-01T03:45:00Z', 24000, 1000) });
    engine.update({ futuresCandle: makeCandle('2026-05-01T04:00:00Z', 24000, 1000) });

    // Day 2 Roll
    engine.update({ futuresCandle: makeCandle('2026-05-02T03:45:00Z', 25000, 1000) });

    let snapshot = engine.snapshot();
    assert.equal(snapshot.vp.naked.length, 1, 'Should have 1 naked POC from yesterday');
    assert.equal(snapshot.vp.naked[0].poc, 24000);
  });

  await t.test('POC tagging', () => {
    // Price moves to touch 24000
    engine.update({ futuresCandle: makeCandle('2026-05-02T04:00:00Z', 24000, 1000) });

    let snapshot = engine.snapshot();
    assert.equal(snapshot.vp.naked.length, 0, 'Naked POC should be tagged and removed');
  });
});
