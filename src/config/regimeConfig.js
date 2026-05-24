// src/config/regimeConfig.js
/**
 * Load regime detection thresholds from JSON config.
 * Falls back to built‑in defaults if the file cannot be read.
 */
import fs from 'fs';
import path from 'path';

const DEFAULTS = {
  // HMM emission thresholds (matching extractFeatures outputs)
  minADX: 25,
  maxADX: 20,
  emaSlopeUp: 0.005,
  emaSlopeDown: -0.005,
  // Rule‑based thresholds
  adxTrend: 25,
  emaSlopeTrend: 0.005,
  bbWidthRange: 4,
  atrRatioBreakout: 1.2,
  vixVolatile: 22,
  vixExtreme: 28,
  volumeRatioThreshold: 1.5
};

let cachedConfig = null;
export function loadRegimeConfig() {
  if (cachedConfig) return cachedConfig;
  const cfgPath = path.resolve('config', 'regime-config.json');
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const parsed = JSON.parse(raw);
    cachedConfig = { ...DEFAULTS, ...parsed };
  } catch (e) {
    // If file missing or invalid, use defaults
    cachedConfig = { ...DEFAULTS };
  }
  return cachedConfig;
}

/** Reset the module-level cache (useful in tests / after calibration). */
export function invalidateRegimeConfigCache() {
  cachedConfig = null;
}
