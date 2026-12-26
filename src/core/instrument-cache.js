import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { createLogger } from '../utils/logger.js';

const log = createLogger('InstrumentCache');
const CACHE_DIR = path.resolve('data/instruments');

export function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return [];

  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).filter(Boolean).map(line => {
    const values = parseCsvLine(line);
    const row = {};
    headers.forEach((header, index) => {
      row[header] = values[index] ?? '';
    });
    return row;
  });
}

export function parseCsvLine(line) {
  const values = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    const next = line[i + 1];

    if (char === '"' && inQuotes && next === '"') {
      current += '"';
      i++;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ',' && !inQuotes) {
      values.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  values.push(current);
  return values;
}

export class InstrumentCache {
  constructor(kiteClient) {
    this.kite = kiteClient;
    this.memory = new Map();
  }

  async getExchange(exchange = 'NFO', { forceRefresh = false } = {}) {
    // Keyed by day: contracts, lot sizes and expiries change while the bot is running.
    const name = exchange.toUpperCase();
    const cacheKey = `${name}-${new Date().toISOString().split('T')[0]}`;
    if (!forceRefresh && this.memory.has(cacheKey)) {
      return this.memory.get(cacheKey);
    }

    const cachePath = this._cachePath(name);
    if (!forceRefresh && existsSync(cachePath)) {
      const cached = JSON.parse(readFileSync(cachePath, 'utf-8'));
      this.memory.set(cacheKey, cached);
      return cached;
    }

    const instruments = await this._downloadExchange(name);
    if (!existsSync(CACHE_DIR)) {
      mkdirSync(CACHE_DIR, { recursive: true });
    }
    writeFileSync(cachePath, JSON.stringify(instruments, null, 2));
    this.memory.set(cacheKey, instruments);
    log.info(`Cached ${instruments.length} ${name} instruments`);
    return instruments;
  }

  async findNiftyOption({ expiry, strike, optionType, forceRefresh = false }) {
    const expiryStr = this._dateOnly(expiry);
    const instruments = await this.getExchange('NFO', { forceRefresh });

    return instruments.find(inst =>
      inst.name === 'NIFTY' &&
      inst.expiry === expiryStr &&
      Number(inst.strike) === Number(strike) &&
      inst.instrument_type === optionType
    ) || null;
  }

  _cachePath(exchange) {
    const today = new Date().toISOString().split('T')[0];
    return path.join(CACHE_DIR, `${exchange}-${today}.json`);
  }

  async _downloadExchange(exchange) {
    const csv = await this.kite.getInstrumentsCsv(exchange);
    return parseCsv(csv).map(row => ({
      ...row,
      instrument_token: Number(row.instrument_token),
      exchange_token: Number(row.exchange_token),
      strike: Number(row.strike),
      tick_size: Number(row.tick_size),
      lot_size: Number(row.lot_size),
      last_price: Number(row.last_price)
    }));
  }

  _dateOnly(date) {
    return new Date(date).toISOString().split('T')[0];
  }
}

export default InstrumentCache;
