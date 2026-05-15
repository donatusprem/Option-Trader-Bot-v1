import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createLogger } from '../src/utils/logger.js';
import { parseCsv } from '../src/core/instrument-cache.js';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('OilGold-Fetch');
const OUT_DIR = path.resolve('data_bank/macro');
const HISTORY_FILE = path.join(OUT_DIR, 'oil_gold_daily_history.json');
const SINCE = '2020-01-01';
const MAX_DAYS = 1950;

async function fetchChunk(kite, token, from, to) {
  return kite.getHistoricalData(token, 'day', from, to, false);
}

async function main() {
  const mode = process.argv.includes('--history') ? 'history' : 'update';
  log.info(`Oil & Gold Daily Fetcher — mode: ${mode}`);

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  let accessToken = kite.accessToken;
  if (!accessToken) {
    log.info('Generating Kite session...');
    accessToken = await authenticator.generateSession();
    kite.setAccessToken(accessToken);
  }

  const mcxCsv = await kite.getInstrumentsCsv('MCX');
  const mcxInstruments = parseCsv(mcxCsv);
  const crudeIdx = mcxInstruments.find(i => i.tradingsymbol === 'MCXCRUDEX' && !i.expiry);
  const goldIdx = mcxInstruments.find(i => i.tradingsymbol === 'MCXGOLDEX' && !i.expiry);

  const results = {};

  for (const [key, instrument] of [['crude', crudeIdx], ['gold', goldIdx]]) {
    if (!instrument) { log.warn(`${key.toUpperCase()} index not found on MCX — skipping`); continue; }
    log.info(`Fetching ${key}: ${instrument.tradingsymbol} (token ${instrument.instrument_token})`);

    const allRecords = {};
    const today = new Date().toISOString().split('T')[0];
    let from = SINCE;

    while (from < today) {
      const to = new Date(from);
      to.setDate(to.getDate() + MAX_DAYS);
      const toStr = to.toISOString().split('T')[0] > today ? today : to.toISOString().split('T')[0];
      try {
        const data = await fetchChunk(kite, instrument.instrument_token, from, toStr);
        if (data?.candles?.length) {
          for (const [date, o, h, l, c, v] of data.candles) {
            const d = new Date(date).toISOString().split('T')[0];
            allRecords[d] = { close: +c.toFixed(2) };
          }
          log.info(`  Chunk ${from}→${toStr}: ${data.candles.length} candles`);
        }
        from = new Date(new Date(from).setDate(new Date(from).getDate() + MAX_DAYS + 1)).toISOString().split('T')[0];
      } catch (e) {
        log.warn(`  Chunk failed: ${e.message} — stopping`);
        break;
      }
    }
    results[key] = allRecords;
  }

  if (Object.keys(results).every(k => Object.keys(results[k]).length === 0)) {
    log.warn('No commodity data fetched — exiting gracefully');
    return;
  }

  const existing = existsSync(HISTORY_FILE) ? JSON.parse(readFileSync(HISTORY_FILE, 'utf8')) : {};
  for (const key of Object.keys(results)) {
    if (!existing[key]) existing[key] = {};
    for (const [d, r] of Object.entries(results[key])) {
      if (!existing[key][d]) existing[key][d] = r;
    }
    const entries = Object.entries(existing[key]).sort((a, b) => a[0].localeCompare(b[0])).slice(-1095);
    existing[key] = Object.fromEntries(entries);
  }

  writeFileSync(HISTORY_FILE, JSON.stringify(existing, null, 2));
  log.info(`History written/updated: crude=${Object.keys(existing.crude || {}).length} gold=${Object.keys(existing.gold || {}).length} records`);

  for (const [key, records] of Object.entries(existing)) {
    const latest = Object.entries(records).pop();
    const prev = latest ? Object.entries(records).slice(-2)[0] : null;
    if (latest) {
      latest[1].prevClose = prev ? prev[1].close : null;
    }
  }

  const latestCrude = Object.entries(existing.crude || {}).pop();
  const latestGold = Object.entries(existing.gold || {}).pop();
  writeFileSync(path.join(OUT_DIR, 'oil_gold_daily.json'), JSON.stringify({
    crude: latestCrude ? { date: latestCrude[0], ...latestCrude[1] } : null,
    gold: latestGold ? { date: latestGold[0], ...latestGold[1] } : null,
    fetchedAt: new Date().toISOString()
  }, null, 2));
  log.info(`Latest: crude=${latestCrude?.[0]} @ ${latestCrude?.[1].close} | gold=${latestGold?.[0]} @ ${latestGold?.[1].close}`);
}

main().catch(e => { log.error(e.message); process.exit(1); });