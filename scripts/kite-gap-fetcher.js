#!/usr/bin/env node
/**
 * scripts/kite-gap-fetcher.js
 * Phase 0 — Day 4-5: Fill 2023-03 → 2025-12 gap using Kite Historical API
 *
 * Strategy:
 *   - Auto-login via puppeteer (uses .env TOTP creds, no manual steps)
 *   - Fetch NIFTY 50 continuous futures (instrument_token=256265 spot fallback)
 *   - 5-minute candles, chunked in 60-day windows (Kite API limit)
 *   - Smart gap detection: skips dates already present in the JSON
 *   - Incremental saves every chunk
 *   - Merges into nifty_fut_continuous_minute_wfa.json
 *
 * Usage:
 *   node scripts/kite-gap-fetcher.js           # Full 2023-2025 gap fill
 *   node scripts/kite-gap-fetcher.js --dry-run # Show gap summary only
 *   node scripts/kite-gap-fetcher.js --from=2024-01-01 --to=2024-06-30
 *
 * Instruments tried (in order):
 *   1. NIFTY continuous futures (NFO:NIFTY continuous) token = 11924994
 *   2. NIFTY 50 spot (NSE:NIFTY 50) token = 256265 (no OI, but OHLCV valid)
 */

import 'dotenv/config';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { KiteAuthenticator } from '../src/auth/auto-login.js';
import { createLogger } from '../src/utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('KiteGapFetcher');

// ─── Config ──────────────────────────────────────────────────────────────────

const KITE_BASE = 'https://api.kite.trade';
const OUT_FILE = path.resolve(__dirname, '../data_bank/historical/nifty_fut_continuous_minute_wfa.json');
const OUT_DIR = path.dirname(OUT_FILE);
const TOKEN_FILE = path.resolve(__dirname, '../data/.kite-token');

// Kite limits: max 60 days per historical request for minute intervals
const CHUNK_DAYS = 55;
const INTERVAL = '5minute';

// NIFTY instrument tokens to try (continuous futures preferred)
// Token 11924994 = NIFTY continuous futures (NFO segment)
// Token 256265   = NIFTY 50 spot (NSE segment, fallback)
const INSTRUMENTS = [
  { token: 11924994, label: 'NIFTY-FUT-CONTINUOUS', continuous: true },
  { token: 256265,   label: 'NIFTY-50-SPOT',         continuous: false },
];

// ─── Helpers ─────────────────────────────────────────────────────────────────

function toISTString(dateStr) {
  // dateStr = 'YYYY-MM-DD', returns 'YYYY-MM-DD HH:MM:SS' in IST
  return `${dateStr} 09:00:00`;
}

function addDays(dateStr, n) {
  // Use UTC midnight to avoid IST timezone shifting the date
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().split('T')[0];
}

function formatKiteDate(dateStr) {
  return `${dateStr} 00:00:00`;
}

function candleDateStr(isoDate) {
  // Kite returns ISO: "2023-03-01T09:15:00+05:30" or "2023-03-01T03:45:00+00:00"
  // We always want the IST date
  if (isoDate.includes('+05:30') || isoDate.includes('+0530')) {
    return isoDate.substring(0, 10);
  }
  // UTC → IST shift (+5:30)
  const d = new Date(isoDate);
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().split('T')[0];
}

function normalizeToIST(isoDate) {
  // Normalize Kite response timestamps to IST +0530
  if (isoDate.includes('+05:30')) {
    return isoDate.replace('+05:30', '+0530');
  }
  if (isoDate.includes('+0530')) {
    return isoDate;
  }
  // UTC → IST
  const d = new Date(isoDate);
  const ist = new Date(d.getTime() + 5.5 * 60 * 60 * 1000);
  return ist.toISOString().replace('Z', '+0530').replace('.000', '');
}

// ─── Token management ────────────────────────────────────────────────────────

function loadCachedToken() {
  try {
    if (existsSync(TOKEN_FILE)) {
      const data = JSON.parse(readFileSync(TOKEN_FILE, 'utf-8'));
      const today = new Date().toISOString().split('T')[0];
      if (data.accessToken && data.date === today) {
        log.info(`✅ Using cached token from today (${today})`);
        return data.accessToken;
      }
      log.info(`Token dated ${data.date}, today is ${today} — refreshing`);
    }
  } catch (e) {
    log.warn('Could not read cached token');
  }
  return null;
}

function saveToken(token) {
  writeFileSync(TOKEN_FILE, JSON.stringify({
    accessToken: token,
    date: new Date().toISOString().split('T')[0],
  }));
}

async function getAccessToken() {
  const cached = loadCachedToken();
  if (cached) return cached;

  log.info('🔐 No fresh token — running auto-login (headless browser)...');
  const auth = new KiteAuthenticator();
  const token = await auth.generateSession();
  saveToken(token);
  log.info('✅ Fresh access token obtained and cached');
  return token;
}

// ─── Kite API calls ──────────────────────────────────────────────────────────

async function kiteRequest(endpoint, params, apiKey, accessToken) {
  const url = new URL(`${KITE_BASE}${endpoint}`);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null) url.searchParams.set(k, v);
  });

  const res = await fetch(url, {
    headers: {
      'X-Kite-Version': '3',
      'Authorization': `token ${apiKey}:${accessToken}`,
    },
  });

  const data = await res.json();
  if (data.status === 'error') {
    throw new Error(`Kite API error: ${data.message} (${data.error_type})`);
  }
  return data.data;
}

async function fetchChunk(token, fromDate, toDate, apiKey, accessToken, continuous = false) {
  const params = {
    from: `${fromDate} 09:00:00`,
    to: `${toDate} 16:00:00`,
  };
  if (continuous) params.continuous = 1;

  const raw = await kiteRequest(
    `/instruments/historical/${token}/${INTERVAL}`,
    params, apiKey, accessToken
  );

  // Kite returns { candles: [[date, o, h, l, c, v, oi], ...] }
  const candles = (raw?.candles || []).map(([date, open, high, low, close, volume, oi]) => ({
    date: normalizeToIST(date),
    open: +open,
    high: +high,
    low: +low,
    close: +close,
    volume: +volume || 0,
    oi: +oi || 0,
    source: 'kite-historical',
  }));

  return candles;
}

// ─── Data file helpers ────────────────────────────────────────────────────────

function loadExisting() {
  if (!existsSync(OUT_FILE)) return { candles: [], existingDates: new Set() };
  try {
    const raw = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
    const candles = raw.candles || [];
    const existingDates = new Set(candles.map(c => candleDateStr(c.date)));
    return { candles, existingDates };
  } catch (e) {
    log.warn('Could not parse existing file — starting fresh');
    return { candles: [], existingDates: new Set() };
  }
}

function saveFile(candles, meta = {}) {
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  const deduped = Array.from(new Map(candles.map(c => [c.date, c])).values());
  deduped.sort((a, b) => a.date.localeCompare(b.date));

  const oiNonZero = deduped.filter(c => c.oi > 0).length;
  const payload = {
    instrument: 'NIFTY (continuous near-month, gap-filled)',
    interval: INTERVAL,
    generatedAt: new Date().toISOString(),
    summary: {
      totalCandles: deduped.length,
      oiCoveragePct: deduped.length > 0 ? +(oiNonZero / deduped.length * 100).toFixed(1) : 0,
      dateRange: {
        from: deduped[0]?.date || null,
        to: deduped[deduped.length - 1]?.date || null,
      },
      ...meta,
    },
    candles: deduped,
  };

  writeFileSync(OUT_FILE, JSON.stringify(payload, null, 2));
  return deduped.length;
}

// ─── Build chunk list ─────────────────────────────────────────────────────────

function buildChunks(fromDate, toDate, existingDates) {
  const chunks = [];
  let cur = fromDate;

  while (cur <= toDate) {
    const candidateEnd = addDays(cur, CHUNK_DAYS - 1);
    const end = candidateEnd <= toDate ? candidateEnd : toDate;

    // Check if this chunk has any missing dates (day-by-day scan)
    let hasMissing = false;
    let d = cur;
    let safety = 0;
    while (d <= end && safety < CHUNK_DAYS + 5) {
      if (!existingDates.has(d)) {
        hasMissing = true;
        break;
      }
      d = addDays(d, 1);
      safety++;
    }

    if (hasMissing) {
      chunks.push({ from: cur, to: end });
    }

    cur = addDays(end, 1);
  }

  return chunks;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const fromArg = args.find(a => a.startsWith('--from='))?.split('=')[1] || '2023-03-01';
  const toArg = args.find(a => a.startsWith('--to='))?.split('=')[1] || '2025-12-31';

  log.info('═══════════════════════════════════════════');
  log.info('  Phase 0 — Kite Gap Fetcher');
  log.info(`  Range: ${fromArg} → ${toArg}`);
  log.info(`  Interval: ${INTERVAL}`);
  log.info(`  Output: ${OUT_FILE}`);
  log.info('═══════════════════════════════════════════');

  // Load existing data
  const { candles: existing, existingDates } = loadExisting();
  log.info(`Existing: ${existing.length} candles across ${existingDates.size} unique days`);

  // Show gap summary
  const chunks = buildChunks(fromArg, toArg, existingDates);
  log.info(`Chunks to fetch: ${chunks.length} (${CHUNK_DAYS}-day windows)`);
  chunks.forEach((c, i) => log.info(`  Chunk ${i + 1}: ${c.from} → ${c.to}`));

  if (dryRun || chunks.length === 0) {
    if (chunks.length === 0) {
      log.info('✅ No gap to fill — data complete for this range!');
    } else {
      log.info('DRY RUN — skipping fetch');
    }
    return;
  }

  // Auth
  const apiKey = process.env.KITE_API_KEY;
  if (!apiKey) throw new Error('KITE_API_KEY not set in .env');

  let accessToken;
  try {
    accessToken = await getAccessToken();
  } catch (err) {
    log.error('Auto-login failed:', err.message);
    log.info('💡 Tip: Check puppeteer is installed — run: npm install puppeteer');
    process.exit(1);
  }

  // Determine which instrument token to use
  let workingInstrument = null;
  log.info('\n🔍 Testing instrument tokens...');
  for (const inst of INSTRUMENTS) {
    try {
      log.info(`  Testing ${inst.label} (token=${inst.token})...`);
      const testCandles = await fetchChunk(
        inst.token, '2024-01-02', '2024-01-05',
        apiKey, accessToken, inst.continuous
      );
      if (testCandles.length > 0) {
        log.info(`  ✅ ${inst.label} works — ${testCandles.length} candles for test window`);
        workingInstrument = inst;
        break;
      } else {
        log.warn(`  ⚠️  ${inst.label} returned 0 candles`);
      }
    } catch (err) {
      log.warn(`  ❌ ${inst.label} failed: ${err.message}`);
    }
  }

  if (!workingInstrument) {
    log.error('No working instrument found. Check token validity and Kite session.');
    process.exit(1);
  }

  log.info(`\n📊 Using instrument: ${workingInstrument.label} (token=${workingInstrument.token})`);

  // Fetch all chunks
  const allCandles = [...existing];
  let totalNewCandles = 0;
  const startTime = Date.now();

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const pct = (((i + 1) / chunks.length) * 100).toFixed(0);
    log.info(`\n[${pct}%] Chunk ${i + 1}/${chunks.length}: ${chunk.from} → ${chunk.to}`);

    try {
      const candles = await fetchChunk(
        workingInstrument.token,
        chunk.from, chunk.to,
        apiKey, accessToken,
        workingInstrument.continuous
      );

      if (candles.length === 0) {
        log.warn(`  No candles returned for this chunk (holiday/market-closed period?)`);
      } else {
        log.info(`  Got ${candles.length} candles`);
        allCandles.push(...candles);
        totalNewCandles += candles.length;
      }

      // Incremental save after each chunk
      const total = saveFile(allCandles, { checkpoint: `chunk-${i + 1}` });
      log.info(`  💾 Saved — total in file: ${total}`);

    } catch (err) {
      log.error(`  Chunk failed: ${err.message}`);
      log.info('  Saving progress so far and continuing...');
      saveFile(allCandles, { partialSave: true });
    }

    // Rate-limit courtesy delay between chunks
    if (i < chunks.length - 1) {
      await new Promise(r => setTimeout(r, 400));
    }
  }

  // Final save with full metadata
  const finalTotal = saveFile(allCandles, {
    gapFillComplete: true,
    source: workingInstrument.label,
    candlesAdded: totalNewCandles,
    fetchDurationSec: +((Date.now() - startTime) / 1000).toFixed(1),
  });

  log.info('\n════════════════════════════════════');
  log.info(`✅ Gap fill complete!`);
  log.info(`   New candles added: ${totalNewCandles}`);
  log.info(`   Total in file: ${finalTotal}`);
  log.info(`   Duration: ${((Date.now() - startTime) / 1000).toFixed(1)}s`);

  // Timezone validation
  log.info('\n🕐 Timezone validation (last 5 candles):');
  const finalData = JSON.parse(readFileSync(OUT_FILE, 'utf8')).candles;
  finalData.slice(-5).forEach(c => {
    const isIST = c.date.includes('+0530') || c.date.includes('+05:30');
    log.info(`  ${isIST ? '✅' : '❌'} ${c.date}`);
  });

  // Coverage check
  log.info('\n📅 Year coverage summary:');
  const uniqueDays = [...new Set(finalData.map(c => c.date.substring(0, 10)))].sort();
  ['2022','2023','2024','2025','2026'].forEach(yr => {
    const days = uniqueDays.filter(d => d.startsWith(yr)).length;
    const status = days > 100 ? '✅' : days > 0 ? '⚠️ ' : '❌';
    log.info(`  ${status} ${yr}: ${days} trading days`);
  });
}

main().catch(err => {
  log.error('Fatal error', { message: err.message, stack: err.stack });
  process.exitCode = 1;
});
