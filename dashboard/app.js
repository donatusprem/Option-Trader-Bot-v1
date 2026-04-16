/**
 * Dashboard App — WebSocket client, state management, UI rendering.
 */

const WS_URL = `ws://${location.hostname}:3001`;
const API_URL = `http://${location.hostname}:3000/api`;

let ws = null;
let state = {};
let reconnectTimer = null;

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
    case 'chain':
      updateChain(msg.data);
      break;
    case 'risk-check':
      updateRiskCheck(msg.data);
      break;
    case 'paper-trade':
    case 'trade-executed':
      addTradeEntry(msg.data);
      break;
    case 'trade-rejected':
      showTradeRejection(msg.data);
      break;
  }
}

// ─── Renderers ─────────────────────────────────────────────────────────────

function renderAll() {
  if (state.mode) {
    const badge = document.getElementById('modeBadge');
    badge.textContent = state.mode.toUpperCase();
    if (state.mode === 'live') badge.classList.add('live');
  }

  if (state.market) {
    updatePrice({
      spot: state.market.niftySpot,
      change: state.market.niftyChange,
      changePct: state.market.niftyChangePct
    });
    updateVIX({ vix: state.market.indiaVIX });
  }

  if (state.signal) updateSignal(state.signal);
  if (state.risk) updateRisk(state.risk);
  if (state.trades) updateTradeStats(state.trades);
  if (state.todayTrades) renderTradeLog(state.todayTrades);
  if (state.chain) updateChain(state.chain);
}

function updatePrice(data) {
  if (data.spot) {
    document.getElementById('spotPrice').textContent = Number(data.spot).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  const changeEl = document.getElementById('spotChange');
  if (data.changePct !== undefined && data.changePct !== null) {
    const pct = Number(data.changePct);
    const sign = pct >= 0 ? '+' : '';
    changeEl.textContent = `${sign}${pct.toFixed(2)}%`;
    changeEl.className = `spot-change ${pct >= 0 ? 'up' : 'down'}`;
  }
}

function updateVIX(data) {
  if (data.vix) {
    document.getElementById('vixValue').textContent = Number(data.vix).toFixed(2);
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

  // Trade panel update
  if (signal.direction !== 'NEUTRAL') {
    document.getElementById('tradeStatus').textContent = 'Signal Active';
    document.getElementById('tradeStatus').style.color = signal.direction === 'BUY_CALL' ? '#10b981' : '#ef4444';
  } else {
    document.getElementById('tradeStatus').textContent = 'No Signal';
    document.getElementById('tradeStatus').style.color = '#64748b';
  }
}

function updateChain(chainData) {
  if (!chainData || chainData.length === 0) return;

  const body = document.getElementById('chainBody');
  body.innerHTML = chainData.map(row => {
    const ce = row.CE || {};
    const pe = row.PE || {};
    const isATM = Math.abs(row.distancePct || 0) < 0.2;

    return `
      <tr class="${isATM ? 'atm-row' : ''}">
        <td class="${ce.moneyness === 'ITM' ? 'itm' : ''}">${ce.iv || '—'}</td>
        <td class="${ce.moneyness === 'ITM' ? 'itm' : ''}">${ce.delta || '—'}</td>
        <td class="${ce.moneyness === 'ITM' ? 'itm' : ''}" style="color:${ce.price > 0 ? '#e2e8f0' : '#64748b'}">${ce.price || '—'}</td>
        <td class="strike-col">${row.strike}</td>
        <td class="${pe.moneyness === 'ITM' ? 'itm' : ''}" style="color:${pe.price > 0 ? '#e2e8f0' : '#64748b'}">${pe.price || '—'}</td>
        <td class="${pe.moneyness === 'ITM' ? 'itm' : ''}">${pe.delta || '—'}</td>
        <td class="${pe.moneyness === 'ITM' ? 'itm' : ''}">${pe.iv || '—'}</td>
      </tr>
    `;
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
