/**
 * Data Bank Builder:
 * Downloads a comprehensive historical dataset for NIFTY, VIX, and Options.
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('DataBankBuilder');
const BANK_DIR = path.resolve('data_bank/historical');
const NIFTY_TOKEN = 256265;
const VIX_TOKEN = 264969;

async function main() {
  const kite = new KiteClient();
  const auth = new KiteAuthenticator();

  log.info('🚀 Starting Data Bank build...');
  log.info('Authenticating...');
  const token = await auth.generateSession();
  kite.setAccessToken(token);

  const timeframes = ['minute', '5minute', '15minute', 'day'];
  const to = new Date();
  const from = new Date();
  from.setDate(from.getDate() - 90); // 90 days back

  if (!existsSync(BANK_DIR)) mkdirSync(BANK_DIR, { recursive: true });

  // 1. Download NIFTY Spot (all timeframes)
  for (const tf of timeframes) {
    log.info(`📊 Downloading NIFTY ${tf} candles...`);
    const data = await downloadSafe(kite, NIFTY_TOKEN, tf, from, to);
    saveData(`nifty_${tf}`, data);
  }

  // 2. Download INDIA VIX (all timeframes)
  for (const tf of timeframes) {
    log.info(`📉 Downloading INDIA VIX ${tf} candles...`);
    const data = await downloadSafe(kite, VIX_TOKEN, tf, from, to);
    saveData(`vix_${tf}`, data);
  }

  log.info('✅ Data Bank: Phase 1 (Market Data) Complete.');
}

async function downloadSafe(kite, token, interval, from, to) {
  const fromStr = from.toISOString().split('T')[0] + " 00:00:00";
  const toStr = to.toISOString().split('T')[0] + " 23:59:59";
  
  try {
    const response = await kite.getHistoricalData(token, interval, fromStr, toStr);
    return toCandles(response?.candles || []);
  } catch (e) {
    log.warn(`Failed to download ${interval} for token ${token}: ${e.message}`);
    return [];
  }
}

function saveData(name, data) {
  const filePath = path.join(BANK_DIR, `${name}.json`);
  writeFileSync(filePath, JSON.stringify({
    symbol: name.includes('nifty') ? 'NIFTY 50' : 'INDIA VIX',
    interval: name.split('_')[1],
    candles: data,
    updatedAt: new Date().toISOString()
  }, null, 2));
  log.info(`💾 Saved ${data.length} candles to ${name}.json`);
}

function toCandles(rows) {
  return rows.map(c => ({
    date: c[0], open: c[1], high: c[2], low: c[3], close: c[4], vol: c[5], oi: c[6]
  }));
}

main().catch(err => {
  log.error('Data Bank Build failed', { error: err.message });
  process.exit(1);
});
