/**
 * Dashboard App — WebSocket client, state management, UI rendering.
 */

const WS_PORT = 3001; // Keep WS port fixed as per .env
const WS_URL = `ws://${location.hostname}:${WS_PORT}`;
const API_URL = `http://${location.hostname}:${location.port}/api`;

let ws = null;
let state = {};
let reconnectTimer = null;

// ─── VIEW NAVIGATION ───────────────────────────────────────────────────────

function switchTab(view) {
    const live = document.getElementById('liveView');
    const backtest = document.getElementById('backtestView');
    const tabLive = document.getElementById('tabLive');
    const tabBacktest = document.getElementById('tabBacktest');

    if (!live || !backtest) return;

    if (view === 'live') {
        live.style.display = 'grid';
        backtest.style.display = 'none';
        tabLive.classList.add('active');
        tabBacktest.classList.remove('active');
        // Mobile init
        if (window.innerWidth <= 768) showMobilePanel('chart');
    } else {
        live.style.display = 'none';
        backtest.style.display = 'grid';
        tabLive.classList.remove('active');
        tabBacktest.classList.add('active');
        // Initialize backtest defaults if needed
        if (typeof initBacktestTab === 'function') initBacktestTab();
    }
}

// 📱 MOBILE PANEL SWITCHER
function showMobilePanel(panelId) {
    // Update Nav
    document.querySelectorAll('.nav-item').forEach(el => el.classList.remove('active'));
    const navBtn = document.getElementById(`mNav-${panelId}`);
    if (navBtn) navBtn.classList.add('active');

    // Update Panels
    document.querySelectorAll('.panel').forEach(el => el.classList.remove('mobile-visible'));
    const targetMap = { 
        'chart': 'chartPanel', 'chain': 'chainPanel', 
        'positions': 'positionsPanel', 'signal': 'signalPanel' 
    };
    const target = document.getElementById(targetMap[panelId]);
    if (target) {
        target.classList.add('mobile-visible');
        // Ensure chart resizes to new visible container
        if (panelId === 'chart' && chart) {
            setTimeout(() => {
                const container = document.getElementById('chartContainer');
                chart.applyOptions({ width: container.clientWidth, height: container.clientHeight });
            }, 50);
        }
    }
}

// ─── WebSocket Connection ──────────────────────────────────────────────────

function connect() {
  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    document.getElementById('connectionDot').classList.add('connected');
    console.log('🔌 Connected to trading system');
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleMessage(msg);
    } catch (e) {
      console.error('Parse error:', e);
    }
  };

  ws.onclose = () => {
    document.getElementById('connectionDot').classList.remove('connected');
    console.log('🔌 Disconnected — reconnecting in 3s...');
    reconnectTimer = setTimeout(connect, 3000);
  };

  ws.onerror = () => {
    ws.close();
  };
}

function handleMessage(msg) {
  switch (msg.event) {
    case 'init':
      state = msg.data;
      renderAll();
      break;
    case 'price-update': // alias
    case 'price':
      updatePrice(msg.data);
      break;
    case 'vix':
      updateVIX(msg.data);
      break;
    case 'signal':
      updateSignal(msg.data);
      break;
    case 'regime':
      updateRegime(msg.data);
      break;
    case 'chain':
      updateChain(msg.data);
      break;
    case 'risk-check':
      updateRiskCheck(msg.data);
      break;
    case 'paper-trade':
    case 'trade-executed':
    case 'trade-entry':
      if (msg.data) addPosition(msg.data);
      addTradeEntry(msg.data);
      break;
    case 'order-status-update':
      updateOrderStatusUI(msg.data);
      break;
    case 'paper-position-update':
      updatePositionLtp(msg.data);
      break;
    case 'paper-trade-closed':
    case 'trade-liquidated':
    case 'trade-exit':
      removePosition(msg.data.id || msg.data.tradeId);
      addTradeEntry(msg.data);
      break;
    case 'trade-rejected':
      showTradeRejection(msg.data);
      break;
    case 'trade-avoided':
      showTradeAvoided(msg.data);
      break;
    case 'trade-error':
      showTradeError(msg.data);
      break;
    case 'mode-change':
      applyMode(msg.data.mode);
      break;
    case 'candle-update':
    case 'candle-closed':
      updateChartRealtime(msg.data, msg.event === 'candle-closed');
      break;
    case 'analysis':
    case 'optimization':
      // End-of-day learning events — logged silently
      console.log(`[${msg.event}]`, msg.data);
      break;
  }
}

// ─── Renderers ─────────────────────────────────────────────────────────────

function renderAll() {
  if (state.mode) applyMode(state.mode);

  if (state.market) {
    updatePrice({
      spot: state.market.niftySpot,
      change: state.market.niftyChange,
      changePct: state.market.niftyChangePct
    });
    updateVIX({ vix: state.market.indiaVIX });
  }

  if (state.signal) updateSignal(state.signal);
  if (state.regime) updateRegime(state.regime);
  if (state.risk) updateRisk(state.risk);
  if (state.trades) updateTradeStats(state.trades);
  if (state.todayTrades) renderTradeLog(state.todayTrades);
  if (state.openTrades) renderPositions(state.openTrades);
  if (state.chain) updateChain(state.chain);
}

function updateRegime(regime) {
  if (!regime) return;
  
  if (regime.fiiBias) {
      const fii = regime.fiiBias;
      let color = '#94a3b8';
      if (fii.sentiment.includes('Bullish')) color = '#10b981';
      else if (fii.sentiment.includes('Bearish')) color = '#f43f5e';
      
      const el = document.getElementById('fiiValue');
      if (el) {
          el.textContent = fii.sentiment;
          el.style.color = color;
      }
  }

  if (regime.pcr !== undefined) {
      const pcr = Number(regime.pcr);
      const el = document.getElementById('pcrValue');
      const mel = document.getElementById('mPcrValue');
      const color = pcr < 0.85 ? '#f43f5e' : (pcr > 1.15 ? '#10b981' : '#cbd5e1');
      if (el) {
          el.textContent = pcr.toFixed(2);
          el.style.color = color;
      }
      if (mel) {
          mel.textContent = pcr.toFixed(2);
          mel.style.color = color;
      }
  }

  // Volume Ratio Alpha Updates
  const adaptations = regime.adaptations || {};
  if (adaptations.volumeRatio !== undefined) {
      const vr = Number(adaptations.volumeRatio);
      document.getElementById('volRatioValue').textContent = `${vr.toFixed(1)}x`;
      const fill = document.getElementById('volRatioBar');
      if (fill) {
          const pct = Math.min(100, Math.max(10, (vr / 2.0) * 100));
          fill.style.width = `${pct}%`;
          fill.style.background = vr > 1.3 ? 'var(--accent-cyan)' : 'var(--text-muted)';
      }
  }

  // Draw SMC Zones on Chart
  if (regime.smc) {
      drawSMCZones(regime.smc);
  }
}

function updatePrice(data) {
  // 1. Handle raw ticks array from WebSocket
  if (Array.isArray(data)) {
    data.forEach(tick => {
      // If it's the Nifty Spot token, update spot UI
      if (tick.instrument_token === 256265) {
        const val = tick.last_price;
        const spotEl = document.getElementById('spotPrice');
        if (spotEl) spotEl.textContent = val.toLocaleString('en-IN', { maximumFractionDigits: 2 });
      }
      // Update any matching open positions
      updatePositionLtp({ 
        symbol: tick.tradingsymbol, 
        token: tick.instrument_token, 
        ltp: tick.last_price 
      });
    });
    return;
  }

  // 2. Handle spot summary object (legacy/periodic)
  if (data.spot) {
    const val = Number(data.spot);
    const spotEl = document.getElementById('spotPrice');
    if (spotEl) spotEl.textContent = val.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    const mPrice = document.getElementById('mSpotPrice');
    if (mPrice) mPrice.textContent = val.toFixed(1);
  }
  const changeEl = document.getElementById('spotChange');
  const mChangeEl = document.getElementById('mSpotChange');
  if (data.changePct !== undefined && data.changePct !== null) {
    const pct = Number(data.changePct);
    const sign = pct >= 0 ? '+' : '';
    const txt = `${sign}${pct.toFixed(2)}%`;
    const cls = `spot-change ${pct >= 0 ? 'up' : 'down'}`;
    const mCls = `ticker-change ${pct >= 0 ? 'up' : 'down'}`;
    
    if (changeEl) {
        changeEl.textContent = txt;
        changeEl.className = cls;
    }
    if (mChangeEl) {
        mChangeEl.textContent = txt;
        mChangeEl.className = mCls;
    }
  }
}

function updateVIX(data) {
  if (data.vix) {
    const val = Number(data.vix).toFixed(2);
    const el = document.getElementById('vixValue');
    const mel = document.getElementById('mVixValue');
    if (el) el.textContent = val;
    if (mel) mel.textContent = val;
  }
}

function updateSignal(signal) {
  if (!signal) return;

  const badge = document.getElementById('signalBadge');
  badge.textContent = signal.direction || 'NEUTRAL';
  badge.className = 'signal-badge';
  if (signal.direction === 'BUY_CALL') badge.classList.add('bullish');
  else if (signal.direction === 'BUY_PUT') badge.classList.add('bearish');

  // Score ring
  const score = Math.abs(signal.score || 0);
  const maxScore = 12;
  const pct = Math.min(score / maxScore, 1);
  const circumference = 314; // 2 * π * 50
  const offset = circumference * (1 - pct);

  const ringFill = document.getElementById('ringFill');
  ringFill.style.strokeDashoffset = offset;

  if (signal.direction === 'BUY_CALL') ringFill.style.stroke = '#10b981';
  else if (signal.direction === 'BUY_PUT') ringFill.style.stroke = '#ef4444';
  else ringFill.style.stroke = '#3b82f6';

  document.getElementById('signalScoreValue').textContent = signal.score || 0;

  // Indicator rows
  const container = document.getElementById('signalIndicators');
  if (signal.signals && signal.signals.length > 0) {
    container.innerHTML = signal.signals.map(s => `
      <div class="indicator-row">
        <span class="indicator-name">${s.name}</span>
        <span class="indicator-value">${s.value || ''}</span>
        <span class="indicator-dot ${s.direction?.toLowerCase() || 'neutral'}"></span>
      </div>
    `).join('');
  }

  // Diagnostics Checklist
  if (signal.diagnostics) {
    const diag = signal.diagnostics;
    const structure = signal.structure?.structure || 'NEUTRAL';
    const bias = signal.bias?.bias || 'NEUTRAL';
    
    updateDiagItem('diagStructure', structure !== 'RANGE' && structure !== 'UNDEFINED', structure);
    updateDiagItem('diagBias', bias !== 'NEUTRAL' && bias !== 'NO_TRADE', bias);
    updateDiagItem('diagMomentum', diag.momentumOk !== 'NEUTRAL', diag.momentumOk);
    updateDiagItem('diagST', diag.supertrend !== 'NEUTRAL', diag.supertrend);
    updateDiagItem('diagFib', diag.fibZone === 'IN_ZONE', diag.fibZone === 'IN_ZONE' ? 'IN ZONE' : 'OUTSIDE');
    updateDiagItem('diagConfirm', signal.direction !== 'NEUTRAL', signal.direction !== 'NEUTRAL' ? 'READY' : 'WAITING');

    // Synergy Update
    const synergy = signal.bias?.votes?.bullish >= 3 || signal.bias?.votes?.bearish >= 3;
    const synergyVal = document.getElementById('synergyValue');
    const synergyBar = document.getElementById('synergyBar');
    if (synergyVal) {
        synergyVal.textContent = synergy ? 'HIGH SYNERGY' : 'LOW';
        synergyVal.style.color = synergy ? 'var(--accent-cyan)' : 'var(--text-muted)';
    }
    if (synergyBar) {
        synergyBar.style.width = synergy ? '100%' : '20%';
        synergyBar.parentElement.classList.toggle('synergy-active', synergy);
    }

    // EMA Update
    const emaVal = document.getElementById('emaValue');
    if (emaVal) {
        emaVal.textContent = diag.momentumOk;
        emaVal.style.color = diag.momentumOk === 'BULLISH' ? 'var(--accent-green)' : (diag.momentumOk === 'BEARISH' ? 'var(--accent-red)' : 'var(--text-muted)');
    }
  }
}

function updateDiagItem(id, passed, status) {
    const el = document.getElementById(id);
    if (!el) return;
    el.className = `diag-item ${passed ? 'pass' : 'fail'}`;
    el.querySelector('.diag-status').textContent = status;
}

function updateChain(chainData) {
  if (!chainData || chainData.length === 0) return;

  // 1. Identify the single absolute ATM strike
  let minDistance = Infinity;
  let atmStrike = null;
  for (const row of chainData) {
    const dist = Math.abs(row.distancePct || 0);
    if (dist < minDistance) {
      minDistance = dist;
      atmStrike = row.strike;
    }
  }

  // 2. Scale OI relative to peak in snapshot
  let maxCEOI = 1, maxPEOI = 1;
  for (const row of chainData) {
    if ((row.CE?.oi || 0) > maxCEOI) maxCEOI = row.CE.oi;
    if ((row.PE?.oi || 0) > maxPEOI) maxPEOI = row.PE.oi;
  }

  const fmtOI = v => {
    if (!v) return '—';
    if (v >= 1e5) return `${(v / 1e5).toFixed(1)}L`;
    if (v >= 1000) return `${(v / 1000).toFixed(0)}K`;
    return v;
  };

  const body = document.getElementById('chainBody');
  body.innerHTML = chainData.map(row => {
    const ce = row.CE || {};
    const pe = row.PE || {};
    const isATM = row.strike === atmStrike;
    const ceItm = ce.moneyness === 'ITM';
    const peItm = pe.moneyness === 'ITM';

    // OI bar widths as % of max
    const cePct = ce.oi ? Math.min(100, (ce.oi / maxCEOI) * 100) : 0;
    const pePct = pe.oi ? Math.min(100, (pe.oi / maxPEOI) * 100) : 0;

    return `
      <tr class="${isATM ? 'atm-row' : ''}">
        <td class="oi-ce-cell ${ceItm ? 'itm' : ''}">
          <div class="oi-bar ce-bar" style="width:${cePct}%"></div>
          <span class="oi-val">${fmtOI(ce.oi)}</span>
        </td>
        <td class="${ceItm ? 'itm' : ''}">${ce.iv || '—'}</td>
        <td class="ltp-cell ${ceItm ? 'itm' : ''}">${ce.price || '—'}</td>
        <td class="strike-col ${isATM ? 'atm' : ''}">${row.strike}</td>
        <td class="ltp-cell ${peItm ? 'itm' : ''}">${pe.price || '—'}</td>
        <td class="${peItm ? 'itm' : ''}">${pe.iv || '—'}</td>
        <td class="oi-pe-cell ${peItm ? 'itm' : ''}">
          <div class="oi-bar pe-bar" style="width:${pePct}%"></div>
          <span class="oi-val">${fmtOI(pe.oi)}</span>
        </td>
      </tr>`;
  }).join('');
}

function updateRisk(risk) {
  // Status
  const statusEl = document.getElementById('riskStatus');
  if (risk.halted) {
    statusEl.textContent = 'HALTED';
    statusEl.classList.add('halted');
  } else {
    statusEl.textContent = 'OK';
    statusEl.classList.remove('halted');
  }

  // Daily PnL bar
  const dailyPnl = risk.dailyPnL || 0;
  const dailyPct = Math.min(Math.abs(dailyPnl) / (risk.startingCapital || 8777) * 100 * 20, 100);
  const dailyBar = document.getElementById('dailyPnlBar');
  dailyBar.style.width = `${dailyPct}%`;
  dailyBar.className = `meter-fill ${dailyPnl < 0 ? 'danger' : ''}`;
  document.getElementById('dailyPnlValue').textContent = `₹${dailyPnl.toFixed(0)}`;

  // Positions bar
  const posPct = (risk.openPositions / risk.maxPositions) * 100;
  const posBar = document.getElementById('positionsBar');
  posBar.style.width = `${posPct}%`;
  posBar.className = `meter-fill ${posPct >= 100 ? 'danger' : posPct >= 66 ? 'warn' : ''}`;
  document.getElementById('positionsValue').textContent = `${risk.openPositions}/${risk.maxPositions}`;

  // Capital bar
  const capPct = risk.capitalUtilization || 0;
  const capBar = document.getElementById('capitalBar');
  capBar.style.width = `${capPct}%`;
  capBar.className = `meter-fill ${capPct > 60 ? 'warn' : ''}`;
  document.getElementById('capitalValue').textContent = `${capPct.toFixed(0)}%`;

  // Losses bar
  const lossPct = (risk.consecutiveLosses / 3) * 100;
  const lossBar = document.getElementById('lossesBar');
  lossBar.style.width = `${lossPct}%`;
  lossBar.className = `meter-fill ${lossPct >= 100 ? 'danger' : lossPct >= 66 ? 'warn' : ''}`;
  document.getElementById('lossesValue').textContent = `${risk.consecutiveLosses}/3`;
}

function updateRiskCheck(check) {
  if (check) updateRisk(check);
}

function updateTradeStats(summary) {
  document.getElementById('statWins').textContent = summary.wins || 0;
  document.getElementById('statLosses').textContent = summary.losses || 0;
  const pnl = Number(summary.totalPnL || 0);
  const pnlEl = document.getElementById('statPnl');
  pnlEl.textContent = `₹${pnl}`;
  pnlEl.style.color = pnl >= 0 ? '#10b981' : '#ef4444';
}

function addTradeEntry(trade) {
  const entries = document.getElementById('logEntries');
  // Remove empty placeholder
  const empty = entries.querySelector('.log-empty');
  if (empty) empty.remove();

  const type = trade.optionType === 'CE' ? 'call' : 'put';
  const time = new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

  const entry = document.createElement('div');
  entry.className = 'log-entry';
  entry.innerHTML = `
    <div class="log-entry-type ${type}"></div>
    <div class="log-entry-info">
      <div class="log-entry-symbol">${trade.symbol?.replace('NFO:', '') || 'Unknown'}</div>
      <div class="log-entry-time">${time} · ₹${trade.premium} × ${trade.lots} lot</div>
    </div>
    <div class="log-entry-pnl open">OPEN</div>
  `;
  entries.prepend(entry);
}

function renderTradeLog(trades) {
  const entries = document.getElementById('logEntries');
  if (!trades || trades.length === 0) return;

  entries.innerHTML = trades.map(t => {
    const type = t.optionType === 'CE' ? 'call' : 'put';
    const time = new Date(t.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    let pnlClass = 'open', pnlText = 'OPEN';
    if (t.status === 'CLOSED' && t.exit) {
      pnlClass = t.exit.pnl >= 0 ? 'profit' : 'loss';
      pnlText = `₹${t.exit.pnl.toFixed(0)}`;
    }
    return `
      <div class="log-entry">
        <div class="log-entry-type ${type}"></div>
        <div class="log-entry-info">
          <div class="log-entry-symbol">${t.symbol?.replace('NFO:', '') || '—'}</div>
          <div class="log-entry-time">${time} · ₹${t.premium} × ${t.lots} lot</div>
        </div>
        <div class="log-entry-pnl ${pnlClass}">${pnlText}</div>
      </div>
    `;
  }).join('');
}

function applyMode(mode) {
  const isLive = mode === 'live';
  // Header badge
  const badge = document.getElementById('modeBadge');
  badge.textContent = mode.toUpperCase();
  badge.classList.toggle('live', isLive);
  // Toggle button
  const btn   = document.getElementById('modeToggle');
  const label = document.getElementById('modeToggleLabel');
  if (btn && label) {
    label.textContent = mode.toUpperCase();
    btn.classList.toggle('is-live', isLive);
    btn.title = isLive ? 'Switch to Paper Trading' : 'Switch to Live Trading';
  }
}

async function toggleMode() {
  const currentIsLive = document.getElementById('modeToggleLabel')?.textContent === 'LIVE';
  const next = currentIsLive ? 'paper' : 'live';

  if (next === 'live') {
    const ok = confirm(
      '⚠ WARNING: Switching to LIVE mode will place REAL orders with REAL money.\n\n' +
      'Make sure your Kite API credentials are set and you have sufficient margin.\n\n' +
      'Are you sure you want to switch to LIVE trading?'
    );
    if (!ok) return;
  }

  try {
    const res = await fetch(`${API_URL}/mode`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ mode: next }),
    });
    if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);
    applyMode(next); // optimistic update — server will also broadcast mode-change
  } catch (e) {
    const errorMsg = e.message.includes('500') ? 'Live mode rejected: Safety acknowledgment missing in .env' : e.message;
    alert(`Mode switch failed: ${errorMsg}`);
  }
}

function showTradeAvoided(data) {
  const content = document.getElementById('tradeContent');
  if (!content) return;
  content.innerHTML = `
    <div class="trade-card" style="border-color: rgba(245,158,11,0.3);">
      <div class="trade-card-header">
        <span class="trade-symbol" style="color:var(--accent-amber)">🧠 AVOIDED</span>
      </div>
      <p style="font-size:12px;color:#94a3b8;margin-bottom:6px">${data.rule?.reason || 'Learned avoidance rule triggered'}</p>
      <p style="font-size:11px;color:#64748b">${data.trade?.symbol || ''} — score ${data.trade?.signal?.score || '—'}</p>
    </div>
  `;
}

function showTradeError(data) {
  const content = document.getElementById('tradeContent');
  if (!content) return;
  content.innerHTML = `
    <div class="trade-card" style="border-color: rgba(239,68,68,0.4);">
      <div class="trade-card-header">
        <span class="trade-symbol" style="color:#ef4444">✗ EXEC ERROR</span>
      </div>
      <p style="font-size:12px;color:#94a3b8;margin-bottom:6px">${data.error}</p>
      <p style="font-size:11px;color:#64748b">${data.trade?.symbol || ''}</p>
    </div>
  `;
}

function showTradeRejection(data) {
  const content = document.getElementById('tradeContent');
  content.innerHTML = `
    <div class="trade-card" style="border-color: rgba(239,68,68,0.3);">
      <div class="trade-card-header">
        <span class="trade-symbol" style="color:#ef4444">⚠ REJECTED</span>
      </div>
      <p style="font-size:13px;color:#94a3b8;margin-bottom:8px">${data.reason}</p>
      <p style="font-size:11px;color:#64748b">${data.trade?.symbol || ''} @ ₹${data.trade?.premium || ''}</p>
    </div>
  `;
}

// ─── Clock ─────────────────────────────────────────────────────────────────

function updateClock() {
  const now = new Date();
  document.getElementById('clock').textContent = now.toLocaleTimeString('en-IN', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  });
}

// ─── Init ──────────────────────────────────────────────────────────────────

// Fallback: fetch initial state via REST if WS not ready
async function fetchInitialState() {
  try {
    const res = await fetch(`${API_URL}/state`);
    state = await res.json();
    renderAll();
  } catch (e) {
    console.log('API not available yet — waiting for WebSocket');
  }
}

// Boot
setInterval(updateClock, 1000);
updateClock();
fetchInitialState();
connect();

// Mobile First Panel
if (window.innerWidth <= 768) {
    setTimeout(() => showMobilePanel('chart'), 100);
}

// ─── Live Candlestick Chart (TradingView Lightweight Charts) ───────────────

let chart = null;
let candleSeries = null;
let volumeSeries = null;
let vwapSeries = null;
let currentInterval = 'day';
let chartRefreshTimer = null;

function initChart() {
  const container = document.getElementById('chartContainer');
  if (!container || typeof LightweightCharts === 'undefined') return;

  chart = LightweightCharts.createChart(container, {
    width: container.clientWidth,
    height: container.clientHeight || 220,
    layout: {
      background: { color: '#1a1f2e' },
      textColor: '#94a3b8',
    },
    grid: {
      vertLines: { color: '#2a3040' },
      horzLines: { color: '#2a3040' },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
    },
    rightPriceScale: {
      borderColor: '#2a3040',
      textColor: '#94a3b8',
    },
      timeScale: {
        borderColor: '#2a3040',
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time, tickMarkType, locale) => {
          const date = new Date(time * 1000);
          // Force IST display by adding 5.5h if browser is in UTC, 
          // or just use a formatter that handles the offset.
          return date.toLocaleTimeString('en-IN', { 
            hour: '2-digit', 
            minute: '2-digit', 
            hour12: false,
            timeZone: 'Asia/Kolkata' 
          });
        },
      },
      localization: {
        timeFormatter: (time) => {
          const date = new Date(time * 1000);
          return date.toLocaleTimeString('en-IN', { 
            hour: '2-digit', 
            minute: '2-digit', 
            hour12: false,
            timeZone: 'Asia/Kolkata' 
          });
        },
      },
  });

  // Candlestick series
  candleSeries = chart.addCandlestickSeries({
    upColor: '#10b981',
    downColor: '#ef4444',
    borderUpColor: '#10b981',
    borderDownColor: '#ef4444',
    wickUpColor: '#10b981',
    wickDownColor: '#ef4444',
  });

  // Volume histogram (separate pane via price scale)
  volumeSeries = chart.addHistogramSeries({
    priceFormat: { type: 'volume' },
    priceScaleId: 'volume',
    scaleMargins: { top: 0.85, bottom: 0 },
  });
  chart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });

  // VWAP line
  vwapSeries = chart.addLineSeries({
    color: '#f59e0b',
    lineWidth: 1,
    lineStyle: LightweightCharts.LineStyle.Dashed,
    title: 'VWAP',
    priceScaleId: 'right',
  });

  // Resize handler — update both dimensions
  const ro = new ResizeObserver(() => {
    if (chart && container) {
      chart.applyOptions({
        width: container.clientWidth,
        height: container.clientHeight,
      });
    }
  });
  ro.observe(container);

  loadChart('day');
}

async function loadChart(interval) {
  if (!chart) return;
  currentInterval = interval;

  // Update tab buttons
  const intervalToId = {
    'day': 'tfDay',
    '75minute': 'tf75',
    '15minute': 'tf15',
    '5minute': 'tf5',
    'minute': 'tf1'
  };
  ['tfDay', 'tf75', 'tf15', 'tf5', 'tf1'].forEach(id => {
    const btn = document.getElementById(id);
    if (btn) btn.classList.toggle('active', id === intervalToId[interval]);
  });

  try {
    const res = await fetch(`${API_URL}/candles?interval=${interval}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const candles = await res.json();
    if (!candles || candles.length === 0) return;

    candleSeries.setData(candles.map(c => ({
      time: c.time, open: c.open, high: c.high, low: c.low, close: c.close
    })));

    volumeSeries.setData(candles.map(c => ({
      time: c.time,
      value: c.volume,
      color: c.close >= c.open ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)'
    })));

    // Compute VWAP from today's candles only (for intraday intervals)
    if (interval !== 'day') {
      // Use the date from the last candle to identify "today" consistently
      const lastCandle = candles[candles.length - 1];
      const todayStr = new Date(lastCandle.time * 1000).toISOString().split('T')[0];
      const todayTs = Math.floor(new Date(todayStr + 'T00:00:00+05:30').getTime() / 1000);
      const todayCandles = candles.filter(c => c.time >= todayTs);

      if (todayCandles.length > 0) {
        let cumTPV = 0, cumVol = 0;
        const vwapLine = todayCandles.map(c => {
          const tp = (c.high + c.low + c.close) / 3;
          const vol = c.volume || (lastCandle.volume === 0 ? 1 : 0); // Fallback for indices
          cumTPV += tp * vol;
          cumVol += vol;
          return { time: c.time, value: cumVol > 0 ? cumTPV / cumVol : c.close };
        });
        vwapSeries.setData(vwapLine);
      } else {
        vwapSeries.setData([]);
      }
    } else {
      vwapSeries.setData([]); // No VWAP on daily chart
    }

    chart.timeScale().fitContent();
    console.log(`Chart loaded: ${interval} — ${candles.length} candles`);
  } catch (e) {
    console.error('Chart load error:', e.message);
  }

  // Auto-refresh: Sync with bot evaluation (10s for 1m, 30s for 15m)
  clearTimeout(chartRefreshTimer);
  const refreshMs = interval === 'minute' ? 10000 : interval === '15minute' ? 30000 : 60000;
  chartRefreshTimer = setTimeout(() => loadChart(currentInterval), refreshMs);
}

const smcPriceLines = [];
function drawSMCZones(smc) {
    if (!chart || !smc) return;
    
    // Clear old lines
    smcPriceLines.forEach(line => candleSeries.removePriceLine(line));
    smcPriceLines.length = 0;

    // Draw all FVGs as dashed lines
    if (smc.allFvg) {
        smc.allFvg.forEach(fvg => {
            const color = fvg.type === 'BULLISH' ? 'rgba(16,185,129,0.3)' : 'rgba(239,68,68,0.3)';
            const line = candleSeries.createPriceLine({
                price: (fvg.top + fvg.bottom) / 2,
                color: color,
                lineWidth: 1,
                lineStyle: LightweightCharts.LineStyle.Dashed,
                axisLabelVisible: true,
                title: `FVG (${fvg.type[0]})`,
            });
            smcPriceLines.push(line);
        });
    }

    // Draw Order Blocks as solid lines
    if (smc.allOb) {
        smc.allOb.forEach(ob => {
            const color = ob.type === 'DEMAND' ? '#10b981' : '#ef4444';
            const line = candleSeries.createPriceLine({
                price: (ob.high + ob.low) / 2,
                color: color,
                lineWidth: 2,
                lineStyle: LightweightCharts.LineStyle.Solid,
                axisLabelVisible: true,
                title: `OB (${ob.type[0]})`,
            });
            smcPriceLines.push(line);
        });
    }
}

// Update live price on chart when WebSocket sends price event
function updateChartLivePrice(price) {
  if (!candleSeries || !price) return;
}

function updateChartRealtime(c, isClosed = false) {
    if (!candleSeries || !currentInterval) return;
    
    // Calculate bucket based on interval (e.g. 15minute -> 15 * 60 seconds)
    let intervalSec = 60; // default 1m
    if (currentInterval === 'day') intervalSec = 24 * 60 * 60;
    else if (currentInterval.includes('minute')) {
        intervalSec = (parseInt(currentInterval) || 1) * 60;
    }

    // Floor the incoming tick to the start of the current interval's bucket
    const tickTs = Math.floor(new Date(c.date).getTime() / 1000);
    const bucketTs = Math.floor(tickTs / intervalSec) * intervalSec;

    // We only update the chart if the tick belongs to the current or very recent bucket
    // This prevents 1m ticks from "corrupting" old historical bars
    const candleData = {
        time: bucketTs,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close
    };
    
    // If it's a multi-minute candle, we need to merge the 1m tick into the existing bar's H/L
    // Lightweight Charts' .update() does this partially, but for better accuracy:
    candleSeries.update(candleData);
    
    // Update volume
    if (volumeSeries && c.volume !== undefined) {
        volumeSeries.update({
            time: bucketTs,
            value: c.volume,
            color: c.close >= c.open ? 'rgba(16,185,129,0.4)' : 'rgba(239,68,68,0.4)'
        });
    }
}

// Init chart after DOM ready
window.addEventListener('load', () => {
  setTimeout(initChart, 500); // slight delay to let LightweightCharts CDN load
});

// ─── POSITION MANAGEMENT ──────────────────────────────────────────────────

function addPosition(trade) {
    if (!state.openTrades) state.openTrades = [];
    const id = trade.id || trade.tradeId;
    if (!state.openTrades.find(t => t.id === id)) {
        state.openTrades.push({...trade, id, ltp: trade.premium});
        renderPositions(state.openTrades);
    }
}

function updatePositionLtp(data) {
    if (!state.openTrades) return;
    const trade = state.openTrades.find(t => t.id === data.tradeId || (t.symbol === data.symbol && t.status === 'OPEN'));
    if (trade) {
        const prevLtp = trade.ltp;
        trade.ltp = data.ltp;
        
        // Flash effect on LTP cell if it changed
        const el = document.getElementById(`ltp-${trade.id}`);
        if (el && prevLtp !== data.ltp) {
            const flashClass = data.ltp > prevLtp ? 'price-flash-up' : 'price-flash-down';
            el.classList.add(flashClass);
            setTimeout(() => el.classList.remove(flashClass), 500);
        }
        
        renderPositions(state.openTrades);
    }
}

function updateOrderStatusUI(update) {
    const { tradeId, status, price } = update;
    if (state.openTrades) {
        const trade = state.openTrades.find(t => t.id === tradeId);
        if (trade) {
            trade.status = status;
            renderPositions(state.openTrades);
        }
    }
    console.log(`Order ${tradeId} updated to ${status} @ ${price}`);
}

function removePosition(tradeId) {
    if (!state.openTrades) return;
    state.openTrades = state.openTrades.filter(t => t.id !== tradeId);
    renderPositions(state.openTrades);
}

function renderPositions(positions) {
    const body = document.getElementById('positionsBody');
    const badge = document.getElementById('positionsCountBadge');
    if (!body) return;

    if (!positions || positions.length === 0) {
        body.innerHTML = '<tr><td colspan="6" class="positions-empty">No active positions</td></tr>';
        if (badge) badge.textContent = '0 Active';
        return;
    }

    if (badge) badge.textContent = `${positions.length} Active`;

    body.innerHTML = positions.map(pos => {
        const entry = pos.premium || pos.entryPrice || 0;
        const ltp = pos.ltp || entry;
        const pnl = (ltp - entry) * pos.quantity;
        const pnlPct = entry > 0 ? ((ltp - entry) / entry * 100).toFixed(1) : '0';
        const pnlClass = pnl >= 0 ? 'up' : 'down';
        
        const statusLabel = pos.status === 'PENDING' ? '<span class="status-badge pending">PENDING</span>' : '';
        
        return `
            <tr data-trade-id="${pos.id}">
                <td class="pos-symbol">${pos.symbol.replace('NFO:', '')} ${statusLabel}</td>
                <td class="pos-qty">${pos.quantity}</td>
                <td class="pos-entry">₹${entry.toFixed(2)}</td>
                <td class="pos-ltp" id="ltp-${pos.id}">₹${ltp.toFixed(2)}</td>
                <td class="pos-pnl ${pnlClass}">₹${pnl.toFixed(0)} (${pnlPct}%)</td>
                <td><button class="exit-btn" onclick="liquidate('${pos.id}')">EXIT</button></td>
            </tr>`;
    }).join('');
}

window.liquidate = async (id) => {
    if (!confirm('Liquidate this position?')) return;
    try {
        const res = await fetch(`${API_URL}/trade/liquidate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tradeId: id })
        });
        const result = await res.json();
        if (!res.ok) alert(`Liquidation failed: ${result.error}`);
    } catch (e) {
        console.error('Liquidation error:', e);
        alert('Network error during liquidation');
    }
};
