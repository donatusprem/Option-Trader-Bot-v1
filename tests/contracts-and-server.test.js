import test from 'node:test';
import assert from 'node:assert/strict';
import { OptionsChainBuilder } from '../src/core/options-chain.js';
import { MarketDataEngine } from '../src/core/market-data.js';
import { KiteClient } from '../src/core/kite-client.js';
import { LiveOrderGateway } from '../src/execution/live-order-gateway.js';
import { optionRoundTripCharges } from '../src/utils/charges.js';
import { isAllowedOrigin } from '../src/dashboard-server.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import defaultConfig from '../config/default.json' with { type: 'json' };

const contract = (expiry, strike, type, token) => ({
  name: 'NIFTY', expiry, strike, instrument_type: type, lot_size: 65, instrument_token: token, tradingsymbol: `X${expiry}${strike}${type}`,
});

test('chain uses the exchange contract list: real expiry (holiday shift), lot size, symbol and token', async () => {
  const quoted = [];
  const kite = {};
  const md = { data: { niftySpot: 25300 }, fetchOptionQuotes: async s => { quoted.push(...s); return new Map(s.map(x => [x, { ltp: 100, bidPrice: 99, askPrice: 101, oi: 1 }])); } };
  const instruments = { getExchange: async () => [
    contract('2020-01-07', 25300, 'CE', 1),   // already expired
    contract('2099-03-02', 25300, 'CE', 42),  // Monday, because Tuesday is a holiday
    contract('2099-03-10', 25300, 'CE', 43),
  ] };
  const chain = new OptionsChainBuilder(kite, md, { instruments });
  await chain.buildChain();
  assert.deepEqual(quoted, ['NFO:X2099-03-0225300CE']);
  assert.equal(chain.currentLotSize, 65);
  assert.equal(chain.chain.get(25300).CE.instrument_token, 42);
  assert.equal(chain.currentExpiry.toISOString(), '2099-03-02T10:00:00.000Z');
});

test('without the contract list no chain is built in live use', async () => {
  const md = { data: { niftySpot: 25300 }, fetchOptionQuotes: async () => new Map() };
  const chain = new OptionsChainBuilder({}, md, { instruments: { getExchange: async () => { throw new Error('down'); } } });
  assert.equal((await chain.buildChain()).size, 0);
});

test('Nifty lot size default matches the exchange (65)', () => assert.equal(defaultConfig.instrument.lotSize, 65));

test('position sizing uses the contract lot size', () => {
  const s = new DirectionalStrategy({ currentLotSize: 10 }, { data: {} });
  s.setCapital(100000);
  // risk 1% = ₹1000; 100 pts × 0.5 delta × 10 = ₹500 a lot → 2 lots (would be 0 → fallback 1 at 65)
  assert.equal(s._calculatePositionSize(100, 25200, 25300, 0.5).lots, 2);
});

test('a failed quote refresh keeps the last known prices instead of wiping them', async () => {
  const md = new MarketDataEngine({ getQuotes: async () => { throw new Error('down'); } });
  md.data.optionsQuotes.set(777, { ltp: 5 }); md.data.optionsQuotes.set('NFO:A', { ltp: 6 });
  await md.fetchOptionQuotes(['NFO:A']);
  assert.equal(md.data.optionsQuotes.get(777).ltp, 5);
  assert.equal(md.data.optionsQuotes.get('NFO:A').ltp, 6);
});

test('market orders carry market protection; limit orders do not', async () => {
  const kite = new KiteClient({ apiKey: 'k', accessToken: 't' });
  const sent = [];
  kite._request = async (m, e, body) => { sent.push(body); return {}; };
  await kite.placeOrder({ tradingsymbol: 'A', transactionType: 'BUY', quantity: 1 });
  await kite.placeOrder({ tradingsymbol: 'A', transactionType: 'BUY', quantity: 1, orderType: 'LIMIT', price: 5 });
  assert.equal(sent[0].market_protection, -1);
  assert.equal(sent[1].market_protection, undefined);
});

test('a network failure is "unknown", a broker refusal is not', async () => {
  const make = msg => new LiveOrderGateway({ placeOrder: async () => { throw new Error(msg); }, getOrders: async () => [] });
  const order = { symbol: 'NFO:A', side: 'BUY', quantity: 65, tag: 'T' };
  await assert.rejects(make('fetch failed').placeMarket(order), e => e.unknown === true);
  await assert.rejects(make('Kite API: Insufficient funds').placeMarket(order), e => !e.unknown);
});

test('round-trip charges for one lot at ₹200 match the Zerodha rate card', () => {
  // brokerage 40, STT 19.5, exchange 9.24, SEBI 0.03, stamp 0.39, GST 8.87
  assert.ok(Math.abs(optionRoundTripCharges(200, 200, 65) - 78.02) < 0.05);
});

test('backtest pays the same charges as paper and live, plus the bid-ask spread', () => {
  const engine = new BacktestEngineV5({}, null);
  const t = engine._closeTrade({ entryPrice: 200, quantity: 65, timestamp: '2026-01-01' }, 200, '2026-01-01', 'x', 1);
  assert.equal(t.chargesPaid, optionRoundTripCharges(200, 200, 65));
  assert.equal(t.slippagePaid, 65); // 0.25% each way on ₹200 × 65
});

test('only the dashboard itself may send commands', () => {
  assert.equal(isAllowedOrigin(undefined, 'localhost:3006'), true);               // curl / same-origin GET
  assert.equal(isAllowedOrigin('http://localhost:3006', 'localhost:3006'), true);
  assert.equal(isAllowedOrigin('http://localhost:3006', 'localhost:3002'), true); // WebSocket port
  assert.equal(isAllowedOrigin('https://evil.example', 'localhost:3006'), false);
  assert.equal(isAllowedOrigin('null', 'localhost:3006'), false);
});
