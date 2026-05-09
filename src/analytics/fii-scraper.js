/**
 * FII Sentiment Tracker — fetches FII net position data from NSE.
 *
 * Strategy (3 layers):
 *  1. NSE fiidiiTradeReact JSON API  — live today's net FII buy/sell (lightweight HTTP)
 *  2. NSE Participant OI CSV archive — end-of-day futures long/short ratio (Puppeteer fallback)
 *  3. Manual .env override           — FII_BIAS=BEARISH / BULLISH / NEUTRAL for hardcoding
 */

import { createLogger } from '../utils/logger.js';
import * as fs from 'fs';
import * as path from 'path';
import https from 'https';

const log = createLogger('FIIScraper');

// NSE requires browser-like headers to bypass basic WAF
const NSE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Referer': 'https://www.nseindia.com/',
  'Connection': 'keep-alive',
  'Cache-Control': 'no-cache',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
};

/** Simple HTTPS GET returning body as string */
function httpsGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(8000, () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

export class FIISentimentTracker {
  constructor() {
    this.cachePath = path.join(process.cwd(), 'data', 'fii-sentiment.json');
    this.currentBias = 'Neutral';
    this.fiiData = { longRatio: 0.5, netBuy: 0, lastUpdated: null, source: 'default' };

    if (!fs.existsSync(path.dirname(this.cachePath))) {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
    }

    this.loadCache();
    this._applyEnvOverride();
  }

  /** Allow manual override via .env FII_BIAS=BEARISH|BULLISH|NEUTRAL|STRONGLY_BEARISH|STRONGLY_BULLISH */
  _applyEnvOverride() {
    const override = process.env.FII_BIAS?.trim().toUpperCase();
    if (!override || override === 'AUTO') return;
    const map = {
      STRONGLY_BULLISH: 0.70,
      BULLISH:          0.52,
      NEUTRAL:          0.50,
      BEARISH:          0.48,
      STRONGLY_BEARISH: 0.30,
    };
    if (map[override] !== undefined) {
      this.fiiData.longRatio = map[override];
      this.fiiData.source = 'env-override';
      this.updateBias();
      log.info(`FII_BIAS override from .env: ${this.currentBias}`);
    }
  }

  loadCache() {
    if (fs.existsSync(this.cachePath)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
        this.fiiData = { ...this.fiiData, ...data };
        this.updateBias();
        log.info(`Loaded cached FII bias (${data.lastUpdated}): ${this.currentBias} (${(this.fiiData.longRatio * 100).toFixed(0)}% Long)`);
      } catch (e) { /* ignore */ }
    }
  }

  saveCache() {
    fs.writeFileSync(this.cachePath, JSON.stringify(this.fiiData, null, 2));
  }

  updateBias() {
    const d = this.fiiData;
    if (!d.fii || !d.pro || !d.client) {
      // Fallback for legacy / Layer 1 (Trade API)
      const r = d.longRatio;
      if (r > 0.60)      this.currentBias = 'Strongly Bullish';
      else if (r > 0.52) this.currentBias = 'Bullish';
      else if (r < 0.40) this.currentBias = 'Strongly Bearish';
      else if (r < 0.48) this.currentBias = 'Bearish';
      else               this.currentBias = 'Neutral';
      return;
    }

    const fiiLong = d.fii.net > 0;
    const proLong = d.pro.net > 0;
    const clientShort = d.client.net < 0;

    // THE GOLDEN RULE: Institutions (FII/PRO) vs Retail (CLIENT)
    if (fiiLong && proLong && clientShort) {
      this.currentBias = 'Strongly Bullish (Institutional Synergy)';
    } else if (!fiiLong && !proLong && !clientShort) {
      this.currentBias = 'Strongly Bearish (Institutional Synergy)';
    } else if (fiiLong && proLong) {
      this.currentBias = 'Bullish (FII+PRO Aligned)';
    } else if (!fiiLong && !proLong) {
      this.currentBias = 'Bearish (FII+PRO Aligned)';
    } else if (fiiLong && !proLong) {
      this.currentBias = 'Mixed (FII Long, Pro Short)';
    } else if (!fiiLong && proLong) {
      this.currentBias = 'Mixed (FII Short, Pro Long)';
    } else {
      this.currentBias = 'Neutral';
    }
  }

  /**
   * Layer 1: NSE fiidiiTradeReact — returns today's net FII cash + futures buy/sell.
   * This is a JSON API that NSE exposes publicly (used by their own website).
   */
  async _fetchFromTradeAPI() {
    try {
      // First hit the main page to get a session cookie
      await httpsGet('https://www.nseindia.com/', NSE_HEADERS);
      await new Promise(r => setTimeout(r, 1000));

      const res = await httpsGet('https://www.nseindia.com/api/fiidiiTradeReact', NSE_HEADERS);
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);

      const data = JSON.parse(res.body);
      if (!Array.isArray(data) || data.length === 0) throw new Error('Empty response');

      // Find the most recent date's FII row specifically
      const fiiRow = data.find(row => row.category === 'FII/FPI');
      if (!fiiRow) throw new Error('FII/FPI category not found in response');

      // netVal is net purchase (positive = buying, negative = selling)
      const netVal = parseFloat(fiiRow.buyValue || 0) - parseFloat(fiiRow.sellValue || 0);
      log.info(`NSE FII Trade API: Category=${fiiRow.category}, Net = ₹${netVal.toFixed(0)} Cr (${netVal >= 0 ? 'Buying' : 'Selling'})`);

      // Derive a long ratio proxy from net buy/sell magnitude
      // We use a sigmoid: ratio = 0.5 + sigmoid(netVal / 4000)
      // 4000 Cr is a strong move for a single category
      const scale = netVal / 4000;
      const sigmoid = 1 / (1 + Math.exp(-scale));
      // Clamp between 0.2 and 0.8
      this.fiiData.longRatio = Math.max(0.2, Math.min(0.8, sigmoid));
      this.fiiData.netBuy = netVal;
      this.fiiData.lastUpdated = fiiRow.date || new Date().toISOString().split('T')[0];
      this.fiiData.source = 'nse-trade-api';
      this.updateBias();
      this.saveCache();
      log.info(`FII Bias updated from NSE Trade API: ${this.currentBias} (${(this.fiiData.longRatio * 100).toFixed(0)}% Long)`);
      return true;
    } catch (e) {
      log.warn(`NSE Trade API failed: ${e.message}`);
      return false;
    }
  }

  /**
   * Layer 2: NSE Participant OI CSV archive (end-of-day futures positions).
   * Tries yesterday and goes back up to 3 days.
   */
  async _fetchFromParticipantCSV() {
    const dateStr = (d) => {
      const dd = String(d.getDate()).padStart(2, '0');
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      return `${dd}${mm}${d.getFullYear()}`;
    };

    let attempt = new Date();
    attempt.setDate(attempt.getDate() - 1); // yesterday's EOD data

    for (let i = 0; i < 4; i++) {
      const url = `https://nsearchives.nseindia.com/content/nsccl/fao_participant_oi_${dateStr(attempt)}.csv`;
      try {
        const res = await httpsGet(url, NSE_HEADERS);
        if (res.status === 200 && res.body.includes('FII')) {
          return this._parseParticipantCSV(res.body, attempt);
        }
      } catch (e) { /* try previous day */ }
      attempt.setDate(attempt.getDate() - 1);
    }
    return false;
  }

  _parseParticipantCSV(csvContent, date) {
    const lines = csvContent.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 5) return false; // Client, DII, FII, Pro, Total

    const headers = lines[0].split(',').map(h => h.trim());
    const idxLong = headers.findIndex(h => h.includes('Future Index Long'));
    const idxShort = headers.findIndex(h => h.includes('Future Index Short'));

    if (idxLong < 0 || idxShort < 0) return false;

    const getData = (name) => {
      const row = lines.find(l => l.toUpperCase().startsWith(name.toUpperCase()));
      if (!row) return null;
      const cols = row.split(',').map(c => parseInt(c.trim()) || 0);
      return { long: cols[idxLong], short: cols[idxShort] };
    };

    const fii = getData('FII');
    const pro = getData('PRO');
    const client = getData('CLIENT');

    if (!fii || !pro || !client) return false;

    // Calculate Net Positions
    const fiiNet = fii.long - fii.short;
    const proNet = pro.long - pro.short;
    const clientNet = client.long - client.short;

    // Calculate Long Ratios
    const fiiRatio = fii.long / (fii.long + fii.short);
    const proRatio = pro.long / (pro.long + pro.short);
    const clientRatio = client.long / (client.long + client.short);

    this.fiiData = {
      ...this.fiiData,
      longRatio: fiiRatio, // Base ratio on FII for legacy compatibility
      fii: { net: fiiNet, ratio: fiiRatio, raw: fii },
      pro: { net: proNet, ratio: proRatio, raw: pro },
      client: { net: clientNet, ratio: clientRatio, raw: client },
      lastUpdated: date.toISOString().split('T')[0],
      source: 'nse-participant-csv'
    };

    this.updateBias();
    this.saveCache();

    log.info(`Institutional Audit: FII Net=${fiiNet}, Pro Net=${proNet}, Retail Net=${clientNet}`);
    log.info(`Institutional Bias: ${this.currentBias}`);

    return true;
  }

  /** Main entry: tries all layers in order */
  async fetchLatestData() {
    log.info('Fetching FII sentiment data...');

    // Env override takes priority — skip network if set
    if (process.env.FII_BIAS && process.env.FII_BIAS.toUpperCase() !== 'AUTO') {
      this._applyEnvOverride();
      return true;
    }

    try {
      // Layer 1: participant OI CSV (Derivatives — Higher Conviction for Intraday)
      if (await this._fetchFromParticipantCSV()) return true;
    } catch (e) {
      log.debug('NSE Participant CSV failed:', e.message);
    }

    try {
      // Layer 2: live NSE Trade API (Cash Market)
      if (await this._fetchFromTradeAPI()) return true;
    } catch (e) {
      log.debug('NSE Trade API failed:', e.message);
    }

    log.warn('All FII data sources failed. Tip: set FII_BIAS=BEARISH in .env to override manually.');
    return false;
  }

  getBias() {
    return {
      sentiment: this.currentBias,
      ratio: this.fiiData.longRatio,
      netBuy: this.fiiData.netBuy,
      source: this.fiiData.source,
      raw: this.fiiData.raw,
    };
  }

  /**
   * Phase 2: unified shape that matches src/data-sources/* trackers.
   * fii-composite consumes this without ducktyping.
   */
  getSnapshot() {
    return {
      ratio: this.fiiData.longRatio,
      netBuy: this.fiiData.netBuy,
      bias: this.currentBias,
      source: this.fiiData.source,
      ts: this.fiiData.lastUpdated,
    };
  }
}

export default FIISentimentTracker;
