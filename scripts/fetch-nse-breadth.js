import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createLogger } from '../src/utils/logger.js';
import { parseCsv } from '../src/core/instrument-cache.js';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('NSEBreadth-Fetch');
const OUT_DIR = path.resolve('data_bank/macro');
const HISTORY_FILE = path.join(OUT_DIR, 'breadth_daily_history.json');
const SINCE = '2015-01-01';
const MAX_DAYS = 1950;

async function fetchChunk(kite, token, from, to) {
  return kite.getHistoricalData(token, 'day', from, to, false);
}

async function main() {
  const mode = process.argv.includes('--history') ? 'history' : 'update';
  log.info(`NSE Breadth Daily Fetcher — mode: ${mode}`);

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  let accessToken = kite.accessToken;
  if (!accessToken) {
    log.info('Generating Kite session...');
    accessToken = await authenticator.generateSession();
    kite.setAccessToken(accessToken);
  }

  const nseCsv = await kite.getInstrumentsCsv('NSE');
  const nseInstruments = parseCsv(nseCsv);
  const niftyIdx = nseInstruments.find(i => i.tradingsymbol === 'NIFTY 50' && !i.expiry);
  if (!niftyIdx) {
    log.warn('NIFTY 50 index not found on NSE — exiting gracefully');
    return;
  }
  log.info(`Using NIFTY 50 index: token ${niftyIdx.instrument_token}`);

  const allRecords = {};
  const today = new Date().toISOString().split('T')[0];
  let from = SINCE;

  while (from < today) {
    const to = new Date(from);
    to.setDate(to.getDate() + MAX_DAYS);
    const toStr = to.toISOString().split('T')[0] > today ? today : to.toISOString().split('T')[0];
    try {
      const data = await fetchChunk(kite, niftyIdx.instrument_token, from, toStr);
      if (data?.candles?.length) {
        for (const [date, o, h, l, c, v] of data.candles) {
          const d = new Date(date).toISOString().split('T')[0];
          allRecords[d] = { close: +c.toFixed(2) };
        }
        log.info(`Chunk ${from}→${toStr}: ${data.candles.length} candles`);
      }
      from = new Date(new Date(from).setDate(new Date(from).getDate() + MAX_DAYS + 1)).toISOString().split('T')[0];
    } catch (e) {
      log.warn(`Chunk failed: ${e.message} — stopping`);
      break;
    }
  }

  const existing = existsSync(HISTORY_FILE) ? JSON.parse(readFileSync(HISTORY_FILE, 'utf8')) : {};
  for (const [d, r] of Object.entries(allRecords)) {
    if (!existing[d]) existing[d] = r;
  }

  const records = Object.fromEntries(Object.entries(existing).sort((a, b) => a[0].localeCompare(b[0])).slice(-1095));

  if (mode === 'history') {
    writeFileSync(HISTORY_FILE, JSON.stringify(records, null, 2));
    log.info(`History written: ${Object.keys(records).length} records`);
  } else {
    writeFileSync(HISTORY_FILE, JSON.stringify(records, null, 2));
    log.info(`History updated: ${Object.keys(records).length} records`);
  }

  const latest = Object.entries(records).pop();
  const prev = latest ? Object.entries(records).slice(-2)[0] : null;
  if (latest) {
    latest[1].prevClose = prev ? prev[1].close : null;
    const latestRecord = { date: latest[0], ...latest[1] };
    writeFileSync(path.join(OUT_DIR, 'breadth_daily.json'), JSON.stringify({ ...latestRecord, fetchedAt: new Date().toISOString() }, null, 2));
    log.info(`Latest: ${latest[0]} close=${latest[1].close}, prevClose=${latest[1].prevClose}`);
  }
}

main().catch(e => { log.error(e.message); process.exit(1); });