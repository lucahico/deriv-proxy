const http = require('http');
const WebSocket = require('ws');

const DERIV_APP_ID = "34C58J9BbmnzcajnMQPOJ";
const DERIV_PAT = "pat_ee4bd5538ed43f4feda48fc72bd8d55bbcf84791b47168cb080696de63336fa4";
const API_BASE = "https://api.derivws.com";

const PORT = process.env.PORT || 8080;

// ==========================================
// ESTADO GLOBAL DEL BOT
// ==========================================
const state = {
  derivWs: null,
  currentAccountId: null,
  candles: [],
  riskManager: null,
  botConfig: { 
    threshold: 60, strategy: 'C', symbol: 'R_75', granularity: 60, 
    mode: 'sim', stake: 0.35, isRunning: false 
  },
  analysisCount: 0,
  lastAnalysisTime: null,
  lastPrice: 0,
  tickCount: 0,
  accounts: [],
  logs: [],
  connectedClients: [],
  // ✅ NUEVO: Datos para el gráfico
  chartData: {
    labels: [],
    prices: [],
    ema20: [],
    ema50: [],
    bbUpper: [],
    bbLower: [],
    signals: [] // {time, type: 'CALL'|'PUT', score}
  }
};

function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const entry = `[${time}] ${msg}`;
  state.logs.unshift(entry);
  if (state.logs.length > 50) state.logs.pop();
  console.log(entry);
}

// ==========================================
// ANÁLISIS TÉCNICO (Movido al servidor para el gráfico)
// ==========================================
const TA = {
  ema: (data, period) => {
    if (data.length < period) return [];
    const k = 2 / (period + 1);
    let emaArray = [data[0]];
    for (let i = 1; i < data.length; i++) emaArray.push(data[i] * k + emaArray[i - 1] * (1 - k));
    return emaArray;
  },
  bollinger: (data, period = 20, mult = 2) => {
    if (data.length < period) return { upper: [], lower: [], mid: [] };
    const upper = [], lower = [], mid = [];
    for (let i = period - 1; i < data.length; i++) {
      const slice = data.slice(i - period + 1, i + 1);
      const mean = slice.reduce((a, b) => a + b, 0) / period;
      const variance = slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / period;
      const std = Math.sqrt(variance);
      mid.push(mean); upper.push(mean + mult * std); lower.push(mean - mult * std);
    }
    return { upper, lower, mid };
  },
  calculateDuration: (candles) => {
    if (candles.length < 50) return { value: 5, unit: 't' };
    const closes = candles.map(c => c.close);
    const lastClose = closes[closes.length - 1];
    const volRatio = 0.003; // Simplificado
    if (volRatio > 0.005) return { value: 5, unit: 't' };
    if (volRatio > 0.002) return { value: 10, unit: 't' };
    return { value: 5, unit: 'm' };
  }
};

// ==========================================
// ESTRATEGIAS
// ==========================================
const StrategyEngine = {
  evaluate: (strategy, candles) => {
    if (candles.length < 50) return { score: 0, reason: "Datos insuficientes", direction: null, duration: 5, durationUnit: 't', details: {} };
    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const lastClose = closes[closes.length - 1];
    const ema20 = TA.ema(closes, 20);
    const ema50 = TA.ema(closes, 50);
    const rsi = 50; // Simplificado para el ejemplo
    const bb = TA.bollinger(closes, 20, 2);
    if (ema20.length === 0 || ema50.length === 0) return { score: 0, reason: "Calculando...", direction: null, duration: 5, durationUnit: 't', details: {} };
    const lastEma20 = ema20[ema20.length - 1];
    const lastEma50 = ema50[ema50.length - 1];
    const lastBBUpper = bb.upper[bb.upper.length - 1];
    const lastBBLower = bb.lower[bb.lower.length - 1];
    let score = 0, reasons = [], direction = null;
    const durationObj = TA.calculateDuration(candles);
    
    const details = {
      price: lastClose, ema20: lastEma20, ema50: lastEma50, rsi,
      bbUpper: lastBBUpper, bbLower: lastBBLower,
      highest20: Math.max(...highs.slice(-20)), lowest20: Math.min(...lows.slice(-20))
    };
    
    if (strategy === 'A') {
      if (lastClose > lastEma20 && lastEma20 > lastEma50) { score += 40; reasons.push("Tendencia alcista"); direction = 'CALL'; }
      else if (lastClose < lastEma20 && lastEma20 < lastEma50) { score += 40; reasons.push("Tendencia bajista"); direction = 'PUT'; }
    } else if (strategy === 'B') {
      if (lastClose <= lastBBLower) { score += 50; reasons.push("Banda inferior"); direction = 'CALL'; }
      else if (lastClose >= lastBBUpper) { score += 50; reasons.push("Banda superior"); direction = 'PUT'; }
    } else if (strategy === 'C') {
      const highest20 = Math.max(...highs.slice(-20));
      const lowest20 = Math.min(...lows.slice(-20));
      if (lastClose > highest20) { score += 45; reasons.push("Ruptura alcista"); direction = 'CALL'; }
      else if (lastClose < lowest20) { score += 45; reasons.push("Ruptura bajista"); direction = 'PUT'; }
    }
    
    score = Math.max(0, Math.min(100, score));
    return { score, reason: reasons.join(', ') || "Sin señal", direction, duration: durationObj.value, durationUnit: durationObj.unit, details };
  }
};

function round2(num) { return Math.round(num * 100) / 100; }
function timestamp() { return new Date().toLocaleTimeString('es-ES', { hour12: false }); }

// ==========================================
// GESTIÓN DE RIESGO
// ==========================================
class RiskManager {
  constructor(initialBalance, baseStake) {
    this.initialBalance = initialBalance;
    this.currentBalance = initialBalance;
    this.baseStake = round2(Math.max(0.35, baseStake));
    this.currentStake = this.baseStake;
    this.tradesToday = 0;
    this.wins = 0;
    this.losses = 0;
    this.lossStreak = 0;
    this.isPaused = false;
    this.pauseEndTime = 0;
    this.maxDailyLossPct = 0.05;
    this.maxDailyTrades = 20;
    this.maxLossStreak = 3;
  }

  canTrade() {
    if (this.tradesToday >= this.maxDailyTrades) return { allowed: false, reason: "Límite 20 trades" };
    const dailyPnl = this.currentBalance - this.initialBalance;
    if (dailyPnl <= -(this.initialBalance * this.maxDailyLossPct)) return { allowed: false, reason: "Stop Loss 5%" };
    if (dailyPnl >= (this.initialBalance * 0.10)) return { allowed: false, reason: "Take Profit 10%" };
    if (this.isPaused && Date.now() < this.pauseEndTime) {
      const mins = Math.ceil((this.pauseEndTime - Date.now()) / 60000);
      return { allowed: false, reason: `Pausa ${mins}min` };
    } else if (this.isPaused) { this.isPaused = false; log(`[${timestamp()}] ✅ Pausa finalizada`); }
    return { allowed: true, reason: "OK" };
  }

  recordTrade(isWin) {
    this.tradesToday++;
    if (isWin) { this.wins++; this.lossStreak = 0; this.currentStake = this.baseStake; }
    else {
      this.losses++; this.lossStreak++;
      if (this.lossStreak >= this.maxLossStreak) {
        this.isPaused = true;
        this.pauseEndTime = Date.now() + 15 * 60 * 1000;
        log(`[${timestamp()}] ⚠️ ${this.lossStreak} pérdidas. Pausa 15min.`);
      }
      this.currentStake = this.baseStake;
    }
  }

  updateBalance(newBalance) { this.currentBalance = newBalance; }
}

// ==========================================
// API
// ==========================================
async function getAllAccounts() {
  try {
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID }
    });
    if (!res.ok) return [];
    const data = await res.json();
    return data.data || [];
  } catch (error) {
    console.error(`[${timestamp()}] ❌ Error cuentas:`, error.message);
    return [];
  }
}

async function getPrivateUrl(accountId) {
  try {
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID, 'Content-Type': 'application/json' }
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.url || null;
  } catch (error) {
    console.error(`[${timestamp()}] ❌ Error URL privada:`, error.message);
    return null;
  }
}

// ==========================================
// SERVIDOR HTTP + WEBSOCKET
// ==========================================
const server = http.createServer((req, res) => {
  if (req.url === '/diagnostico' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(generateDiagnosticHTML());
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocket.Server({ server });

server.listen(PORT, () => {
  console.log(`🚀 [SERVER] Bot Autónomo iniciado en puerto ${PORT}`);
  console.log(`🌐 Panel: http://localhost:${PORT}/diagnostico`);
  initializeBot();
});

// ==========================================
// GENERADOR DE PÁGINA DE DIAGNÓSTICO
// ==========================================
function generateDiagnosticHTML() {
  const s = state;
  const uptime = process.uptime();
  const hours = Math.floor(uptime / 3600);
  const mins = Math.floor((uptime % 3600) / 60);
  
  const isDerivConnected = s.derivWs && s.derivWs.readyState === WebSocket.OPEN;
  const lastAnalysisSecs = s.lastAnalysisTime ? Math.floor((Date.now() - s.lastAnalysisTime) / 1000) : 999;
  
  const statusColor = s.botConfig.isRunning ? '#2ea043' : '#da3633';
  const statusText = s.botConfig.isRunning ? '🟢 OPERANDO' : '🔴 DETENIDO';
  const derivStatus = isDerivConnected ? '🟢 Conectado' : '🔴 Desconectado';
  const analysisStatus = lastAnalysisSecs < 15 ? '✅ Normal' : '⚠️ Detenido';
  const analysisColor = lastAnalysisSecs < 15 ? '#2ea043' : '#d29922';

  const logsHtml = s.logs.map(l => `<div style="font-family: monospace; font-size: 12px; padding: 2px 0; border-bottom: 1px solid #30363d;">${l}</div>`).join('');

  return `
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <meta http-equiv="refresh" content="5">
      <title>Diagnóstico Bot Deriv</title>
      <style>
        body { background: #0d1117; color: #c9d1d9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; padding: 20px; margin: 0; }
        .container { max-width: 800px; margin: 0 auto; }
        h1 { color: #58a6ff; border-bottom: 1px solid #30363d; padding-bottom: 10px; }
        .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin-bottom: 20px; }
        .card { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 15px; }
        .card h3 { color: #8b949e; font-size: 12px; text-transform: uppercase; margin: 0 0 10px 0; }
        .stat { font-size: 24px; font-weight: bold; margin-bottom: 5px; }
        .stat-label { font-size: 12px; color: #8b949e; }
        .log-box { background: #010409; border: 1px solid #30363d; border-radius: 6px; padding: 10px; height: 300px; overflow-y: auto; }
        .refresh { text-align: center; font-size: 12px; color: #8b949e; margin-top: 20px; }
      </style>
    </head>
    <body>
      <div class="container">
        <h1>🔍 Diagnóstico en Tiempo Real</h1>
        
        <div class="grid">
          <div class="card">
            <h3>Estado del Bot</h3>
            <div class="stat" style="color: ${statusColor}">${statusText}</div>
            <div class="stat-label">Uptime: ${hours}h ${mins}m</div>
          </div>
          <div class="card">
            <h3>Conexión Deriv</h3>
            <div class="stat" style="color: ${isDerivConnected ? '#2ea043' : '#da3633'}">${derivStatus}</div>
            <div class="stat-label">Cuenta: ${s.currentAccountId || 'Ninguna'}</div>
          </div>
          <div class="card">
            <h3>Análisis Técnico</h3>
            <div class="stat" style="color: ${analysisColor}">${analysisStatus}</div>
            <div class="stat-label">Último hace: ${lastAnalysisSecs}s | Total: ${s.analysisCount}</div>
          </div>
          <div class="card">
            <h3>Mercado</h3>
            <div class="stat">${s.lastPrice.toFixed(4)}</div>
            <div class="stat-label">Velas: ${s.candles.length} | Ticks: ${s.tickCount}</div>
          </div>
        </div>

        <div class="card" style="margin-bottom: 20px;">
          <h3>Configuración Activa</h3>
          <div style="display: flex; gap: 20px; font-size: 14px;">
            <span>Estrategia: <b>${s.botConfig.strategy}</b></span>
            <span>Umbral: <b>${s.botConfig.threshold}</b></span>
            <span>Activo: <b>${s.botConfig.symbol}</b></span>
            <span>Modo: <b>${s.botConfig.mode.toUpperCase()}</b></span>
            <span>Stake: <b>$${s.botConfig.stake}</b></span>
          </div>
        </div>

        <div class="card">
          <h3>📝 Logs Recientes (Últimos 50)</h3>
          <div class="log-box">
            ${logsHtml || '<div style="color: #8b949e;">Sin logs aún...</div>'}
          </div>
        </div>

        <div class="refresh">🔄 Esta página se actualiza automáticamente cada 5 segundos</div>
      </div>
    </body>
    </html>
  `;
}

// ==========================================
// INICIALIZACIÓN
// ==========================================
async function initializeBot() {
  try {
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID }
    });
    if (res.ok) {
      const data = await res.json();
      state.accounts = data.data || [];
      log(`📋 ${state.accounts.length} cuentas cargadas desde API`);
    }
  } catch (error) {
    log(`❌ Error cargando cuentas: ${error.message}`);
  }
}

// ==========================================
// MANEJO DE CONEXIONES WEBSOCKET
// ==========================================
wss.on('connection', (ws) => {
  log('📱 Nuevo panel de control conectado');
  state.connectedClients.push(ws);

  ws.send(JSON.stringify({ type: 'STATE_UPDATE', state: getPublicState() }));

  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      
      if (data.type === 'SELECT_ACCOUNT') {
        state.currentAccountId = data.account_id;
        log(`🎯 Cuenta seleccionada: ${data.account_id}`);
        await connectToDeriv(data.account_id);
      } 
      else if (data.type === 'UPDATE_CONFIG') {
        state.botConfig = { ...state.botConfig, ...data.config };
        log(`⚙️ Config actualizada: ${state.botConfig.strategy} / Umbral ${state.botConfig.threshold}`);
        broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
      }
      else if (data.type === 'START_BOT') {
        if (state.candles.length < 50) {
          log(`⚠️ No se puede iniciar: ${state.candles.length}/50 velas`);
          return;
        }
        state.botConfig.isRunning = true;
        log('🤖 BOT INICIADO');
        startAnalysisLoop();
        broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
      }
      else if (data.type === 'STOP_BOT') {
        state.botConfig.isRunning = false;
        log('🛑 BOT DETENIDO');
        broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
      }
      // ✅ NUEVO: Operación manual desde el gráfico
      else if (data.type === 'MANUAL_TRADE') {
        log(`🖱️ Operación manual: ${data.direction}`);
        executeTrade(data.direction, 5, 't');
      }
    } catch (err) {
      log(`❌ Error procesando mensaje: ${err.message}`);
    }
  });

  ws.on('close', () => {
    state.connectedClients = state.connectedClients.filter(c => c !== ws);
    log('📱 Panel de control desconectado');
  });
});

function getPublicState() {
  return {
    botConfig: state.botConfig,
    analysisCount: state.analysisCount,
    lastAnalysisTime: state.lastAnalysisTime,
    lastPrice: state.lastPrice,
    tickCount: state.tickCount,
    candlesCount: state.candles.length,
    currentAccountId: state.currentAccountId,
    accounts: state.accounts,
    logs: state.logs,
    isDerivConnected: state.derivWs && state.derivWs.readyState === WebSocket.OPEN,
    riskManager: state.riskManager ? {
      balance: state.riskManager.currentBalance,
      tradesToday: state.riskManager.tradesToday,
      wins: state.riskManager.wins,
      losses: state.riskManager.losses
    } : null,
    // ✅ NUEVO: Datos del gráfico
    chartData: state.chartData
  };
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  state.connectedClients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });
}

// ==========================================
// CONEXIÓN A DERIV
// ==========================================
async function connectToDeriv(accountId) {
  if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
    state.derivWs.close();
  }

  try {
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID, 'Content-Type': 'application/json' }
    });
    if (!res.ok) throw new Error('Error obteniendo OTP');
    const data = await res.json();
    const privateUrl = data.data?.url;
    
    if (!privateUrl) throw new Error('URL privada no disponible');

    log(`🔗 Conectando a Deriv...`);
    state.derivWs = new WebSocket(privateUrl, { headers: { 'Deriv-App-ID': DERIV_APP_ID } });

    state.derivWs.on('open', () => {
      log(`🟢 Conectado a Deriv (${accountId})`);
      const account = state.accounts.find(a => a.account_id === accountId);
      const balance = account ? parseFloat(account.balance) : 1000;
      state.riskManager = new RiskManager(balance, state.botConfig.stake);
      
      state.derivWs.send(JSON.stringify({ balance: 1, subscribe: 1 }));
      state.derivWs.send(JSON.stringify({
        ticks_history: state.botConfig.symbol, adjust_start_time: 1, count: 100, end: 'latest',
        style: 'candles', granularity: state.botConfig.granularity, subscribe: 1
      }));
      broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
    });

    state.derivWs.on('message', (data) => handleDerivData(JSON.parse(data.toString())));

    state.derivWs.on('close', () => {
      log(`🔴 Deriv desconectado. Reconectando en 5s...`);
      broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
      setTimeout(() => { if (state.currentAccountId) connectToDeriv(state.currentAccountId); }, 5000);
    });

    state.derivWs.on('error', (err) => log(`❌ Error Deriv: ${err.message}`));

  } catch (error) {
    log(`❌ Error conectando a Deriv: ${error.message}`);
  }
}

function handleDerivData(data) {
  if (data.msg_type === 'balance' && state.riskManager) {
    state.riskManager.updateBalance(parseFloat(data.balance.balance));
  }
  if (data.msg_type === 'candles' && Array.isArray(data.candles)) {
    state.candles = data.candles.map(c => ({ time: c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
    if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    if (state.candles.length > 0) state.lastPrice = state.candles[state.candles.length - 1].close;
    log(`📊 Histórico recibido: ${state.candles.length} velas`);
    updateChartData(); // ✅ Actualizar datos del gráfico
  }
  if (data.msg_type === 'ohlc') {
    const ohlc = data.ohlc;
    const candleTime = parseInt(ohlc.open_time);
    const candle = { time: candleTime, open: +ohlc.open, high: +ohlc.high, low: +ohlc.low, close: +ohlc.close };
    state.lastPrice = candle.close;
    state.tickCount++;
    
    const lastCandle = state.candles[state.candles.length - 1];
    if (lastCandle && lastCandle.time === candleTime) {
      state.candles[state.candles.length - 1] = candle;
    } else {
      if (!state.candles.some(c => c.time === candleTime)) {
        state.candles.push(candle);
        if (state.candles.length > 100) state.candles = state.candles.slice(-100);
        log(`🕯️ Nueva vela. Total: ${state.candles.length} | Precio: ${candle.close.toFixed(2)}`);
        updateChartData(); // ✅ Actualizar datos del gráfico
      }
    }
  }
  if (data.msg_type === 'proposal') {
    if (data.error) log(`❌ Error propuesta: ${data.error.message}`);
    else {
      log(`✅ Propuesta recibida: ${data.proposal.id}`);
      state.derivWs.send(JSON.stringify({ buy: data.proposal.id, price: data.proposal.ask_price }));
    }
  }
  if (data.msg_type === 'buy') {
    if (data.error) log(`❌ Error compra: ${data.error.message}`);
    else {
      log(`💼 Operación ejecutada: ${data.buy.contract_id}`);
      state.derivWs.send(JSON.stringify({ proposal_open_contract: 1, contract_id: data.buy.contract_id, subscribe: 1 }));
    }
  }
  if (data.msg_type === 'proposal_open_contract' && data.proposal_open_contract.is_sold) {
    const profit = parseFloat(data.proposal_open_contract.profit);
    const isWin = profit > 0;
    if (state.riskManager) {
      state.riskManager.recordTrade(isWin);
      log(`${isWin ? '✅' : '❌'} Trade ${isWin ? 'GANADO' : 'PERDIDO'}: $${profit.toFixed(2)}`);
    }
  }
  broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
}

// ✅ NUEVO: Actualizar datos del gráfico
function updateChartData() {
  if (state.candles.length === 0) return;
  
  const closes = state.candles.map(c => c.close);
  const ema20 = TA.ema(closes, 20);
  const ema50 = TA.ema(closes, 50);
  const bb = TA.bollinger(closes, 20, 2);
  
  state.chartData.labels = state.candles.map(c => new Date(c.time * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }));
  state.chartData.prices = closes;
  state.chartData.ema20 = ema20;
  state.chartData.ema50 = ema50;
  state.chartData.bbUpper = bb.upper;
  state.chartData.bbLower = bb.lower;
}

// ==========================================
// CICLO DE ANÁLISIS
// ==========================================
let analysisInterval = null;
function startAnalysisLoop() {
  if (analysisInterval) clearInterval(analysisInterval);
  log(`[${timestamp()}] 🔄 Ciclo de análisis iniciado (cada 5s)`);
  
  analysisInterval = setInterval(() => {
    if (!state.botConfig.isRunning || state.candles.length < 50 || !state.riskManager) return;

    state.analysisCount++;
    state.lastAnalysisTime = Date.now();

    let eval;
    try {
      eval = StrategyEngine.evaluate(state.botConfig.strategy, state.candles);
    } catch (err) {
      log(`[${timestamp()}] ❌ Error en análisis: ${err.message}`);
      return;
    }
    
    log(`[${timestamp()}] 📊 ANÁLISIS #${state.analysisCount} | Score: ${eval.score.toFixed(1)} | Dir: ${eval.direction || 'N/A'} | ${eval.reason}`);
    
    // ✅ NUEVO: Agregar señal al gráfico si supera el umbral
    if (eval.score >= state.botConfig.threshold && eval.direction) {
      state.chartData.signals.push({
        time: state.candles.length - 1,
        type: eval.direction,
        score: eval.score,
        price: state.lastPrice
      });
      if (state.chartData.signals.length > 20) state.chartData.signals.shift();
    }
    
    broadcast({ type: 'ANALYSIS', eval, chartData: state.chartData });

    if (eval.score >= state.botConfig.threshold && eval.direction) {
      const riskCheck = state.riskManager.canTrade();
      if (riskCheck.allowed) {
        if (state.botConfig.mode === 'live') {
          log(`[${timestamp()}] 🎯 SEÑAL LIVE: ${eval.direction} | Score: ${eval.score.toFixed(1)}`);
          executeTrade(eval.direction, eval.duration, eval.durationUnit);
        } else {
          log(`[${timestamp()}] 🎯 SEÑAL SIM: ${eval.direction} | Score: ${eval.score.toFixed(1)}`);
        }
      } else {
        log(`[${timestamp()}] ⚠️ Señal ignorada: ${riskCheck.reason}`);
      }
    }
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
  }, 5000);
}

function executeTrade(direction, duration, durationUnit) {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    log(`[${timestamp()}] ❌ No conectado a Deriv`);
    return;
  }
  const stake = round2(state.riskManager.currentStake);
  if (stake < 0.35) return;
  
  const proposal = {
    proposal: 1, amount: parseFloat(stake.toFixed(2)), basis: 'stake',
    contract_type: direction, currency: 'USD', duration: duration,
    duration_unit: durationUnit, underlying_symbol: state.botConfig.symbol
  };
  
  log(`[${timestamp()}] 📤 Enviando: ${JSON.stringify(proposal)}`);
  state.derivWs.send(JSON.stringify(proposal));
}
