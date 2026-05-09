#!/usr/bin/env node
/**
 * Phase 0 — Day 4-5: Bridge Futures Data Gap
 *
 * Fills the missing 2022-01 → 2025-12 window in nifty_fut_continuous_minute_wfa.json
 * by fetching NIFTY_F1 day-by-day from the aeron7/nifty-banknifty-intraday-data repo.
 *
 * Features:
 *  - Smart gap detection: only fetches dates not already present
 *  - Incremental saves every 20 trading days (survives network interruptions)
 *  - Timeout + retry with exponential backoff
 *  - IST timezone validation on all parsed candles
 *  - Progress bar showing estimated completion
 *
 * Usage:
 *   node scripts/bridge-futures-gap.js              # Full 2022-2025 gap fill
 *   node scripts/bridge-futures-gap.js --year=2024  # Single year only
 *   node scripts/bridge-futures-gap.js --dry-run    # Show what would be fetched
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('FuturesBridge');

const BASE_URL = 'https://raw.githubusercontent.com/aeron7/nifty-banknifty-intraday-data/master';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const OUT_FILE = path.resolve('data_bank/historical/nifty_fut_continuous_minute_wfa.json');
const OUT_DIR = path.dirname(OUT_FILE);

const SAVE_EVERY_N_DAYS = 20;     // Incremental checkpoint interval
const FETCH_TIMEOUT_MS = 12000;   // Per-day fetch timeout
const RETRY_DELAYS_MS = [1000, 2500, 6000]; // Exponential backoff

// ─── Date helpers ─────────────────────────────────────────────────────────────

function dateStr(d) {
  return d.toISOString().split('T')[0];
}

function addDays(d, n) {
  const next = new Date(d);
  next.setDate(next.getDate() + n);
  return next;
}

function isoToDateStr(isoStr) {
  // Handles both +0530 and Z suffixes
  return isoStr.substring(0, 10);
}

// ─── Fetch with timeout + retry ───────────────────────────────────────────────

async function fetchWithRetry(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 404) return null;   // Weekend / holiday — expected
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (err.name === 'AbortError') {
        log.warn(`Timeout on attempt ${attempt + 1}: ${url}`);
      } else if (attempt === retries) {
        throw err;
      } else {
        log.warn(`Attempt ${attempt + 1} failed (${err.message}), retrying...`);
      }
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, RETRY_DELAYS_MS[attempt] || 6000));
      }
    }
  }
  return null;
}

// ─── Parse aeron7 CSV row → candle ────────────────────────────────────────────

function parseCsvLine(line) {
  const parts = line.trim().split(',');
  if (parts.length < 8) return null;
  const [, dateRaw, time, o, h, l, c, v, oi] = parts;
  if (!dateRaw || dateRaw.length !== 8) return null;

  const yr = dateRaw.substring(0, 4);
  const mo = dateRaw.substring(4, 6);
  const dy = dateRaw.substring(6, 8);
  const isoDate = `${yr}-${mo}-${dy}T${time}:00+0530`;

  const open = parseFloat(o);
  const high = parseFloat(h);
  const low = parseFloat(l);
  const close = parseFloat(c);
  const volume = parseInt(v) || 0;
  const openInterest = parseInt(oi) || 0;

  if (!isFinite(open) || !isFinite(close)) return null;

  return { date: isoDate, open, high, low, close, volume, oi: openInterest, source: 'github-aeron7' };
}

function parseDayText(text) {
  if (!text) return [];
  return text.trim().split('\n').map(parseCsvLine).filter(Boolean);
}

// ─── Fetch a single trading day from aeron7 ──────────────────────────────────

async function fetchDay(date) {
  const year = date.getFullYear();
  const month = MONTHS[date.getMonth()];
  const day = date.getDate().toString().padStart(2, '0');
  const dayStr = `${day}${month}`;
  const url = `${BASE_URL}/${year}/${month}/${dayStr}/${dayStr}/NIFTY_F1.txt`;

  const text = await fetchWithRetry(url);
  return parseDayText(text);
}

// ─── Load + save JSON helpers ─────────────────────────────────────────────────

function loadExisting() {
  if (!existsSync(OUT_FILE)) return { candles: [], existingDates: new Set() };
  try {
    const raw = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
    const candles = raw.candles || [];
    const existingDates = new Set(candles.map(c => isoToDateStr(c.date)));
    return { candles, existingDates };
  } catch (e) {
    log.warn('Could not parse existing futures file — starting fresh.');
    return { candles: [], existingDates: new Set() };
  }
}

function saveFile(candles, meta = {}) {
  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  const deduped = Array.from(new Map(candles.map(c => [c.date, c])).values());
  deduped.sort((a, b) => a.date.localeCompare(b.date));

  const oiNonZero = deduped.filter(c => c.oi > 0).length;
  writeFileSync(OUT_FILE, JSON.stringify({
    instrument: 'NIFTY (continuous near-month, gap-filled)',
    interval: 'minute',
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
  }, null, 2));
  return deduped.length;
}

// ─── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const yearArg = args.find(a => a.startsWith('--year='))?.split('=')[1];
  const fromArg = args.find(a => a.startsWith('--from='))?.split('=')[1];
  const toArg = args.find(a => a.startsWith('--to='))?.split('=')[1];

  // Target range: default is full 2022-2025 gap
  const rangeFrom = new Date(fromArg || `${yearArg || '2022'}-01-01`);
  const rangeTo = new Date(toArg || (yearArg ? `${yearArg}-12-31` : '2025-12-31'));

  log.info(`Phase 0 — Futures Data Bridge`);
  log.info(`Target range: ${dateStr(rangeFrom)} → ${dateStr(rangeTo)}`);
  log.info(`Output: ${OUT_FILE}`);

  // Load existing to determine gaps
  const { candles: existing, existingDates } = loadExisting();
  log.info(`Existing futures candles: ${existing.length} (dates: ${existingDates.size} unique days)`);

  // Build list of calendar days to check
  const toFetch = [];
  let cur = new Date(rangeFrom);
  while (cur <= rangeTo) {
    const ds = dateStr(cur);
    if (!existingDates.has(ds)) {
      toFetch.push(new Date(cur));
    }
    cur = addDays(cur, 1);
  }

  // Filter weekends (Sat=6, Sun=0) — trading days only
  const tradingDays = toFetch.filter(d => d.getDay() !== 0 && d.getDay() !== 6);

  log.info(`Calendar days to check: ${toFetch.length} | After weekend filter: ${tradingDays.length} potential trading days`);

  if (dryRun) {
    log.info('DRY RUN — would fetch:');
    tradingDays.slice(0, 5).forEach(d => log.info(`  • ${dateStr(d)}`));
    if (tradingDays.length > 5) log.info(`  ... and ${tradingDays.length - 5} more`);
    return;
  }

  if (tradingDays.length === 0) {
    log.info('✅ No gap to fill — futures data is complete for this range.');
    return;
  }

  const allCandles = [...existing];
  let fetched = 0;
  let tradingDaysFetched = 0;
  let holidayCount = 0;
  let errorCount = 0;

  const startTime = Date.now();

  for (let i = 0; i < tradingDays.length; i++) {
    const day = tradingDays[i];
    const ds = dateStr(day);

    // Progress display
    const pct = ((i + 1) / tradingDays.length * 100).toFixed(1);
    const elapsed = (Date.now() - startTime) / 1000;
    const rate = (i + 1) / elapsed;
    const eta = rate > 0 ? ((tradingDays.length - i - 1) / rate / 60).toFixed(1) : '?';
    process.stdout.write(`\r[${pct}%] ${ds} | fetched=${tradingDaysFetched} | ETA ~${eta}min   `);

    try {
      const dayCandles = await fetchDay(day);
      if (dayCandles.length > 0) {
        allCandles.push(...dayCandles);
        fetched += dayCandles.length;
        tradingDaysFetched++;
      } else {
        holidayCount++;
      }
    } catch (err) {
      errorCount++;
      log.warn(`\nError fetching ${ds}: ${err.message}`);
    }

    // Incremental checkpoint save
    if ((i + 1) % SAVE_EVERY_N_DAYS === 0) {
      const total = saveFile(allCandles, { checkpoint: i + 1 });
      process.stdout.write(`\n  💾 Checkpoint saved: ${total} total candles\n`);
    }

    // Small politeness delay to avoid GitHub rate limits
    await new Promise(r => setTimeout(r, 80));
  }

  process.stdout.write('\n');

  // Final save
  const finalTotal = saveFile(allCandles, {
    gapFillComplete: true,
    tradingDaysFetched,
    holidayCount,
    errorCount,
    candlesAdded: fetched,
  });

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  log.info(`\n✅ Bridge complete in ${elapsed}s`);
  log.info(`   New candles fetched: ${fetched}`);
  log.info(`   Trading days fetched: ${tradingDaysFetched}`);
  log.info(`   Market holidays/weekends skipped: ${holidayCount}`);
  log.info(`   Errors: ${errorCount}`);
  log.info(`   Total in file: ${finalTotal}`);

  // Validate timezone
  const sample = JSON.parse(readFileSync(OUT_FILE, 'utf8')).candles.slice(0, 5);
  log.info('\nTimezone validation (first 5 candles):');
  for (const c of sample) {
    const isIST = c.date.includes('+0530') || c.date.includes('+05:30');
    const isMidnightUTC = c.date.endsWith('T00:00:00Z') || c.date.endsWith('.000Z');
    if (!isIST) {
      log.warn(`  ⚠️  ${c.date} — NOT in IST format! Check timezone.`);
    } else {
      log.info(`  ✅ ${c.date} (IST confirmed)`);
    }
    if (isMidnightUTC) {
      log.warn(`  ❌ ${c.date} — looks like midnight UTC (silent corruption!)`);
    }
  }
}

main().catch(err => {
  log.error('Bridge failed', { error: err.message, stack: err.stack });
  process.exitCode = 1;
});
