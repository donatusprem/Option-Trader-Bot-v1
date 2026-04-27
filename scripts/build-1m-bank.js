/**
 * High-Resolution Data Builder:
 * Downloads 90 days of 1-minute data by chunking requests to bypass API limits.
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('HighResBuilder');
const BANK_FILE = path.resolve('data_bank/historical/nifty_minute.json');
const NIFTY_TOKEN = 256265;

async function main() {
  const kite = new KiteClient();
  const auth = new KiteAuthenticator();

  log.info('🚀 Rebuilding 1-minute Data Bank (90-day chunked)...');
  const token = await auth.generateSession();
  kite.setAccessToken(token);

  const chunks = [
    { from: 90, to: 61 },
    { from: 60, to: 31 },
    { from: 30, to: 0 }
  ];

  let allCandles = [];

  for (const chunk of chunks) {
    const fromDate = new Date();
    fromDate.setDate(fromDate.getDate() - chunk.from);
    const toDate = new Date();
    toDate.setDate(toDate.getDate() - chunk.to);

    const fromStr = fromDate.toISOString().split('T')[0] + " 00:00:00";
    const toStr = toDate.toISOString().split('T')[0] + " 23:59:59";

    log.info(`📥 Downloading chunk: ${fromStr} -> ${toStr}`);
    const res = await kite.getHistoricalData(NIFTY_TOKEN, 'minute', fromStr, toStr);
    if (res?.candles) {
      allCandles.push(...res.candles.map(c => ({
        date: c[0], open: c[1], high: c[2], low: c[3], close: c[4], vol: c[5], oi: c[6]
      })));
    }
  }

  log.info(`✅ Total 1-minute candles collected: ${allCandles.length}`);
  
  writeFileSync(BANK_FILE, JSON.stringify({
    symbol: 'NIFTY 50',
    interval: 'minute',
    candles: allCandles,
    updatedAt: new Date().toISOString()
  }, null, 2));

  log.info(`💾 Saved to ${BANK_FILE}`);
}

main().catch(err => log.error('Build failed', err));
