import test from 'node:test';
import assert from 'node:assert';

test('WFA Metrics and Guardrails', async (t) => {
  await t.test('WFOE calculation', () => {
    // wfoe = (oosProfit / isProfit) * (isMonths / oosMonths)
    const isProfit = 10000;
    const oosProfit = 2000;
    const isMonths = 6;
    const oosMonths = 1;

    const wfoe = (oosProfit / isProfit) * (isMonths / oosMonths);
    assert.strictEqual(wfoe.toFixed(2), "1.20");
  });

  await t.test('Guardrails - Profit Factor', () => {
    const isPfPass = 1.4;
    const isPfFail = 1.2;

    assert.ok(isPfPass >= 1.3, 'Should pass');
    assert.ok(!(isPfFail >= 1.3), 'Should fail');
  });

  await t.test('Guardrails - Max Consecutive Losses', () => {
    const isMaxLossPass = 3;
    const isMaxLossFail = 5;

    assert.ok(isMaxLossPass <= 4, 'Should pass');
    assert.ok(!(isMaxLossFail <= 4), 'Should fail');
  });
  
  await t.test('Monthly Edge calculation', () => {
    const isPf = 1.5;
    const maxConsLoss = 3;
    const totalPnl = 12000;
    const tradesLength = 24;
    
    let score = 0;
    if (isPf >= 1.3 && maxConsLoss <= 4) {
      score = (totalPnl / Math.max(1, tradesLength)) * tradesLength;
    }
    
    assert.strictEqual(score, 12000);
  });
});
