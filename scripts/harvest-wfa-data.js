/**
 * WFA Data Harvester — pulls 4+ years of 1m data for institutional WFA.
 *
 * v2: Continuous near-month NIFTY futures. The previous version harvested a
 * single contract (NIFTY26MAYFUT) and got ~75 days of data. To do real volume
 * + OI analysis across 2022–2026 we need each month's near-month contract
 * stitched into a continuous series.
 *
 * Coverage caveat: Kite's instruments dump only exposes *currently listed*
 * contracts. Older expired NIFTY contract tokens may not be discoverable
 * through this path — the script reports the gap explicitly so we know what
 * needs a side data source vs. what we already have.
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import KiteAuthenticator from '../src/auth/auto-login.js';
import { createLogger } from '../src/utils/logger.js';
import GitHubSource from './github-data-source.js';

const log = createLogger('WFA-Harvester');
const OUT_DIR = path.resolve('data_bank/historical');

// Spot + VIX are single instruments — keep the simple loop for those.
const INDEX_INSTRUMENTS = [
  { name: 'NIFTY_SPOT', token: 256265, symbol: 'NIFTY 50', exch: 'NSE' },
  { name: 'BANKNIFTY_SPOT', token: 260105, symbol: 'NIFTY BANK', exch: 'NSE' },
  { name: 'SENSEX_SPOT', token: 265, symbol: 'SENSEX', exch: 'BSE' },
  { name: 'INDIA_VIX', token: 264969, symbol: 'INDIA VIX', exch: 'NSE' },
];

const RANGE = { 
  from: '2022-01-01', 
  to: new Date().toISOString().split('T')[0] 
};
const CHUNK_DAYS = 60;
const KITE_DELAY_MS = 350;

async function main() {
  const sourceArg = process.argv.find(arg => arg.startsWith('--source='))?.split('=')[1] || 'kite';
  const yearArg = process.argv.find(arg => arg.startsWith('--year='))?.split('=')[1];

  log.info(`Starting harvest with source: ${sourceArg}${yearArg ? ` (year ${yearArg})` : ''}`);

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

  if (sourceArg === 'github') {
    await harvestFromGitHub(yearArg);
  } else if (sourceArg === 'kite') {
    await harvestFromKite();
  } else {
    log.error(`Unknown source: ${sourceArg}`);
  }

  log.info('✅ Harvest complete.');
}

async function harvestFromKite() {
  const kite = new KiteClient();
  const auth = new KiteAuthenticator();

  log.info('Authenticating Kite session...');
  const token = await auth.generateSession();
  kite.setAccessToken(token);

  await harvestIndexes(kite);
  
  // Harvest continuous futures for all major indices
  await harvestContinuousFutures(kite, 'NIFTY', 'NFO');
  await harvestContinuousFutures(kite, 'BANKNIFTY', 'NFO');
  await harvestContinuousFutures(kite, 'SENSEX', 'BFO');
}

async function harvestFromGitHub(year) {
  const years = year ? [year] : ['2022', '2023'];

  for (const y of years) {
    log.info(`Harvesting from GitHub for ${y}...`);
    const source = new GitHubSource();
    const startDate = new Date(`${y}-01-01`);
    const endDate = new Date(`${y}-12-31`);
    const allCandles = [];
    
    let current = new Date(startDate);
    let daysFetched = 0;
    while (current <= endDate) {
      const candles = await source.fetchDay(current);
      if (candles.length > 0) {
        allCandles.push(...candles);
        daysFetched++;
        if (daysFetched % 10 === 0) {
          log.info(`  • Processed ${daysFetched} trading days for ${y}...`);
        }
      }
      current.setDate(current.getDate() + 1);
    }
    
    if (allCandles.length === 0) {
      log.warn(`No candles found for ${y} on GitHub.`);
      continue;
    }

    // Stitch into existing or create new
    const outFile = path.join(OUT_DIR, 'nifty_fut_continuous_minute_wfa.json');
    let existingData = { candles: [] };
    if (existsSync(outFile)) {
      try {
        existingData = JSON.parse(readFileSync(outFile, 'utf8'));
      } catch (e) {
        log.warn('Could not parse existing data, starting fresh.');
      }
    }

    const merged = [...existingData.candles, ...allCandles];
    // Dedup and sort
    const deduped = Array.from(new Map(merged.map(c => [c.date, c])).values());
    deduped.sort((a, b) => a.date.localeCompare(b.date));

    writeJson(outFile, {
      instrument: 'NIFTY (continuous near-month)',
      interval: 'minute',
      generatedAt: new Date().toISOString(),
      candles: deduped,
    });
    log.info(`  → Saved ${allCandles.length} candles (Total: ${deduped.length})`);
  }
}

async function harvestIndexes(kite) {
  for (const inst of INDEX_INSTRUMENTS) {
    log.info(`Harvesting ${inst.name} | ${RANGE.from} → ${RANGE.to}`);
    const candles = await fetchAcrossChunks(kite, inst.token, RANGE.from, RANGE.to, false);
    const fileName = `${inst.name.toLowerCase()}_minute_wfa.json`;
    const outFile = path.join(OUT_DIR, fileName);
    
    let existingCandles = [];
    if (existsSync(outFile)) {
      try {
        const existing = JSON.parse(readFileSync(outFile, 'utf8'));
        existingCandles = existing.candles || [];
      } catch (e) { log.warn(`Could not read existing ${fileName}, starting fresh.`); }
    }

    const merged = [...existingCandles, ...candles];
    const deduped = Array.from(new Map(merged.map(c => [c.date, c])).values());
    deduped.sort((a, b) => a.date.localeCompare(b.date));

    writeJson(outFile, {
      instrument: inst.symbol,
      token: inst.token,
      interval: 'minute',
      generatedAt: new Date().toISOString(),
      candles: deduped,
    });
    log.info(`  → ${deduped.length} total candles (added ${candles.length}) → ${fileName}`);
  }
}

async function harvestContinuousFutures(kite, baseSymbol, exchange) {
  log.info(`Discovering ${baseSymbol} futures contracts via Kite ${exchange} instrument dump...`);
  const csv = await kite.getInstrumentsCsv(exchange);
  const futs = parseFutures(csv, baseSymbol);

  log.info(`Discovered ${futs.length} ${baseSymbol} FUT contracts in active dump:`);
  futs.forEach(c => log.info(`  • ${c.tradingsymbol} (token ${c.token}, expiry ${c.expiry})`));

  if (futs.length === 0) {
    log.warn(`No ${baseSymbol} futures found in instrument dump — skipping.`);
    return;
  }

  futs.sort((a, b) => a.expiry.localeCompare(b.expiry));

  const allCandles = [];
  const contractsHarvested = [];
  const contractsFailed = [];

  for (let i = 0; i < futs.length; i++) {
    const c = futs[i];
    const prevExpiry = i === 0 ? RANGE.from : futs[i - 1].expiry;
    const fromDate = addDays(prevExpiry, 1) > RANGE.from ? addDays(prevExpiry, 1) : RANGE.from;
    const toDate = c.expiry > RANGE.to ? RANGE.to : c.expiry;

    if (fromDate > toDate) continue;

    log.info(`Harvesting ${c.tradingsymbol} | ${fromDate} → ${toDate}`);
    try {
      const rows = await fetchAcrossChunks(kite, c.token, fromDate, toDate, true);
      rows.forEach(r => { r.contract = c.tradingsymbol; });
      allCandles.push(...rows);
      contractsHarvested.push({ symbol: c.tradingsymbol, candles: rows.length, from: fromDate, to: toDate });
    } catch (err) {
      log.error(`  ✗ ${c.tradingsymbol}: ${err.message}`);
      contractsFailed.push({ symbol: c.tradingsymbol, error: err.message });
    }
  }

  const fileName = `${baseSymbol.toLowerCase()}_fut_continuous_minute_wfa.json`;
  const outFile = path.join(OUT_DIR, fileName);
  
  let existingCandles = [];
  if (existsSync(outFile)) {
    try {
      const existing = JSON.parse(readFileSync(outFile, 'utf8'));
      existingCandles = existing.candles || [];
    } catch (e) { log.warn(`Could not read existing ${fileName}, starting fresh.`); }
  }

  const merged = [...existingCandles, ...allCandles];
  const dedupedByDate = new Map();
  for (const r of merged) {
    if (!dedupedByDate.has(r.date)) dedupedByDate.set(r.date, r);
  }
  const continuous = Array.from(dedupedByDate.values());
  continuous.sort((a, b) => a.date.localeCompare(b.date));

  const oiNonZero = continuous.filter(r => r.oi > 0).length;
  const summary = {
    range: RANGE,
    contractsDiscovered: futs.length,
    contractsHarvested,
    contractsFailed,
    totalCandles: continuous.length,
    oiCoveragePct: continuous.length > 0 ? +(oiNonZero / continuous.length * 100).toFixed(1) : 0,
  };

  writeJson(outFile, {
    instrument: `${baseSymbol} (continuous near-month)`,
    interval: 'minute',
    generatedAt: new Date().toISOString(),
    summary,
    candles: continuous,
  });
  log.info(`✅ ${baseSymbol} continuous futures: ${continuous.length} total candles (added ${allCandles.length}) → ${fileName}`);
}

function parseFutures(csv, baseName) {
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  const idx = (col) => header.indexOf(col);
  const tokenCol = idx('instrument_token');
  const symbolCol = idx('tradingsymbol');
  const nameCol = idx('name');
  const expiryCol = idx('expiry');
  const typeCol = idx('instrument_type');
  const segmentCol = idx('segment');

  const out = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',').map(c => c.replace(/^"|"$/g, ''));
    if (cols[nameCol] === baseName && cols[typeCol] === 'FUT' && (cols[segmentCol].includes('FUT'))) {
      out.push({
        token: Number(cols[tokenCol]),
        tradingsymbol: cols[symbolCol],
        expiry: cols[expiryCol], // YYYY-MM-DD
      });
    }
  }
  return out;
}

async function fetchAcrossChunks(kite, token, from, to, includeOi) {
  const chunks = generateDateChunks(new Date(from), new Date(to), CHUNK_DAYS);
  const all = [];
  for (const chunk of chunks) {
    const result = await kite.getHistoricalData(
      token,
      'minute',
      `${chunk.from} 09:15:00`,
      `${chunk.to} 15:30:00`,
      includeOi,
    );
    if (result?.candles) all.push(...toCandles(result.candles));
    await sleep(KITE_DELAY_MS);
  }
  return all;
}

function generateDateChunks(start, end, daysPerChunk) {
  const chunks = [];
  let cur = new Date(start);
  while (cur < end) {
    const chunkEnd = new Date(cur);
    chunkEnd.setDate(chunkEnd.getDate() + daysPerChunk);
    if (chunkEnd > end) {
      chunks.push({ from: dateStr(cur), to: dateStr(end) });
      break;
    }
    chunks.push({ from: dateStr(cur), to: dateStr(chunkEnd) });
    cur = new Date(chunkEnd);
    cur.setDate(cur.getDate() + 1);
  }
  return chunks;
}

function toCandles(rows) {
  return rows.map(c => ({
    date: c[0],
    open: c[1],
    high: c[2],
    low: c[3],
    close: c[4],
    volume: c[5],
    oi: c[6] || 0,
  }));
}

function dateStr(d) { return d.toISOString().split('T')[0]; }
function addDays(s, n) { const d = new Date(s); d.setDate(d.getDate() + n); return dateStr(d); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function writeJson(p, obj) { writeFileSync(p, JSON.stringify(obj, null, 2)); }

main().catch(err => {
  log.error('Harvester failed', { error: err.message, stack: err.stack });
  process.exitCode = 1;
});
