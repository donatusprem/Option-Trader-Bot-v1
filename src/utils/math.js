/**
 * Mathematical utilities for options pricing, statistics, and the Kelly Criterion.
 */

// ─── Normal Distribution ───────────────────────────────────────────────────────

/** Standard normal CDF (Abramowitz & Stegun approximation) */
export function normCDF(x) {
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x) / Math.SQRT2;
  const t = 1.0 / (1.0 + p * x);
  const y = 1.0 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1.0 + sign * y);
}

/** Standard normal PDF */
export function normPDF(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

// ─── Black-Scholes-Merton ──────────────────────────────────────────────────────

/**
 * BSM option price
 * @param {'CE'|'PE'} type - Call or Put
 * @param {number} S - Spot price
 * @param {number} K - Strike price
 * @param {number} T - Time to expiry in years
 * @param {number} r - Risk-free rate (annualized)
 * @param {number} sigma - Implied volatility (annualized)
 */
export function bsmPrice(type, S, K, T, r, sigma) {
  if (T <= 0) return type === 'CE' ? Math.max(S - K, 0) : Math.max(K - S, 0);
  if (sigma <= 0) return type === 'CE' ? Math.max(S - K, 0) : Math.max(K - S, 0);

  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  
  let price;
  if (type === 'CE') {
    price = S * normCDF(d1) - K * Math.exp(-r * T) * normCDF(d2);
  } else {
    price = K * Math.exp(-r * T) * normCDF(-d2) - S * normCDF(-d1);
  }

  if (isNaN(price)) {
    console.error(`BSM_PRICE_NAN: type=${type}, S=${S}, K=${K}, T=${T}, r=${r}, sigma=${sigma}`);
  }
  return price;
}

/**
 * Implied Volatility via Newton-Raphson
 * @param {'CE'|'PE'} type
 * @param {number} marketPrice - Observed option premium
 * @param {number} S - Spot
 * @param {number} K - Strike
 * @param {number} T - Time to expiry (years)
 * @param {number} r - Risk-free rate
 * @returns {number|null} IV or null if not converged
 */
export function impliedVolatility(type, marketPrice, S, K, T, r, maxIter = 100, tol = 1e-5) {
  if (T <= 0 || marketPrice <= 0) return null;

  // Intrinsic value guard — market price below intrinsic is arbitrage noise
  const intrinsic = type === 'CE' ? Math.max(S - K, 0) : Math.max(K - S, 0);
  if (marketPrice < intrinsic) return null;

  // Skip deep OTM options with price < ₹2 — BSM solver diverges on these
  if (marketPrice < 2 && intrinsic === 0) return null;

  let sigma = 0.3; // initial guess ~30% vol
  for (let i = 0; i < maxIter; i++) {
    const price = bsmPrice(type, S, K, T, r, sigma);
    // NOTE: bsmVega returns vega per 1% vol move (divided by 100).
    // N-R needs derivative per decimal unit, so multiply by 100.
    const vega = bsmVega(S, K, T, r, sigma) * 100;
    if (vega < 1e-6) break;
    const diff = price - marketPrice;
    if (Math.abs(diff) < tol) break;
    sigma -= diff / vega;
    if (sigma <= 0.01) sigma = 0.01;
    if (sigma > 2.0) sigma = 2.0;
  }

  // Sanity check: IV should be in a realistic range (5%–150%)
  if (sigma < 0.05 || sigma > 1.5) return null;
  return sigma;
}

// ─── Greeks ────────────────────────────────────────────────────────────────────

export function bsmDelta(type, S, K, T, r, sigma) {
  if (T <= 0) return type === 'CE' ? (S > K ? 1 : 0) : (S < K ? -1 : 0);
  if (sigma <= 0) return type === 'CE' ? (S > K ? 1 : 0) : (S < K ? -1 : 0);

  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  const delta = type === 'CE' ? normCDF(d1) : normCDF(d1) - 1;

  if (isNaN(delta)) {
    console.error(`BSM_DELTA_NAN: type=${type}, S=${S}, K=${K}, T=${T}, r=${r}, sigma=${sigma}`);
  }
  return delta;
}

export function bsmGamma(S, K, T, r, sigma) {
  if (T <= 0) return 0;
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  return normPDF(d1) / (S * sigma * Math.sqrt(T));
}

export function bsmTheta(type, S, K, T, r, sigma) {
  if (T <= 0) return 0;
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  const term1 = -(S * normPDF(d1) * sigma) / (2 * Math.sqrt(T));
  if (type === 'CE') {
    return (term1 - r * K * Math.exp(-r * T) * normCDF(d2)) / 365;
  } else {
    return (term1 + r * K * Math.exp(-r * T) * normCDF(-d2)) / 365;
  }
}

export function bsmVega(S, K, T, r, sigma) {
  if (T <= 0) return 0;
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * Math.sqrt(T));
  return S * Math.sqrt(T) * normPDF(d1) / 100; // per 1% move in vol
}

// ─── Kelly Criterion ───────────────────────────────────────────────────────────

/**
 * Basic Kelly fraction: f* = (p * b - q) / b
 * where p = win probability, b = win/loss ratio, q = 1 - p
 */
export function basicKelly(winRate, winLossRatio) {
  const q = 1 - winRate;
  return (winRate * winLossRatio - q) / winLossRatio;
}

/**
 * Risk-Constrained Kelly via bisection method.
 * Finds optimal fraction b1 that maximizes log-growth while constraining
 * Prob(wealth < alpha) < beta.
 *
 * @param {number} pi - winning probability
 * @param {number} P - payoff of winning case (gross, e.g. 2.0 means 100% gain)
 * @param {number} alpha - disaster drawdown level (e.g. 0.3 = 30% of capital)
 * @param {number} beta - max probability of hitting alpha (e.g. 0.05 = 5%)
 * @returns {number} optimal fraction to bet
 */
export function riskConstrainedKelly(pi, P, alpha, beta) {
  const lambda = Math.log(beta) / Math.log(alpha);

  // Check if unconstrained Kelly satisfies constraint
  const basicF = (pi * P - 1) / (P - 1);
  if (basicF <= 0) return 0;

  const constraintValue = (b1) => {
    const winWealth = b1 * P + (1 - b1);
    const lossWealth = 1 - b1;
    if (winWealth <= 0 || lossWealth <= 0) return Infinity;
    return pi * Math.pow(winWealth, -lambda) + (1 - pi) * Math.pow(lossWealth, -lambda);
  };

  if (constraintValue(basicF) <= 1) return basicF;

  // Bisection to find the largest b1 where constraint ≤ 1
  let low = 0, high = basicF;
  for (let i = 0; i < 100; i++) {
    const mid = (low + high) / 2;
    if (constraintValue(mid) <= 1) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * Calculate fractional Kelly (apply a multiplier to reduce aggressiveness)
 */
export function fractionalKelly(winRate, winLossRatio, fraction = 0.5, alpha = 0.3, beta = 0.05) {
  const P = 1 + winLossRatio; // gross payoff
  const fullKelly = riskConstrainedKelly(winRate, P, alpha, beta);
  return Math.max(0, fullKelly * fraction);
}

// ─── Statistics ────────────────────────────────────────────────────────────────

export function mean(arr) {
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

export function stddev(arr) {
  const m = mean(arr);
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1));
}

export function percentile(arr, p) {
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(idx);
  const frac = idx - lower;
  if (lower + 1 < sorted.length) {
    return sorted[lower] * (1 - frac) + sorted[lower + 1] * frac;
  }
  return sorted[lower];
}

/** Calculate log returns from prices array */
export function logReturns(prices) {
  const returns = [];
  for (let i = 1; i < prices.length; i++) {
    returns.push(Math.log(prices[i] / prices[i - 1]));
  }
  return returns;
}

/** Annualized historical volatility from daily closes */
export function historicalVolatility(closes, tradingDays = 252) {
  const lr = logReturns(closes);
  return stddev(lr) * Math.sqrt(tradingDays);
}

/** Round to nearest valid tick */
export function roundToTick(price, tickSize = 0.05) {
  return Math.round(price / tickSize) * tickSize;
}
