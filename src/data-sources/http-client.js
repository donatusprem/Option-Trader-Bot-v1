/**
 * Shared retrying fetch wrapper for external data sources (Yahoo Finance, etc.)
 * Used by usd-inr, oil-gold, and any future HTTP poller.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('HttpClient');

/**
 * Fetch with exponential backoff retry. Returns parsed JSON.
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number }} opts
 * @param {{ retries?: number, backoffMs?: number }} cfg
 */
export async function fetchWithRetry(url, opts = {}, { retries = 3, backoffMs = 500 } = {}) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), opts.timeoutMs || 5000);
      const res = await fetch(url, { ...opts, signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      log.debug(`fetch retry ${i + 1}/${retries}`, { url, err: e.message });
      if (i < retries - 1) {
        await new Promise((r) => setTimeout(r, backoffMs * (i + 1)));
      }
    }
  }
  throw lastErr;
}

export default { fetchWithRetry };
