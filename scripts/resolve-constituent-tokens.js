#!/usr/bin/env node
/**
 * Resolves Nifty 50 constituent instrument tokens against the live NSE instrument dump
 * and writes them back into config/nifty-constituents.json.
 *
 * Run quarterly (after every Nifty 50 rebalance) or whenever subscriptions silently
 * stop returning ticks for a constituent.
 *
 * Usage:
 *   node scripts/resolve-constituent-tokens.js
 */

import 'dotenv/config';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import KiteClient from '../src/core/kite-client.js';
import { parseCsv } from '../src/core/instrument-cache.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CFG_PATH = path.resolve(__dirname, '../config/nifty-constituents.json');

async function main() {
  const cfg = JSON.parse(readFileSync(CFG_PATH, 'utf8'));
  const kite = new KiteClient();

  console.log('Fetching NSE instruments dump...');
  const csv = await kite.getInstrumentsCsv('NSE');
  const all = parseCsv(csv);
  console.log(`Parsed ${all.length} NSE instruments`);

  // Index by tradingsymbol for EQ-segment cash equities
  const bySymbol = new Map();
  for (const i of all) {
    if (i.segment === 'NSE' && i.instrument_type === 'EQ') {
      bySymbol.set(i.tradingsymbol, i);
    }
  }

  let resolved = 0;
  let unchanged = 0;
  let missing = [];

  for (const stock of cfg.stocks) {
    const inst = bySymbol.get(stock.symbol);
    if (!inst) {
      missing.push(stock.symbol);
      continue;
    }
    const newToken = Number(inst.instrument_token);
    if (stock.token !== newToken) {
      console.log(`  ${stock.symbol}: ${stock.token} → ${newToken}`);
      stock.token = newToken;
      resolved++;
    } else {
      unchanged++;
    }
  }

  cfg.lastUpdated = new Date().toISOString().slice(0, 10);
  writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2) + '\n');

  console.log(`\nDone. Updated: ${resolved}, unchanged: ${unchanged}, missing: ${missing.length}`);
  if (missing.length) console.warn('Missing symbols:', missing.join(', '));
}

main().catch((e) => {
  console.error('Resolve failed:', e);
  process.exit(1);
});
