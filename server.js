const http = require('http');

// ==========================================
// CONFIGURACIÓN
// ==========================================
const DERIV_APP_ID = "34C58J9BbmnzcajnMQPOJ";
const DERIV_PAT = "pat_ee4bd5538ed43f4feda48fc72bd8d55bbcf84791b47168cb080696de63336fa4";

// ⚠️ CAMBIA ESTA URL POR LA DE TU WORKER
const WORKER_URL = "https://deriv-proxy.TU-USUARIO.workers.dev";

const PORT = process.env.PORT || 8080;

// ==========================================
// ESTADO GLOBAL
// ==========================================
const state = {
  authorized: false,
  accountId: null,
  accountType: null,
  accounts: [],
  balance: 0,
  currency: 'USD',
  candles: [],
  chartData: { labels: [], prices: [], ema20: [], ema50: [], bbUpper: [], bbLower: [] },
  config: {
    symbol: 'R_75',
    granularity: 60,
    duration: 5,
    durationUnit: 't',
    stake: 0.35,
    threshold: 60,
    strategy: 'ensemble'
  },
  lastAnalysis: null,
  analysisCount: 0,
  marketTemperature: 50,
  activeTrades: [],
  tradeHistory: [],
  tradeCounter: 0,
  alerts: [],
  logs: [],
  errors: 0,
  lastUpdate: null
};

// ==========================================
// UTILIDADES
// ==========================================
function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  state.logs.unshift({ time, msg, type });
  if (state.logs.length > 100) state.logs.pop();
  console.log(`[${time}] ${msg}`);
}

function addAlert(msg, type = 'warning') {
  state.alerts.unshift({ time: new Date().toLocaleTimeString('es-ES'), msg, type });
  if (state.alerts.length > 30) state.alerts.pop();
  log(`🚨 ${msg}`, 'alert');
}

function round2(n) { return Math.round(n * 100) / 100; }

// ==========================================
// CLIENTE API (vía Worker)
// ==========================================
async function derivCall(action, params = {}) {
  const url = new URL(WORKER_URL);
  url.searchParams.set('action', action);
  url.searchParams.set('token', DERIV_PAT);
  url.searchParams.set('app_id', DERIV_APP_ID);
  
  Object.keys(params).forEach(k => url.searchParams.set(k, params[k]));

  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: { 'User-Agent': 'DerivProTrader/3.0' }
    });
    
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    
    if (data.error) throw new Error(data.error.message || 'Error desconocido');
    
    state.errors = 0;
    state.lastUpdate = Date.now();
    return data;
  } catch (error) {
    state.errors++;
    if (state.errors % 3 === 1) {
      log(`❌ ${action}: ${error.message}`, 'error');
    }
    throw error;
  }
}

// ==========================================
// OPERACIONES DERIV
// ==========================================
async function authorize() {
  const data = await derivCall('authorize');
  state.authorized = true;
  state.accountId = data.authorize.loginid;
  state.accountType = data.authorize.account_type;
  state.balance = parseFloat(data.authorize.balance);
  state.currency = data.authorize.currency;
  
  // Cargar lista de cuentas
  if (data.authorize.account_list) {
    state.accounts = data.authorize.account_list.map(acc => ({
      id: acc.loginid,
      type: acc.account_type,
      currency: acc.currency,
      balance: parseFloat(acc.balance || 0),
      isCurrent: acc.loginid === state.accountId
    }));
  }
  
  log(`✅ Conectado: ${state.accountId} | $${state.balance} ${state.currency}`, 'success');
  return true;
}

async function fetchCandles() {
  const data = await derivCall('ticks_history', {
    symbol: state.config.symbol,
    count: 100,
    end: 'latest',
    style: 'candles',
    granularity: state.config.granularity
  });
  
  if (data.candles && Array.isArray(data.candles) && data.candles.length > 0) {
    state.candles = data.candles.map(c => ({
      time: c.epoch,
      open: parseFloat(c.open),
      high: parseFloat(c.high),
      low: parseFloat(c.low),
      close: parseFloat(c.close)
    }));
    updateChartData();
    return true;
  }
  return false;
}

async function fetchBalance() {
  const data = await derivCall('balance');
  if (data.balance) {
    state.balance = parseFloat(data.balance.balance);
    state.currency = data.balance.currency;
  }
}

async function createTrade(direction) {
  if (!state.authorized) { addAlert('No autorizado', 'error'); return null; }
  
  const stake = round2(state.config.stake);
  if (stake > state.balance) { addAlert('Saldo insuficiente', 'error'); return null; }

  // 1. Obtener propuesta
  const propData = await derivCall('proposal', {
    amount: stake,
    basis: 'stake',
    contract_type: direction,
    currency: state.currency,
    duration: state.config.duration,
    duration_unit: state.config.durationUnit,
    underlying_symbol: state.config.symbol
  });

  if (!propData.proposal) throw new Error('Sin propuesta');

  // 2. Comprar
  const buyData = await derivCall('buy', {
    price: propData.proposal.ask_price,
    proposal_id: propData.proposal.id
  });

  if (!buyData.buy) throw new Error('Compra fallida');

  const trade = {
    id: ++state.tradeCounter,
    contractId: buyData.buy.contract_id,
    direction,
    stake,
    buyPrice: parseFloat(buyData.buy.buy_price),
    symbol: state.config.symbol,
    duration: state.config.duration,
    durationUnit: state.config.durationUnit,
    status: 'active',
    startTime: Date.now(),
    currentProfit: 0,
    profit: 0,
    isWin: null
  };

  state.activeTrades.unshift(trade);
  log(`💼 Trade abierto: ${direction} $${stake} | ID: ${trade.contractId}`, 'success');
  return trade;
}

async function pollContract(contractId) {
  try {
    const data = await derivCall('proposal_open_contract', { contract_id: contractId });
    const c = data.proposal_open_contract;
    if (!c) return;

    const trade = state.activeTrades.find(t => t.contractId === contractId);
    if (!trade) return;

    if (c.is_sold) {
      trade.profit = parseFloat(c.profit);
      trade.isWin = trade.profit > 0;
      trade.status = 'closed';
      trade.endTime = Date.now();
      state.tradeHistory.push(trade);
      state.activeTrades = state.activeTrades.filter(t => t.contractId !== contractId);
      addAlert(
        `Trade ${trade.isWin ? 'GANADO' : 'PERDIDO'}: $${trade.profit.toFixed(2)}`,
        trade.isWin ? 'success' : 'error'
      );
      await fetchBalance().catch(() => {});
    } else {
      trade.currentProfit = parseFloat(c.profit || 0);
    }
  } catch (e) {}
}

async function closeTrade(contractId) {
  await derivCall('sell', { contract_id: contractId, price: 0 });
  log(`🔒 Cerrando trade: ${contractId}`, 'info');
}

// ==========================================
// ANÁLISIS TÉCNICO
// ==========================================
const TA = {
  ema: (d, p) => {
    if (d.length < p) return [];
    const k = 2 / (p + 1);
    const e = [d[0]];
    for (let i = 1; i < d.length; i++) e.push(d[i] * k + e[i - 1] * (1 - k));
    return e;
  },
  rsi: (d, p = 14) => {
    if (d.length < p + 1) return [];
    let g = 0, l = 0;
    for (let i = 1; i <= p; i++) {
      const diff = d[i] - d[i - 1];
      if (diff > 0) g += diff; else l -= diff;
    }
    let ag = g / p, al = l / p;
    const r = [];
    for (let i = p + 1; i < d.length; i++) {
      const diff = d[i] - d[i - 1];
      ag = (ag * (p - 1) + (diff > 0 ? diff : 0)) / p;
      al = (al * (p - 1) + (diff < 0 ? -diff : 0)) / p;
      r.push(100 - (100 / (1 + ag / (al || 1))));
    }
    return r;
  },
  bollinger: (d, p = 20, m = 2) => {
    if (d.length < p) return { upper: [], lower: [], mid: [] };
    const u = [], lo = [], mi = [];
    for (let i = p - 1; i < d.length; i++) {
      const s = d.slice(i - p + 1, i + 1);
      const mean = s.reduce((a, b) => a + b, 0) / p;
      const v = s.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / p;
      const st = Math.sqrt(v);
      mi.push(mean); u.push(mean + m * st); lo.push(mean - m * st);
    }
    return { upper: u, lower: lo, mid: mi };
  }
};

const Analysis = {
  run: (candles) => {
    if (candles.length < 50) return { score: 0, direction: null, reason: 'Esperando datos' };
    const closes = candles.map(c => c.close);
    const ema20 = TA.ema(closes, 20);
    const ema50 = TA.ema(closes, 50);
    const rsi = TA.rsi(closes, 14);
    const bb = TA.bollinger(closes, 20, 2);
    const last = closes[closes.length - 1];
    const e20 = ema20[ema20.length - 1];
    const e50 = ema50[ema50.length - 1];
    const r = rsi[rsi.length - 1];
    const bu = bb.upper[bb.upper.length - 1];
    const bl = bb.lower[bb.lower.length - 1];

    let callScore = 0, putScore = 0, reasons = [];

    if (e20 > e50) { callScore += 25; reasons.push('EMA↑'); }
    else if (e20 < e50) { putScore += 25; reasons.push('EMA↓'); }

    if (r < 30) { callScore += 35; reasons.push(`RSI ${r.toFixed(0)}`); }
    else if (r > 70) { putScore += 35; reasons.push(`RSI ${r.toFixed(0)}`); }
    else if (r > 50) { callScore += 10; }
    else { putScore += 10; }

    if (last <= bl) { callScore += 30; reasons.push('BB↓'); }
    else if (last >= bu) { putScore += 30; reasons.push('BB↑'); }

    let score, direction;
    if (callScore > putScore) { score = callScore; direction = 'CALL'; }
    else if (putScore > callScore) { score = putScore; direction = 'PUT'; }
    else { score = Math.max(callScore, putScore); direction = null; }

    return {
      score: Math.min(100, score),
      direction,
      reason: reasons.join(', ') || 'Sin confluencia',
      indicators: { ema20: e20, ema50: e50, rsi: r, bbUpper: bu, bbLower: bl, price: last }
    };
  },
  temperature: (a) => {
    if (!a || a.score === 0) return 50;
    let t = a.score;
    if (a.direction === 'CALL') t = Math.min(100, t + 5);
    else if (a.direction === 'PUT') t = Math.max(0, t - 5);
    return t;
  }
};

function updateChartData() {
  if (state.candles.length === 0) return;
  const closes = state.candles.map(c => c.close);
  const ema20 = TA.ema(closes, 20);
  const ema50 = TA.ema(closes, 50);
  const bb = TA.bollinger(closes, 20, 2);
  const fmt = state.config.granularity < 60
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' };
  state.chartData = {
    labels: state.candles.map(c => new Date(c.time * 1000).toLocaleTimeString('es-ES', fmt)),
    prices: closes, ema20, ema50,
    bbUpper: bb.upper, bbLower: bb.lower
  };
}

// ==========================================
// POLLING
// ==========================================
let candleTimer, analysisTimer, contractTimer;

function startPolling() {
  if (candleTimer) clearInterval(candleTimer);
  if (analysisTimer) clearInterval(analysisTimer);
  if (contractTimer) clearInterval(contractTimer);

  // Velas cada 3s
  candleTimer = setInterval(async () => {
    if (!state.authorized) return;
    try { await fetchCandles(); } catch (e) {}
  }, 3000);

  // Análisis cada 5s
  analysisTimer = setInterval(() => {
    if (!state.authorized || state.candles.length < 50) return;
    const a = Analysis.run(state.candles);
    state.lastAnalysis = a;
    state.analysisCount++;
    state.marketTemperature = Analysis.temperature(a);
    if (a.score >= state.config.threshold && a.direction) {
      log(`🎯 ${a.direction} | Score: ${a.score.toFixed(0)}`, 'success');
    }
  }, 5000);

  // Contratos cada 2s
  contractTimer = setInterval(async () => {
    if (state.activeTrades.length === 0) return;
    for (const t of state.activeTrades) {
      await pollContract(t.contractId);
    }
  }, 2000);

  log('🔄 Polling activo', 'info');
}

// ==========================================
// SERVIDOR HTTP
// ==========================================
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(generateHTML());
    return;
  }

  res.setHeader('Content-Type', 'application/json');

  if (url.pathname === '/api/state') {
    res.end(JSON.stringify({
      authorized: state.authorized,
      accountId: state.accountId,
      accountType: state.accountType,
      accounts: state.accounts,
      balance: state.balance,
      currency: state.currency,
      config: state.config,
      chartData: state.chartData,
      candlesCount: state.candles.length,
      lastAnalysis: state.lastAnalysis,
      analysisCount: state.analysisCount,
      marketTemperature: state.marketTemperature,
      activeTrades: state.activeTrades,
      tradeHistory: state.tradeHistory.slice(-20),
      alerts: state.alerts.slice(0, 15),
      logs: state.logs.slice(0, 40),
      errors: state.errors,
      lastUpdate: state.lastUpdate
    }));
    return;
  }

  if (url.pathname === '/api/connect' && req.method === 'POST') {
    try {
      await authorize();
      await fetchCandles();
      startPolling();
      res.end(JSON.stringify({ success: true }));
    } catch (e) {
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/config' && req.method === 'POST') {
    const body = await readBody(req);
    const oldSym = state.config.symbol;
    const oldGran = state.config.granularity;
    state.config = { ...state.config, ...body };
    if (state.config.symbol !== oldSym || state.config.granularity !== oldGran) {
      state.candles = [];
      if (state.authorized) fetchCandles().catch(() => {});
    }
    res.end(JSON.stringify({ success: true }));
    return;
  }

  if (url.pathname === '/api/trade' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      const t = await createTrade(body.direction);
      res.end(JSON.stringify({ success: !!t, trade: t }));
    } catch (e) {
      addAlert(`Error trade: ${e.message}`, 'error');
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/close' && req.method === 'POST') {
    const body = await readBody(req);
    try {
      await closeTrade(body.contractId);
      res.end(JSON.stringify({ success: true }));
    } catch (e) {
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
    return;
  }

  if (url.pathname === '/api/test') {
    try {
      const data = await derivCall('ping');
      res.end(JSON.stringify({ success: true, data }));
    } catch (e) {
      res.end(JSON.stringify({ success: false, error: e.message }));
    }
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => b += c);
    req.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  });
}

server.listen(PORT, () => log(`🚀 Servidor en puerto ${PORT}`, 'success'));

// ==========================================
// PANEL HTML
// ==========================================
function generateHTML() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Deriv Pro Trader v3</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<style>
  :root{--bg:#0a0e1a;--card:#151b2d;--border:#2a3449;--text:#e4e7eb;--dim:#8b949e;--green:#00d084;--red:#ff4757;--blue:#3b82f6;--yellow:#fbbf24;--purple:#a855f7;--orange:#f97316}
  *{box-sizing:border-box;margin:0;padding:0;font-family:'Segoe UI',sans-serif}
  body{background:var(--bg);color:var(--text);padding:15px}
  .container{max-width:1700px;margin:0 auto}
  .header{display:flex;justify-content:space-between;align-items:center;margin-bottom:15px;padding:12px 20px;background:var(--card);border:1px solid var(--border);border-radius:8px}
  .header h1{font-size:18px;color:var(--blue)}
  .status{display:flex;align-items:center;gap:8px;font-size:13px}
  .dot{width:10px;height:10px;border-radius:50%;background:var(--red)}
  .dot.on{background:var(--green);animation:p 2s infinite}
  @keyframes p{50%{opacity:.4}}
  .grid{display:grid;grid-template-columns:300px 1fr 300px;gap:15px}
  .card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:15px;margin-bottom:15px}
  .card h3{color:var(--blue);font-size:13px;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid var(--border)}
  .fg{margin-bottom:10px}
  .fg label{display:block;color:var(--dim);font-size:10px;margin-bottom:4px;text-transform:uppercase}
  select,input{width:100%;background:var(--bg);color:var(--text);border:1px solid var(--border);padding:7px;border-radius:4px;font-size:13px}
  .btn{width:100%;padding:10px;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:13px;margin-top:6px}
  .btn:disabled{background:var(--border);color:var(--dim);cursor:not-allowed}
  .bp{background:var(--green);color:#fff}
  .bd{background:var(--red);color:#fff}
  .bb{background:var(--blue);color:#fff}
  .brow{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .acc{padding:8px;background:var(--bg);border:1px solid var(--border);border-radius:4px;margin-bottom:6px;font-size:12px}
  .acc.cur{border-color:var(--green)}
  .sym{padding:8px;background:var(--bg);border:1px solid var(--border);border-radius:4px;cursor:pointer;text-align:center;font-size:11px}
  .sym:hover{border-color:var(--blue)}
  .sym.cur{border-color:var(--green);background:rgba(0,208,132,.1)}
  .sgrid{display:grid;grid-template-columns:1fr 1fr;gap:6px;max-height:220px;overflow-y:auto}
  .chart{position:relative;height:380px}
  .temp{text-align:center;padding:15px;background:var(--bg);border-radius:6px}
  .tempv{font-size:42px;font-weight:bold;margin:5px 0}
  .bar{height:8px;background:var(--border);border-radius:4px;overflow:hidden;margin:10px 0}
  .fill{height:100%;transition:all .5s;border-radius:4px}
  .score{font-size:30px;font-weight:bold;text-align:center;margin:8px 0}
  .dir{text-align:center;font-size:16px;font-weight:bold}
  .st{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  .sti{background:var(--bg);padding:10px;border-radius:5px}
  .sl{font-size:9px;color:var(--dim);text-transform:uppercase}
  .sv{font-size:16px;font-weight:bold;margin-top:3px}
  .pos{color:var(--green)} .neg{color:var(--red)}
  .bal{font-size:22px;font-weight:bold;color:var(--green);text-align:center}
  .tr{padding:10px;background:var(--bg);border:1px solid var(--border);border-radius:5px;margin-bottom:6px;font-size:11px}
  .tr.a{border-left:3px solid var(--yellow)}
  .trh{display:flex;justify-content:space-between;margin-bottom:5px}
  .alerts{max-height:150px;overflow-y:auto}
  .al{padding:8px;background:var(--bg);border-left:3px solid var(--yellow);border-radius:4px;margin-bottom:5px;font-size:11px}
  .al.error{border-color:var(--red)} .al.success{border-color:var(--green)}
  .logs{max-height:180px;overflow-y:auto;font-family:monospace;font-size:10px;background:var(--bg);padding:8px;border-radius:4px}
  .le{padding:2px 0;border-bottom:1px solid var(--border)}
  .le.info{color:var(--blue)} .le.success{color:var(--green)} .le.error{color:var(--red)} .le.warning{color:var(--yellow)} .le.alert{color:var(--orange);font-weight:bold}
  .ind{display:grid;grid-template-columns:1fr 1fr;gap:6px;font-size:11px}
  .ind div{background:var(--bg);padding:6px;border-radius:4px}
  .ind b{display:block;margin-top:2px}
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>🚀 Deriv Pro Trader v3</h1>
    <div class="status"><div class="dot" id="dot"></div><span id="st">Desconectado</span></div>
  </div>
  <div class="grid">
    <div>
      <div class="card">
        <h3>💼 Conexión</h3>
        <div id="accList"><div style="color:var(--dim);text-align:center;padding:10px">Sin conectar</div></div>
        <button class="btn bp" id="btnC" onclick="connect()">🔌 Conectar a Deriv</button>
      </div>
      <div class="card">
        <h3>📊 Comercios</h3>
        <div class="sgrid" id="symGrid"></div>
      </div>
      <div class="card">
        <h3>⚙️ Configuración</h3>
        <div class="fg"><label>Granularidad</label><select id="granularity"><option value="30">30 seg</option><option value="60" selected>60 seg (1 min)</option><option value="120">2 min</option><option value="300">5 min</option><option value="900">15 min</option></select></div>
        <div class="fg"><label>Duración</label><div style="display:grid;grid-template-columns:2fr 1fr;gap:6px"><input type="number" id="duration" value="5" min="1"><select id="dunit"><option value="t">Ticks</option><option value="m">Min</option></select></div></div>
        <div class="fg"><label>Umbral</label><input type="number" id="threshold" value="60" min="30" max="90"></div>
        <div class="fg"><label>Stake ($)</label><input type="number" id="stake" value="0.35" min="0.35" step="0.01"></div>
        <button class="btn bb" onclick="saveConfig()">💾 Aplicar</button>
      </div>
    </div>
    <div>
      <div class="card">
        <h3>📈 <span id="cs">R_75</span> (<span id="cg">60s</span>)</h3>
        <div class="chart"><canvas id="chart"></canvas></div>
      </div>
      <div class="card">
        <h3>🌡️ Temperatura del Mercado</h3>
        <div class="temp"><div class="tempv" id="tv">--°</div><div class="bar"><div class="fill" id="tf" style="width:0%"></div></div><div id="tl" style="color:var(--dim);font-size:12px">Esperando datos...</div></div>
      </div>
      <div class="card">
        <h3>🎯 Señal</h3>
        <div class="score" id="sc">--</div>
        <div class="dir" id="dr">Esperando...</div>
        <div style="text-align:center;color:var(--dim);font-size:11px;margin:8px 0" id="rs">---</div>
        <div class="brow"><button class="btn bp" onclick="trade('CALL')">▲ CALL</button><button class="btn bd" onclick="trade('PUT')">▼ PUT</button></div>
      </div>
      <div class="card">
        <h3>💼 Activos (<span id="ac">0</span>)</h3>
        <div id="trList"><div style="color:var(--dim);text-align:center;padding:10px">Sin operaciones</div></div>
      </div>
    </div>
    <div>
      <div class="card"><h3>💰 Balance</h3><div class="bal" id="bal">$0.00</div><div style="text-align:center;color:var(--dim);font-size:11px" id="ainfo">---</div></div>
      <div class="card"><h3>📊 Estadísticas</h3><div class="st">
        <div class="sti"><div class="sl">Activos</div><div class="sv" id="sA">0</div></div>
        <div class="sti"><div class="sl">Totales</div><div class="sv" id="sT">0</div></div>
        <div class="sti"><div class="sl">Ganados</div><div class="sv pos" id="sW">0</div></div>
        <div class="sti"><div class="sl">Perdidos</div><div class="sv neg" id="sL">0</div></div>
        <div class="sti"><div class="sl">Win Rate</div><div class="sv" id="sR">0%</div></div>
        <div class="sti"><div class="sl">Análisis</div><div class="sv" id="sN">0</div></div>
      </div></div>
      <div class="card"><h3>📈 Indicadores</h3><div class="ind">
        <div>EMA 20<b id="i20">--</b></div><div>EMA 50<b id="i50">--</b></div>
        <div>RSI<b id="iR">--</b></div><div>BB Sup<b id="iU">--</b></div>
        <div>BB Inf<b id="iLo">--</b></div><div>Precio<b id="iP">--</b></div>
      </div></div>
      <div class="card"><h3>🚨 Alertas</h3><div class="alerts" id="alList"></div></div>
      <div class="card"><h3>📝 Logs</h3><div class="logs" id="logBox"></div></div>
    </div>
  </div>
</div>
<script>
const SYMBOLS=[['R_10','Vol 10'],['R_25','Vol 25'],['R_50','Vol 50'],['R_75','Vol 75'],['R_100','Vol 100'],['1HZ10V','Vol 10 (1s)'],['1HZ25V','Vol 25 (1s)'],['1HZ50V','Vol 50 (1s)'],['1HZ75V','Vol 75 (1s)'],['1HZ100V','Vol 100 (1s)']];
let chart=null,curSym='R_75';

function renderSyms(){document.getElementById('symGrid').innerHTML=SYMBOLS.map(s=>'<div class="sym '+(s[0]===curSym?'cur':'')+'" onclick="pickSym(\\''+s[0]+'\\')">'+s[1]+'<br><span style="color:var(--dim);font-size:9px">'+s[0]+'</span></div>').join('')}
function pickSym(s){curSym=s;renderSyms();saveConfig()}

async function connect(){
  const b=document.getElementById('btnC');
  b.disabled=true;b.textContent='⏳ Conectando...';
  try{
    const r=await fetch('/api/connect',{method:'POST'});
    const d=await r.json();
    if(!d.success){alert('Error: '+d.error);b.disabled=false;b.textContent='🔌 Conectar a Deriv'}
  }catch(e){alert('Error: '+e.message);b.disabled=false;b.textContent='🔌 Conectar a Deriv'}
}

async function saveConfig(){
  await fetch('/api/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    symbol:curSym,
    granularity:parseInt(document.getElementById('granularity').value),
    duration:parseInt(document.getElementById('duration').value),
    durationUnit:document.getElementById('dunit').value,
    threshold:parseInt(document.getElementById('threshold').value),
    stake:parseFloat(document.getElementById('stake').value)
  })});
}

async function trade(d){await fetch('/api/trade',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({direction:d})})}
async function close(id){if(!confirm('¿Cerrar operación?'))return;await fetch('/api/close',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({contractId:id})})}

async function poll(){
  try{
    const r=await fetch('/api/state');
    const s=await r.json();
    const dot=document.getElementById('dot'),st=document.getElementById('st');
    if(s.authorized){dot.className='dot on';st.textContent='Conectado: '+s.accountId;document.getElementById('btnC').textContent='✅ Conectado';document.getElementById('btnC').disabled=true}
    else{dot.className='dot';st.textContent='Desconectado'}
    document.getElementById('accList').innerHTML=s.accounts.length?s.accounts.map(a=>'<div class="acc '+(a.isCurrent?'cur':'')+'"><b>'+a.id+'</b><br><span style="color:var(--dim)">'+a.type.toUpperCase()+' | $'+a.balance.toFixed(2)+'</span></div>').join(''):'<div style="color:var(--dim);text-align:center;padding:10px">Sin conectar</div>';
    document.getElementById('bal').textContent='$'+s.balance.toFixed(2);
    document.getElementById('ainfo').textContent=s.accountId||'---';
    document.getElementById('cs').textContent=s.config.symbol;
    document.getElementById('cg').textContent=s.config.granularity+'s';
    curSym=s.config.symbol;renderSyms();
    if(s.candlesCount>=50){
      const t=s.marketTemperature;
      document.getElementById('tv').textContent=Math.round(t)+'°';
      document.getElementById('tf').style.width=t+'%';
      let c,l;
      if(t>=75){c='var(--green)';l='🔥 Muy Favorable'}
      else if(t>=60){c='var(--green)';l='✅ Favorable'}
      else if(t>=45){c='var(--yellow)';l='⚖️ Neutral'}
      else if(t>=30){c='var(--orange)';l='⚠️ Desfavorable'}
      else{c='var(--red)';l='❌ Muy Desfavorable'}
      document.getElementById('tf').style.background=c;
      document.getElementById('tl').textContent=l;
      document.getElementById('tv').style.color=c;
    }
    if(s.lastAnalysis){
      document.getElementById('sc').textContent=s.lastAnalysis.score.toFixed(0);
      document.getElementById('dr').textContent=s.lastAnalysis.direction||'Sin señal';
      document.getElementById('rs').textContent=s.lastAnalysis.reason;
      document.getElementById('dr').style.color=s.lastAnalysis.direction==='CALL'?'var(--green)':s.lastAnalysis.direction==='PUT'?'var(--red)':'var(--dim)';
      document.getElementById('sc').style.color=s.lastAnalysis.score>=60?'var(--green)':s.lastAnalysis.score>=40?'var(--yellow)':'var(--red)';
    }
    if(s.lastAnalysis&&s.lastAnalysis.indicators){
      const i=s.lastAnalysis.indicators;
      document.getElementById('i20').textContent=i.ema20.toFixed(2);
      document.getElementById('i50').textContent=i.ema50.toFixed(2);
      document.getElementById('iR').textContent=i.rsi.toFixed(1);
      document.getElementById('iU').textContent=i.bbUpper.toFixed(2);
      document.getElementById('iLo').textContent=i.bbLower.toFixed(2);
      document.getElementById('iP').textContent=i.price.toFixed(2);
    }
    document.getElementById('sA').textContent=s.activeTrades.length;
    document.getElementById('ac').textContent=s.activeTrades.length;
    document.getElementById('sT').textContent=s.tradeHistory.length;
    const w=s.tradeHistory.filter(t=>t.isWin).length,l=s.tradeHistory.filter(t=>t.isWin===false).length;
    document.getElementById('sW').textContent=w;
    document.getElementById('sL').textContent=l;
    document.getElementById('sR').textContent=(s.tradeHistory.length?((w/s.tradeHistory.length)*100).toFixed(0):0)+'%';
    document.getElementById('sN').textContent=s.analysisCount;
    document.getElementById('trList').innerHTML=s.activeTrades.length?s.activeTrades.map(t=>'<div class="tr a"><div class="trh"><b style="color:'+(t.direction==='CALL'?'var(--green)':'var(--red)')+'">'+t.direction+'</b><span style="color:var(--dim)">$'+t.stake.toFixed(2)+'</span></div><div style="color:var(--dim)">'+t.symbol+' | '+t.duration+t.durationUnit+'</div><div class="trh" style="margin-top:5px"><span class="'+(t.currentProfit>=0?'pos':'neg')+'">$'+t.currentProfit.toFixed(2)+'</span><button class="btn bd" style="width:auto;padding:4px 10px;font-size:11px;margin:0" onclick="close('+t.contractId+')">Cerrar</button></div></div>').join(''):'<div style="color:var(--dim);text-align:center;padding:10px">Sin operaciones</div>';
    document.getElementById('alList').innerHTML=s.alerts.length?s.alerts.map(a=>'<div class="al '+a.type+'"><span style="color:var(--dim);font-size:9px">'+a.time+'</span><br>'+a.msg+'</div>').join(''):'<div style="color:var(--dim);text-align:center;padding:10px">Sin alertas</div>';
    document.getElementById('logBox').innerHTML=s.logs.map(l=>'<div class="le '+l.type+'">['+l.time+'] '+l.msg+'</div>').join('');
    if(s.chartData.labels.length){
      if(!chart){
        chart=new Chart(document.getElementById('chart'),{type:'line',data:{labels:s.chartData.labels,datasets:[
          {label:'Precio',data:s.chartData.prices,borderColor:'#3b82f6',backgroundColor:'rgba(59,130,246,.1)',borderWidth:2,fill:true,tension:.1,pointRadius:0},
          {label:'EMA20',data:s.chartData.ema20,borderColor:'#fbbf24',borderWidth:1.5,fill:false,tension:.1,pointRadius:0},
          {label:'EMA50',data:s.chartData.ema50,borderColor:'#a855f7',borderWidth:1.5,fill:false,tension:.1,pointRadius:0},
          {label:'BB Sup',data:s.chartData.bbUpper,borderColor:'#ff4757',borderWidth:1,borderDash:[4,4],fill:false,tension:.1,pointRadius:0},
          {label:'BB Inf',data:s.chartData.bbLower,borderColor:'#ff4757',borderWidth:1,borderDash:[4,4],fill:false,tension:.1,pointRadius:0}
        ]},options:{responsive:true,maintainAspectRatio:false,animation:false,plugins:{legend:{labels:{color:'#e4e7eb',font:{size:10}}}},scales:{x:{grid:{color:'#2a3449'},ticks:{color:'#8b949e',maxTicksLimit:10,font:{size:9}}},y:{grid:{color:'#2a3449'},ticks:{color:'#8b949e'}}}}});
      }else{
        chart.data.labels=s.chartData.labels;
        chart.data.datasets[0].data=s.chartData.prices;
        chart.data.datasets[1].data=s.chartData.ema20;
        chart.data.datasets[2].data=s.chartData.ema50;
        chart.data.datasets[3].data=s.chartData.bbUpper;
        chart.data.datasets[4].data=s.chartData.bbLower;
        chart.update();
      }
    }
  }catch(e){}
}

window.onload=()=>{renderSyms();poll();setInterval(poll,2000)};
</script>
</body>
</html>`;
}
