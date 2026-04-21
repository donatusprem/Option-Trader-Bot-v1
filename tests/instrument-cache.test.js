import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseCsvLine } from '../src/core/instrument-cache.js';

test('parseCsvLine handles quoted commas', () => {
  assert.deepEqual(parseCsvLine('1,"NIFTY, TEST",CE'), ['1', 'NIFTY, TEST', 'CE']);
});

test('parseCsv maps Kite instrument rows', () => {
  const rows = parseCsv([
    'instrument_token,tradingsymbol,name,expiry,strike,instrument_type',
    '123,NIFTY2642124000CE,"NIFTY",2026-04-21,24000,CE'
  ].join('\n'));

  assert.equal(rows.length, 1);
  assert.equal(rows[0].tradingsymbol, 'NIFTY2642124000CE');
  assert.equal(rows[0].name, 'NIFTY');
});
