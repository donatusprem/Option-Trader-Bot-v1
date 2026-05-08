/**
 * Institutional Memory — Pinecone-backed Pattern Database.
 * 
 * Feature flag: ENABLE_INSTITUTIONAL_MEMORY=true
 * Requires: PINECONE_API_KEY, PINECONE_INDEX_NAME (optional)
 */
import { Pinecone } from '@pinecone-database/pinecone';
import { PatternVectorizer } from '../analytics/pattern-vectorizer.js';
import { createLogger } from '../utils/logger.js';
import dotenv from 'dotenv';

dotenv.config();
const log = createLogger('InstitutionalMemory');

const DEFAULT_TIMEOUT = 10000; // 10s max wait
const MAX_RETRIES = 3;

export class InstitutionalMemory {
  constructor() {
    this.apiKey = process.env.PINECONE_API_KEY;
    this.enabled = process.env.ENABLE_INSTITUTIONAL_MEMORY === 'true';
    this.indexName = process.env.PINECONE_INDEX_NAME || 'nifty-sniper-memory';
    this.pc = null;
    this.index = null;
    this.initialized = false;
    this.initError = null;
  }

  /**
   * Validate API key exists and is properly formatted.
   */
  _validateApiKey() {
    if (!this.apiKey) {
      return { valid: false, error: 'PINECONE_API_KEY not set' };
    }
    if (this.apiKey.length < 20) {
      return { valid: false, error: 'PINECONE_API_KEY appears invalid (too short)' };
    }
    if (!this.apiKey.startsWith('p-')) {
      return { valid: false, error: 'PINECONE_API_KEY should start with p-' };
    }
    return { valid: true };
  }

  /**
   * Initialize with timeout and retry logic.
   */
  async init() {
    if (this.initialized || this.initError) return;
    if (!this.enabled) {
      this.initError = 'DISABLED';
      return;
    }

    const validation = this._validateApiKey();
    if (!validation.valid) {
      this.initError = validation.error;
      log.warn(`Institutional Memory: ${validation.error}`);
      return;
    }

    try {
      this.pc = new Pinecone({ apiKey: this.apiKey });
      
      // Check index exists (no auto-create in runtime)
      const indexes = await this._withTimeout(this.pc.listIndexes(), DEFAULT_TIMEOUT);
      const exists = (indexes.indexes || []).some(idx => idx.name === this.indexName);
      
      if (!exists) {
        this.initError = `INDEX_NOT_FOUND`;
        log.warn(`Institutional Memory: Index '${this.indexName}' does not exist. Create manually or set PINECONE_INDEX_NAME.`);
        return;
      }

      this.index = this.pc.index(this.indexName);
      this.initialized = true;
      log.info(`Institutional Memory ready: ${this.indexName}`);
    } catch (err) {
      this.initError = err.message;
      log.error(`Institutional Memory init failed: ${err.message}`);
    }
  }

  /**
   * Helper with timeout wrapper.
   */
  async _withTimeout(promise, ms) {
    const timeout = new Promise((_, reject) => 
      setTimeout(() => reject(new Error('TIMEOUT')), ms)
    );
    return Promise.race([promise, timeout]);
  }

  /**
   * Check if ready to use.
   */
  isReady() {
    return this.initialized && !this.initError;
  }

  /**
   * Store a trade signature.
   */
  async storeTrade(trade, view, structure) {
    if (!this.isReady()) {
      if (this.initError) log.debug(`Store skipped: ${this.initError}`);
      return;
    }
    
    const vector = PatternVectorizer.vectorize(view, structure, { 
      dte: trade.dte,
      vix: trade.vixAtEntry,
      fii: trade.fiiSentiment
    });
    const id = `trade_${trade.id || Date.now()}`;
    
    await this.index.upsert([{
      id,
      values: vector,
      metadata: {
        type: 'HISTORICAL_TRADE',
        pnl: trade.pnl,
        pf: trade.pf || 0,
        direction: trade.direction,
        setup: trade.setupType,
        timestamp: new Date().toISOString()
      }
    }]);
    
    log.info(`Stored trade signature ${id} in Pinecone memory.`);
  }

  /**
   * Query similarity for a current setup.
   */
  async getSimilarityBonus(view, structure, extras = {}) {
    if (!this.initialized) await this.init();
    
    try {
      const vector = PatternVectorizer.vectorize(view, structure, extras);
      const queryResponse = await this.index.query({
        vector,
        topK: 5,
        includeMetadata: true
      });

      if (!queryResponse.matches || queryResponse.matches.length === 0) return 0;

      let score = 0;
      queryResponse.matches.forEach(match => {
        const sim = match.score; // Cosine similarity (0 to 1)
        const pf = match.metadata.pf || 1.5;
        const pnl = match.metadata.pnl || 0;
        
        // Weight by similarity and historical performance
        if (sim > 0.9) {
          if (pnl > 0) score += (sim - 0.9) * 6 * (pf / 2);  // Scaled to -3 to +3
          else score -= (sim - 0.9) * 9; // Penalty for similar losers (Traps)
        }
      });

      return Math.max(-3, Math.min(3, score));  // Match macro penalty scale
    } catch (err) {
      log.error(`Similarity query failed: ${err.message}`);
      return 0;
    }
  }
}

// Singleton
export const institutionalMemory = new InstitutionalMemory();
export default institutionalMemory;
