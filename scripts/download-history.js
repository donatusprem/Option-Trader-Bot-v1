/**
 * Download a small real-data research pack:
 * - NIFTY spot candles
 * - CE/PE option candles for a strike ladder around ATM
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import InstrumentCache from '../src/core/instrument-cache.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('DownloadHistory');
const OUT_DIR = path.resolve('data/historical/real');
const NIFTY_TOKEN = 256265;

async function main() {
  const kite = new KiteClient();
  const auth = new KiteAuthenticator();

  log.info('Authenticating...');
  const token = await auth.generateSession();
  kite.setAccessToken(token);

  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - Number(process.env.HISTORY_DAYS || 30));

  const fromStr = `${from.toISOString().split('T')[0]} 00:00:00`;
  const toStr = `${to.toISOString().split('T')[0]} 23:59:59`;
  const interval = process.env.HISTORY_INTERVAL || '5minute';

  log.info(`Downloading NIFTY ${interval} candles: ${fromStr} -> ${toStr}`);
  const spot = await kite.getHistoricalData(NIFTY_TOKEN, interval, fromStr, toStr);
  const spotCandles = toCandles(spot?.candles || []);
  const lastSpot = spotCandles.at(-1)?.close;
  if (!lastSpot) throw new Error('Could not determine latest NIFTY spot from historical data');

  const atmStrike = Math.round(lastSpot / 50) * 50;
  const instrumentCache = new InstrumentCache(kite);
  const strikeOffsets = parseOffsets(process.env.HISTORY_STRIKE_OFFSETS || '-2,-1,0,1,2');
  const strikes = strikeOffsets.map(offset => atmStrike + offset * 50);
  const { expiry, options } = await findNearestOptionLadder(instrumentCache, strikes);

  if (options.length === 0) {
    throw new Error(`Could not find option instruments for ${expiry} around ATM ${atmStrike}`);
  }

  log.info(`Downloading ${options.length} option contracts for expiry ${expiry}`);
  const optionHistories = [];
  for (const option of options) {
    log.info(`Downloading option candles: ${option.tradingsymbol}`);
    const history = await kite.getHistoricalData(option.instrument_token, interval, fromStr, toStr);
    optionHistories.push({ ...option, candles: toCandles(history?.candles || []) });
  }

  const pack = {
    generatedAt: new Date().toISOString(),
    from: fromStr,
    to: toStr,
    interval,
    underlier: 'NIFTY',
    atmStrike,
    expiry,
    strikeOffsets,
    spot: {
      instrumentToken: NIFTY_TOKEN,
      candles: spotCandles
    },
    options: optionHistories
  };

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  const filePath = path.join(OUT_DIR, `nifty-option-pack-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  writeFileSync(filePath, JSON.stringify(pack, null, 2));

  console.log(`Saved ${spotCandles.length} spot candles and ${pack.options.reduce((sum, opt) => sum + opt.candles.length, 0)} option candles`);
  console.log(`File: ${filePath}`);
}

async function findNearestOptionLadder(instrumentCache, strikes) {
  const today = new Date().toISOString().split('T')[0];
  const instruments = await instrumentCache.getExchange('NFO', { forceRefresh: true });
  const niftyOptions = instruments.filter(inst =>
    inst.name === 'NIFTY' &&
    inst.expiry >= today &&
    (inst.instrument_type === 'CE' || inst.instrument_type === 'PE')
  );

  const expiries = [...new Set(niftyOptions.map(inst => inst.expiry))].sort();
  for (const expiry of expiries) {
    const options = [];
    for (const strike of strikes) {
      for (const optionType of ['CE', 'PE']) {
        const option = niftyOptions.find(inst =>
          inst.expiry === expiry &&
          inst.strike === strike &&
          inst.instrument_type === optionType
        );
        if (option) options.push(option);
      }
    }
    if (options.length > 0) return { expiry, options };
  }

  return { expiry: expiries[0] || null, options: [] };
}

function parseOffsets(value) {
  return value
    .split(',')
    .map(item => Number(item.trim()))
    .filter(Number.isFinite);
}

function toCandles(rows) {
  return rows.map(c => ({
    date: c[0],
    open: c[1],
    high: c[2],
    low: c[3],
    close: c[4],
    volume: c[5],
    oi: c[6]
  }));
}

main().catch(err => {
  log.error('History download failed', { error: err.message, stack: err.stack });
  process.exitCode = 1;
});
