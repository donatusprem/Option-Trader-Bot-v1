/**
 * Backtest UI — collects parameters, calls /api/backtest, renders results.
 * Works both embedded in index.html (single-page) and as standalone backtest.html.
 */

// Use API_URL from app.js when embedded; fall back to own constant when standalone
const BT_API = (typeof API_URL !== 'undefined') ? API_URL : `http://${location.hostname}:3000/api`;

// When standalone (backtest.html): run the clock and set default toDate ourselves
if (typeof connect === 'undefined') {
  setInterval(() => {
    const el = document.getElementById('clock');
    if (el) el.textContent = new Date().toLocaleTimeString('en-IN',
      { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }, 1000);
  const td = document.getElementById('toDate');
  if (td) td.value = new Date().toISOString().split('T')[0];
}

// Called when the backtest tab is first activated (sets default toDate)
function initBacktestTab() {
  const td = document.getElementById('toDate');
  if (td && !td.value) td.value = new Date().toISOString().split('T')[0];
}

// ── Slider value display ───────────────────────────────────────────────────
function updateBtVal(el) {
  const v = document.getElementById('val-' + el.id);
  if (v) v.textContent = el.value;
}
// Alias for standalone backtest.html which uses updateVal()
function updateVal(el) { updateBtVal(el); }

// ── Collect parameters from the form ──────────────────────────────────────
function collectParams() {
  const g = id => document.getElementById(id);
  return {
    fromDate:             g('fromDate').value,
    toDate:               g('toDate').value,
    interval:             g('interval').value,
    signalThreshold:      +g('signalThreshold').value,
    requiredConfirmations:+g('requiredConfirmations').value,
    minVolumeMultiple:    +g('minVolumeMultiple').value,
    stopLossPct:          +g('stopLossPct').value,
    targetProfitPct:      +g('targetProfitPct').value,
    otmOffset:            +g('otmOffset').value,
    strikeMode:           g('strikeMode').value,
    capital:              +g('capital').value,
    positionPct:          +g('positionPct').value,
    assumedIV:            +g('assumedIV').value,
    avoidFirstHour:       g('avoidFirstHour').checked,
    avoidLastHour:        g('avoidLastHour').checked,
    supertrendPeriod:     +g('supertrendPeriod').value,
    supertrendMultiplier: +g('supertrendMultiplier').value,
    rsiPeriod:            +g('rsiPeriod').value,
    emaFast:              +g('emaFast').value,
    emaMedium:            +g('emaMedium').value,
    emaSlow:              +g('emaSlow').value,
  };
}

// ── Main run function ──────────────────────────────────────────────────────
async function runBacktest() {
  const btn   = document.getElementById('runBtn');
  const main  = document.getElementById('btMain');

  btn.disabled = true;
  btn.textContent = '⏳ Running...';

  main.innerHTML = `
    <div class="bt-placeholder">
      <div class="bt-spinner"></div>
      <p style="margin-top:12px">Fetching historical data and running simulation...</p>
      <p style="font-size:11px;color:var(--text-muted)">This may take 5–15 seconds depending on the date range</p>
    </div>`;

  try {
    const params = collectParams();
    const res    = await fetch(`${BT_API}/backtest`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(params),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    const data = await res.json();
    renderResults(data, params);

  } catch (e) {
    main.innerHTML = `
      <div class="bt-error">
        <strong>Backtest failed:</strong> ${e.message}
      </div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = '▶ RUN BACKTEST';
  }
}

// ── Render results ─────────────────────────────────────────────────────────
function renderResults(data, params) {
  const { trades, metrics, equityCurve, candleCount } = data;
  const main = document.getElementById('btMain');

  // No trades case
  if (!trades || trades.length === 0) {
    main.innerHTML = `
      <div class="bt-error">
        ${metrics.message || 'No trades were triggered with these parameters.'}
        <br><small style="opacity:0.7;margin-top:6px;display:block">
          Try lowering Signal Threshold or Min Confirmations.
        </small>
      </div>`;
    return;
  }

  main.innerHTML = `
    <div id="metricsGrid" class="bt-metrics"></div>
    <div class="bt-chart-panel">
      <div class="bt-chart-header">
        <span class="bt-chart-title">Equity Curve — Cumulative P&amp;L</span>
        <span style="font-size:11px;color:var(--text-muted)">${candleCount} bars · ${params.interval}</span>
      </div>
      <div id="equityChart"></div>
    </div>
    <div class="bt-table-panel">
      <div class="bt-table-header">
        <span class="bt-table-title">Trade Log</span>
        <span class="bt-table-count">${trades.length} trades</span>
      </div>
      <div class="bt-table-wrap">
        <table class="bt-table" id="tradeTable">
          <thead>
            <tr>
              <th>#</th>
              <th>Entry</th>
              <th>Exit</th>
              <th>Type</th>
              <th>Strike</th>
              <th>Entry ₹</th>
              <th>Exit ₹</th>
              <th>Spot In</th>
              <th>DTE</th>
              <th>Lots</th>
              <th>P&amp;L ₹</th>
              <th>P&amp;L %</th>
              <th>Score</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody id="tradeBody"></tbody>
        </table>
      </div>
    </div>`;

  renderMetrics(metrics, params);
  renderEquityChart(equityCurve);
  renderTradeTable(trades);
}

// ── Metrics cards ──────────────────────────────────────────────────────────
function renderMetrics(m, params) {
  const cards = [
    { label: 'Total P&L',      value: `₹${m.totalPnl.toLocaleString()}`,  cls: m.totalPnl >= 0 ? 'positive' : 'negative', sub: `${m.returnPct}% return` },
    { label: 'Win Rate',       value: `${m.winRate}%`,   cls: m.winRate >= 50 ? 'positive' : 'negative',       sub: `${m.wins}W / ${m.losses}L` },
    { label: 'Profit Factor',  value: m.profitFactor,    cls: m.profitFactor >= 1.5 ? 'positive' : m.profitFactor >= 1 ? 'amber' : 'negative', sub: 'gross win / gross loss' },
    { label: 'Expectancy',     value: `₹${m.expectancy}`, cls: m.expectancy >= 0 ? 'positive' : 'negative',    sub: 'per trade avg' },
    { label: 'Avg Win',        value: `₹${m.avgWin.toLocaleString()}`,    cls: 'positive', sub: 'avg profitable trade' },
    { label: 'Avg Loss',       value: `₹${m.avgLoss.toLocaleString()}`,   cls: 'negative', sub: 'avg losing trade' },
    { label: 'W/L Ratio',      value: m.winLossRatio,    cls: m.winLossRatio >= 1.5 ? 'positive' : 'amber',   sub: 'avg win ÷ avg loss' },
    { label: 'Max Drawdown',   value: `${m.maxDrawdownPct}%`, cls: m.maxDrawdownPct < 20 ? 'positive' : m.maxDrawdownPct < 40 ? 'amber' : 'negative', sub: 'peak-to-trough' },
    { label: 'Max Consec Loss',value: m.maxConsecLosses, cls: m.maxConsecLosses <= 3 ? 'neutral' : 'negative', sub: 'in a row' },
    { label: 'Total Trades',   value: m.totalTrades,     cls: 'cyan',  sub: `${params.fromDate} → ${params.toDate}` },
    { label: 'Final Capital',  value: `₹${m.finalCapital.toLocaleString()}`, cls: m.finalCapital >= params.capital ? 'positive' : 'negative', sub: `started ₹${Number(params.capital).toLocaleString()}` },
    { label: 'Best Trade',     value: `₹${m.bestTrade.toLocaleString()}`,  cls: 'positive', sub: 'single best P&L' },
    { label: 'Worst Trade',    value: `₹${m.worstTrade.toLocaleString()}`, cls: 'negative', sub: 'single worst P&L' },
  ];

  document.getElementById('metricsGrid').innerHTML = cards.map(c => `
    <div class="bt-metric-card">
      <div class="bt-metric-label">${c.label}</div>
      <div class="bt-metric-value ${c.cls}">${c.value}</div>
      <div class="bt-metric-sub">${c.sub}</div>
    </div>`).join('');
}

// ── Equity curve chart ─────────────────────────────────────────────────────
function renderEquityChart(equityCurve) {
  if (!equityCurve || equityCurve.length === 0) return;

  const container = document.getElementById('equityChart');
  if (!container || typeof LightweightCharts === 'undefined') return;

  const chart = LightweightCharts.createChart(container, {
    width:  container.clientWidth,
    height: 220,
    layout: { background: { color: '#1a1f2e' }, textColor: '#94a3b8' },
    grid:   { vertLines: { color: '#2a3040' }, horzLines: { color: '#2a3040' } },
    rightPriceScale: { borderColor: '#2a3040' },
    timeScale:       { borderColor: '#2a3040', timeVisible: true },
    crosshair:       { mode: LightweightCharts.CrosshairMode.Normal },
  });

  // Equity line (cumulative P&L)
  const equityLine = chart.addLineSeries({
    color:     '#06b6d4',
    lineWidth: 2,
    title:     'Cum P&L (₹)',
  });

  // Zero baseline
  const zeroLine = chart.addLineSeries({
    color:       'rgba(100,116,139,0.4)',
    lineWidth:   1,
    lineStyle:   LightweightCharts.LineStyle.Dashed,
    priceScaleId:'right',
  });

  // Convert dates to Unix timestamps (LightweightCharts requires seconds)
  const lineData = equityCurve.map(p => ({
    time:  Math.floor(new Date(p.date).getTime() / 1000),
    value: p.cumPnl,
  }));

  // Deduplicate timestamps (same-day multiple trades → take last value)
  const seen = new Map();
  for (const d of lineData) seen.set(d.time, d.value);
  const dedupedLine = Array.from(seen.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([time, value]) => ({ time, value }));

  equityLine.setData(dedupedLine);
  zeroLine.setData([
    { time: dedupedLine[0].time, value: 0 },
    { time: dedupedLine[dedupedLine.length - 1].time, value: 0 },
  ]);

  chart.timeScale().fitContent();

  new ResizeObserver(() => {
    if (chart && container) chart.applyOptions({ width: container.clientWidth });
  }).observe(container);
}

// ── Trade table ────────────────────────────────────────────────────────────
function renderTradeTable(trades) {
  const body = document.getElementById('tradeBody');
  body.innerHTML = trades.map((t, i) => {
    const pnlCls  = t.pnl >= 0 ? 'td-pnl-pos' : 'td-pnl-neg';
    const typeCls = t.optionType === 'CE' ? 'td-type-ce' : 'td-type-pe';
    const reasonCls = `reason-badge reason-${t.exitReason}`;
    return `
      <tr>
        <td style="color:var(--text-muted)">${i + 1}</td>
        <td>${t.entryDate}</td>
        <td>${t.exitDate}</td>
        <td class="${typeCls}" style="font-weight:700">${t.optionType} ${t.signal === 'BUY_CALL' ? '▲' : '▼'}</td>
        <td>${t.strike}</td>
        <td>₹${t.entryPrice.toFixed(2)}</td>
        <td>₹${t.exitPrice.toFixed(2)}</td>
        <td>${t.entrySpot.toLocaleString()}</td>
        <td>${t.dte}</td>
        <td>${t.lots}</td>
        <td class="${pnlCls}">₹${t.pnl.toLocaleString()}</td>
        <td class="${pnlCls}">${t.pnlPct}%</td>
        <td style="color:var(--accent-cyan)">${t.score}</td>
        <td><span class="${reasonCls}">${t.exitReason.replace('_', ' ')}</span></td>
      </tr>`;
  }).join('');
}
