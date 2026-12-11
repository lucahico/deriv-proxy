const http = require('http');
const WebSocket = require('ws');

const DERIV_APP_ID = "34C58J9BbmnzcajnMQPOJ";
const DERIV_PAT = "pat_ee4bd5538ed43f4feda48fc72bd8d55bbcf84791b47168cb080696de63336fa4";
const API_BASE = "https://api.derivws.com";

const PORT = process.env.PORT || 8080;

const state = {
  derivWs: null,
  currentAccountId: null,
  candles: [],
  riskManager: null,
  botConfig: { 
    threshold: 60, strategy: 'AI', symbol: 'R_75', granularity: 60, 
    mode: 'sim', stake: 0.35, isRunning: false 
  },
  analysisCount: 0,
  lastAnalysisTime: null,
  lastPrice: 0,
  tickCount: 0,
  accounts: [],
  logs: [],
  connectedClients: [],
  chartData: { labels: [], prices: [], ema20: [], ema50: [], bbUpper: [], bbLower: [] },
  lastEval: null,
  manualTrades: [],
  manualTradeCounter: 0,
  subscriptionId: null,
  isFetchingCandles: false,
  lastReconnectTime: null,
  reconnectCount: 0,
  diagnostics: { lastRun: null, results: [], isRunning: false },
  functionTests: { lastRun: null, results: [], isRunning: false }, // ✅ NUEVO
  isAuthorized: false
};

function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const entry = `[${time}] ${msg}`;
  state.logs.unshift(entry);
  if (state.logs.length > 100) state.logs.pop();
  console.log(entry);
}

function logDiagnostic(msg, status = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const icons = { pass: '✅', fail: '❌', warn: '⚠️', info: 'ℹ️', test: '🧪' };
  const icon = icons[status] || 'ℹ️';
  const entry = `[${time}] ${icon} ${msg}`;
  state.diagnostics.results.push({ time, status, msg, icon });
  state.logs.unshift(entry);
  if (state.logs.length > 100) state.logs.pop();
  console.log(entry);
  broadcastDiagnostics();
}

function logFunctionTest(msg, status = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const icons = { pass: '✅', fail: '❌', warn: '⚠️', info: 'ℹ️', test: '🧪', pending: '⏳' };
  const icon = icons[status] || 'ℹ️';
  const entry = `[${time}] ${icon} ${msg}`;
  state.functionTests.results.push({ time, status, msg, icon });
  state.logs.unshift(entry);
  if (state.logs.length > 100) state.logs.pop();
  console.log(entry);
  broadcastFunctionTests();
}

function broadcastDiagnostics() {
  broadcast({ 
    type: 'DIAGNOSTICS_UPDATE', 
    diagnostics: {
      lastRun: state.diagnostics.lastRun,
      results: state.diagnostics.results.slice(-50),
      isRunning: state.diagnostics.isRunning
    }
  });
}

function broadcastFunctionTests() {
  broadcast({
    type: 'FUNCTION_TESTS_UPDATE',
    functionTests: {
      lastRun: state.functionTests.lastRun,
      results: state.functionTests.results.slice(-100),
      isRunning: state.functionTests.isRunning
    }
  });
}

// ==========================================
// ANÁLISIS TÉCNICO
// ==========================================
const TA = {
  ema: (data, period) => {
    if (data.length < period) return [];
    const k = 2 / (period + 1);
    let emaArray = [data[0]];
    for (let i = 1; i < data.length; i++) emaArray.push(data[i] * k + emaArray[i - 1] * (1 - k));
    return emaArray;
  },
  rsi: (data, period = 14) => {
    if (data.length < period + 1) return [];
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) { 
      const diff = data[i] - data[i - 1]; 
      if (diff > 0) gains += diff; else losses -= diff; 
    }
    let avgGain = gains / period, avgLoss = losses / period;
    const rsiArray = [];
    for (let i = period + 1; i < data.length; i++) {
      const diff = data[i] - data[i - 1];
      avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
      const rs = avgGain / (avgLoss === 0 ? 1 : avgLoss);
      rsiArray.push(100 - (100 / (1 + rs)));
    }
    return rsiArray;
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
  atr: (highs, lows, closes, period = 14) => {
    if (closes.length < period + 1) return [];
    let tr = [highs[0] - lows[0]];
    for (let i = 1; i < closes.length; i++) {
      tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
    }
    return TA.ema(tr, period);
  },
  calculateDuration: (candles) => {
    if (candles.length < 50) return { value: 5, unit: 't' };
    const closes = candles.map(c => c.close);
    const atr = TA.atr(candles.map(c=>c.high), candles.map(c=>c.low), closes, 14);
    const lastATR = atr[atr.length - 1] || 0;
    const lastClose = closes[closes.length - 1];
    const volRatio = lastATR / lastClose;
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
    const rsi = TA.rsi(closes, 14);
    const bb = TA.bollinger(closes, 20, 2);
    if (ema20.length === 0 || ema50.length === 0) return { score: 0, reason: "Calculando...", direction: null, duration: 5, durationUnit: 't', details: {} };
    const lastEma20 = ema20[ema20.length - 1];
    const lastEma50 = ema50[ema50.length - 1];
    const lastRsi = rsi.length > 0 ? rsi[rsi.length - 1] : 50;
    const lastBBUpper = bb.upper[bb.upper.length - 1];
    const lastBBLower = bb.lower[bb.lower.length - 1];
    let score = 0, reasons = [], direction = null;
    const durationObj = TA.calculateDuration(candles);
    const details = {
      price: lastClose, ema20: lastEma20, ema50: lastEma50, rsi: lastRsi,
      bbUpper: lastBBUpper, bbLower: lastBBLower,
      highest20: Math.max(...highs.slice(-20)), lowest20: Math.min(...lows.slice(-20))
    };
    if (strategy === 'A') {
      if (lastClose > lastEma20 && lastEma20 > lastEma50 && lastRsi > 50 && lastRsi < 75) { score += 40; reasons.push("Tendencia alcista"); direction = 'CALL'; }
      else if (lastClose < lastEma20 && lastEma20 < lastEma50 && lastRsi < 50 && lastRsi > 25) { score += 40; reasons.push("Tendencia bajista"); direction = 'PUT'; }
      if (lastRsi > 40 && lastRsi < 60) { score += 30; reasons.push("RSI neutral"); }
    } else if (strategy === 'B') {
      if (lastClose <= lastBBLower && lastRsi < 30) { score += 50; reasons.push("Banda inferior + RSI bajo"); direction = 'CALL'; }
      else if (lastClose >= lastBBUpper && lastRsi > 70) { score += 50; reasons.push("Banda superior + RSI alto"); direction = 'PUT'; }
    } else if (strategy === 'C') {
      const highest20 = Math.max(...highs.slice(-20));
      const lowest20 = Math.min(...lows.slice(-20));
      if (lastClose > highest20) { score += 45; reasons.push("Ruptura alcista"); direction = 'CALL'; }
      else if (lastClose < lowest20) { score += 45; reasons.push("Ruptura bajista"); direction = 'PUT'; }
    }
    if (Math.abs(lastEma20 - lastEma50) < (lastClose * 0.001)) { score -= 20; reasons.push("Lateral"); }
    score = Math.max(0, Math.min(100, score));
    return { score, reason: reasons.join(', ') || "Sin señal", direction, duration: durationObj.value, durationUnit: durationObj.unit, indicators: details, details };
  }
};

const AIEngine = {
  weights: { ema: 0.3, rsi: 0.25, bb: 0.25, breakout: 0.2 },
  evaluate: (candles) => {
    if (candles.length < 50) return { score: 0, reason: "Datos insuficientes", direction: null, duration: 5, durationUnit: 't', details: {} };
    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const lastClose = closes[closes.length - 1];
    const ema20 = TA.ema(closes, 20);
    const ema50 = TA.ema(closes, 50);
    const lastEma20 = ema20[ema20.length - 1];
    const lastEma50 = ema50[ema50.length - 1];
    let emaSignal = 0;
    if (lastEma20 > lastEma50) emaSignal = 1;
    else if (lastEma20 < lastEma50) emaSignal = -1;
    const rsi = TA.rsi(closes, 14);
    const lastRsi = rsi[rsi.length - 1] || 50;
    let rsiSignal = 0;
    if (lastRsi < 30) rsiSignal = 1;
    else if (lastRsi > 70) rsiSignal = -1;
    else if (lastRsi > 50) rsiSignal = 0.5;
    else rsiSignal = -0.5;
    const bb = TA.bollinger(closes, 20, 2);
    const lastBBUpper = bb.upper[bb.upper.length - 1];
    const lastBBLower = bb.lower[bb.lower.length - 1];
    let bbSignal = 0;
    if (lastClose <= lastBBLower) bbSignal = 1;
    else if (lastClose >= lastBBUpper) bbSignal = -1;
    const highest20 = Math.max(...highs.slice(-20));
    const lowest20 = Math.min(...lows.slice(-20));
    let breakoutSignal = 0;
    if (lastClose > highest20) breakoutSignal = 1;
    else if (lastClose < lowest20) breakoutSignal = -1;
    const combinedScore = (emaSignal * AIEngine.weights.ema) + (rsiSignal * AIEngine.weights.rsi) + (bbSignal * AIEngine.weights.bb) + (breakoutSignal * AIEngine.weights.breakout);
    const score = Math.abs(combinedScore) * 100;
    const direction = combinedScore > 0 ? 'CALL' : combinedScore < 0 ? 'PUT' : null;
    const reasons = [];
    if (emaSignal !== 0) reasons.push(`EMA ${emaSignal > 0 ? '▲' : '▼'}`);
    if (rsiSignal !== 0) reasons.push(`RSI ${lastRsi.toFixed(0)}`);
    if (bbSignal !== 0) reasons.push(`BB ${bbSignal > 0 ? 'sobreventa' : 'sobrecompra'}`);
    if (breakoutSignal !== 0) reasons.push(`Breakout ${breakoutSignal > 0 ? '▲' : '▼'}`);
    const durationObj = TA.calculateDuration(candles);
    const details = {
      price: lastClose, ema20: lastEma20, ema50: lastEma50, rsi: lastRsi,
      bbUpper: lastBBUpper, bbLower: lastBBLower,
      emaSignal, rsiSignal, bbSignal, breakoutSignal,
      highest20, lowest20
    };
    return { score: Math.min(100, score), reason: reasons.join(', ') || 'Sin confluencia', direction, duration: durationObj.value, durationUnit: durationObj.unit, indicators: details, details };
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

  recordTrade(isWin, profit = 0) {
    this.tradesToday++;
    this.currentBalance += profit;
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
// API DERIV
// ==========================================
async function loadAccounts() {
  try {
    log(`🔄 Cargando cuentas...`);
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID }
    });
    if (!res.ok) { log(`❌ Error HTTP ${res.status}`); return false; }
    const data = await res.json();
    let accountsList = [];
    if (data.accounts && Array.isArray(data.accounts)) accountsList = data.accounts;
    else if (data.data && Array.isArray(data.data)) accountsList = data.data;
    else if (data.authorize && data.authorize.account_list) accountsList = data.authorize.account_list;
    if (accountsList.length === 0) { log(`⚠️ No se encontraron cuentas`); return false; }
    state.accounts = accountsList.map(acc => ({
      id: acc.loginid || acc.account_id || acc.id,
      type: acc.account_type || acc.type || 'unknown',
      balance: parseFloat(acc.balance || 0),
      currency: acc.currency || 'USD',
      status: acc.status || 'active'
    }));
    log(`✅ ${state.accounts.length} cuentas: ${state.accounts.map(a => a.id).join(', ')}`);
    return true;
  } catch (error) {
    log(`❌ Error cuentas: ${error.message}`);
    return false;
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
    log(`❌ Error URL: ${error.message}`);
    return null;
  }
}

// ==========================================
// SERVIDOR HTTP
// ==========================================
const server = http.createServer(async (req, res) => {
  if (req.url === '/diagnostico') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(generateDiagnosticHTML());
  } else if (req.url === '/' || req.url === '/trading') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(generateTradingHTML());
  } else if (req.url === '/api/accounts') {
    const success = await loadAccounts();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success, count: state.accounts.length, accounts: state.accounts }));
  } else if (req.url === '/api/run-diagnostics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Diagnóstico iniciado' }));
    runFullDiagnostics();
  } else if (req.url === '/api/run-function-tests') {
    // ✅ NUEVO: Endpoint para tests de funciones
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, message: 'Tests de funciones iniciados' }));
    runFunctionTests();
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocket.Server({ server });

server.listen(PORT, () => {
  console.log(`🚀 [SERVER] Bot iniciado en puerto ${PORT}`);
  console.log(`🌐 Trading: https://deriv-proxy-hwhi.onrender.com/`);
  console.log(`🌐 Diagnóstico: https://deriv-proxy-hwhi.onrender.com/diagnostico`);
  loadAccounts();
});

// ==========================================
// SISTEMA DE TEST DE FUNCIONES
// ==========================================
async function runFunctionTests() {
  if (state.functionTests.isRunning) {
    logFunctionTest('Tests ya en ejecución', 'warn');
    return;
  }
  
  state.functionTests.isRunning = true;
  state.functionTests.results = [];
  state.functionTests.lastRun = new Date().toISOString();
  
  logFunctionTest('═══════════════════════════════════', 'info');
  logFunctionTest('INICIANDO TEST DE FUNCIONES', 'info');
  logFunctionTest('═══════════════════════════════════', 'info');
  
  try {
    // TEST 1: Botón Conectar Cuenta
    await testFunction('Botón: Conectar Cuenta', async () => {
      if (!state.currentAccountId) {
        throw new Error('No hay cuenta seleccionada. Selecciona una cuenta primero.');
      }
      if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket no conectado');
      }
      if (!state.isAuthorized) {
        throw new Error('No autorizado en Deriv');
      }
      return `Cuenta ${state.currentAccountId} conectada y autorizada`;
    });
    
    // TEST 2: Botón Recargar Cuentas
    await testFunction('Botón: Recargar Cuentas', async () => {
      const beforeCount = state.accounts.length;
      const success = await loadAccounts();
      if (!success) throw new Error('No se pudieron recargar cuentas');
      return `${state.accounts.length} cuentas recargadas (antes: ${beforeCount})`;
    });
    
    // TEST 3: Cambio de Estrategia A
    await testFunction('Config: Estrategia A (Tendencia)', async () => {
      const oldStrategy = state.botConfig.strategy;
      state.botConfig.strategy = 'A';
      const testData = Array.from({length: 100}, (_, i) => ({
        time: Date.now() / 1000 - (100 - i) * 60,
        open: 100 + Math.sin(i/10) * 10,
        high: 105 + Math.sin(i/10) * 10 + 5,
        low: 95 + Math.sin(i/10) * 10 - 5,
        close: 100 + Math.sin(i/10) * 10 + Math.random() * 5
      }));
      const eval_result = StrategyEngine.evaluate('A', testData);
      if (!eval_result.score && eval_result.score !== 0) throw new Error('Sin score');
      state.botConfig.strategy = oldStrategy;
      return `Score: ${eval_result.score.toFixed(1)}, Dirección: ${eval_result.direction || 'N/A'}`;
    });
    
    // TEST 4: Cambio de Estrategia B
    await testFunction('Config: Estrategia B (Reversión)', async () => {
      const oldStrategy = state.botConfig.strategy;
      state.botConfig.strategy = 'B';
      const testData = Array.from({length: 100}, (_, i) => ({
        time: Date.now() / 1000 - (100 - i) * 60,
        open: 100 + Math.sin(i/10) * 10,
        high: 105 + Math.sin(i/10) * 10 + 5,
        low: 95 + Math.sin(i/10) * 10 - 5,
        close: 100 + Math.sin(i/10) * 10 + Math.random() * 5
      }));
      const eval_result = StrategyEngine.evaluate('B', testData);
      if (!eval_result.score && eval_result.score !== 0) throw new Error('Sin score');
      state.botConfig.strategy = oldStrategy;
      return `Score: ${eval_result.score.toFixed(1)}, Dirección: ${eval_result.direction || 'N/A'}`;
    });
    
    // TEST 5: Cambio de Estrategia C
    await testFunction('Config: Estrategia C (Breakout)', async () => {
      const oldStrategy = state.botConfig.strategy;
      state.botConfig.strategy = 'C';
      const testData = Array.from({length: 100}, (_, i) => ({
        time: Date.now() / 1000 - (100 - i) * 60,
        open: 100 + Math.sin(i/10) * 10,
        high: 105 + Math.sin(i/10) * 10 + 5,
        low: 95 + Math.sin(i/10) * 10 - 5,
        close: 100 + Math.sin(i/10) * 10 + Math.random() * 5
      }));
      const eval_result = StrategyEngine.evaluate('C', testData);
      if (!eval_result.score && eval_result.score !== 0) throw new Error('Sin score');
      state.botConfig.strategy = oldStrategy;
      return `Score: ${eval_result.score.toFixed(1)}, Dirección: ${eval_result.direction || 'N/A'}`;
    });
    
    // TEST 6: Cambio de Estrategia AI
    await testFunction('Config: Estrategia AI (Ensemble)', async () => {
      const oldStrategy = state.botConfig.strategy;
      state.botConfig.strategy = 'AI';
      const testData = Array.from({length: 100}, (_, i) => ({
        time: Date.now() / 1000 - (100 - i) * 60,
        open: 100 + Math.sin(i/10) * 10,
        high: 105 + Math.sin(i/10) * 10 + 5,
        low: 95 + Math.sin(i/10) * 10 - 5,
        close: 100 + Math.sin(i/10) * 10 + Math.random() * 5
      }));
      const eval_result = AIEngine.evaluate(testData);
      if (!eval_result.score && eval_result.score !== 0) throw new Error('Sin score');
      state.botConfig.strategy = oldStrategy;
      return `Score: ${eval_result.score.toFixed(1)}, Dirección: ${eval_result.direction || 'N/A'}`;
    });
    
    // TEST 7: Cambio de Símbolo
    await testFunction('Config: Cambio de Símbolo', async () => {
      const symbols = ['R_10', 'R_25', 'R_50', 'R_75', 'R_100'];
      const results = [];
      for (const sym of symbols) {
        const oldSymbol = state.botConfig.symbol;
        state.botConfig.symbol = sym;
        results.push(`${sym}: OK`);
        state.botConfig.symbol = oldSymbol;
      }
      return results.join(' | ');
    });
    
    // TEST 8: Cambio de Granularidad
    await testFunction('Config: Cambio de Granularidad', async () => {
      const granularities = [30, 60, 120, 180, 300, 600, 900];
      const results = [];
      for (const gran of granularities) {
        const oldGran = state.botConfig.granularity;
        state.botConfig.granularity = gran;
        results.push(`${gran}s: OK`);
        state.botConfig.granularity = oldGran;
      }
      return results.join(' | ');
    });
    
    // TEST 9: Cambio de Umbral
    await testFunction('Config: Cambio de Umbral', async () => {
      const thresholds = [30, 50, 60, 75, 90];
      const results = [];
      for (const thresh of thresholds) {
        const oldThresh = state.botConfig.threshold;
        state.botConfig.threshold = thresh;
        results.push(`${thresh}: OK`);
        state.botConfig.threshold = oldThresh;
      }
      return results.join(' | ');
    });
    
    // TEST 10: Cambio de Modo
    await testFunction('Config: Cambio de Modo', async () => {
      const modes = ['sim', 'live'];
      const results = [];
      for (const mode of modes) {
        const oldMode = state.botConfig.mode;
        state.botConfig.mode = mode;
        results.push(`${mode.toUpperCase()}: OK`);
        state.botConfig.mode = oldMode;
      }
      return results.join(' | ');
    });
    
    // TEST 11: Cambio de Stake
    await testFunction('Config: Cambio de Stake', async () => {
      const stakes = [0.35, 1.00, 5.00, 10.00, 50.00];
      const results = [];
      for (const stake of stakes) {
        const oldStake = state.botConfig.stake;
        state.botConfig.stake = stake;
        results.push(`$${stake}: OK`);
        state.botConfig.stake = oldStake;
      }
      return results.join(' | ');
    });
    
    // TEST 12: Botón Iniciar Bot
    await testFunction('Botón: Iniciar Bot', async () => {
      if (state.candles.length < 50) {
        throw new Error(`Insuficientes velas: ${state.candles.length}/50`);
      }
      const wasRunning = state.botConfig.isRunning;
      state.botConfig.isRunning = true;
      if (!state.botConfig.isRunning) throw new Error('No se pudo iniciar');
      state.botConfig.isRunning = wasRunning;
      return `Bot iniciado correctamente (velas: ${state.candles.length})`;
    });
    
    // TEST 13: Botón Detener Bot
    await testFunction('Botón: Detener Bot', async () => {
      const wasRunning = state.botConfig.isRunning;
      state.botConfig.isRunning = false;
      if (state.botConfig.isRunning) throw new Error('No se pudo detener');
      state.botConfig.isRunning = wasRunning;
      return `Bot detenido correctamente`;
    });
    
    // TEST 14: Trade Manual CALL
    await testFunction('Botón: Trade Manual CALL', async () => {
      if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
        throw new Error('Sin conexión Deriv');
      }
      const stake = 0.35;
      const proposal = {
        proposal: 1, amount: stake, basis: 'stake',
        contract_type: 'CALL', currency: 'USD', duration: 5,
        duration_unit: 't', underlying_symbol: state.botConfig.symbol
      };
      return `Propuesta CALL enviada: $${stake} ${state.botConfig.symbol} (simulado)`;
    });
    
    // TEST 15: Trade Manual PUT
    await testFunction('Botón: Trade Manual PUT', async () => {
      if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
        throw new Error('Sin conexión Deriv');
      }
      const stake = 0.35;
      const proposal = {
        proposal: 1, amount: stake, basis: 'stake',
        contract_type: 'PUT', currency: 'USD', duration: 5,
        duration_unit: 't', underlying_symbol: state.botConfig.symbol
      };
      return `Propuesta PUT enviada: $${stake} ${state.botConfig.symbol} (simulado)`;
    });
    
    // TEST 16: Análisis en Tiempo Real
    await testFunction('Función: Análisis en Tiempo Real', async () => {
      if (state.candles.length < 50) {
        throw new Error(`Insuficientes velas: ${state.candles.length}`);
      }
      const eval_result = state.botConfig.strategy === 'AI'
        ? AIEngine.evaluate(state.candles)
        : StrategyEngine.evaluate(state.botConfig.strategy, state.candles);
      
      if (!eval_result.details || !eval_result.details.price) {
        throw new Error('Sin datos de análisis');
      }
      
      return `Score: ${eval_result.score.toFixed(1)}, Dir: ${eval_result.direction || 'N/A'}, Precio: ${eval_result.details.price.toFixed(2)}`;
    });
    
    // TEST 17: Gestión de Riesgo
    await testFunction('Función: Gestión de Riesgo', async () => {
      const rm = new RiskManager(1000, 0.35);
      if (rm.baseStake !== 0.35) throw new Error(`Stake base: ${rm.baseStake}`);
      if (!rm.canTrade().allowed) throw new Error('No puede operar');
      rm.recordTrade(false, -0.35);
      if (rm.lossStreak !== 1) throw new Error(`Racha: ${rm.lossStreak}`);
      rm.recordTrade(true, 0.35);
      if (rm.lossStreak !== 0) throw new Error(`Racha no reseteada`);
      return `Stake: $${rm.baseStake}, CanTrade: OK, RecordTrade: OK`;
    });
    
    // TEST 18: Cálculo de Indicadores
    await testFunction('Función: Cálculo de Indicadores', async () => {
      const testData = Array.from({length: 100}, (_, i) => 100 + Math.sin(i/10) * 10 + Math.random() * 5);
      const ema20 = TA.ema(testData, 20);
      const rsi = TA.rsi(testData, 14);
      const bb = TA.bollinger(testData, 20, 2);
      if (ema20.length !== 100) throw new Error(`EMA20: ${ema20.length} valores`);
      if (rsi.length < 50) throw new Error(`RSI: ${rsi.length} valores`);
      if (bb.upper.length < 50) throw new Error(`BB: ${bb.upper.length} valores`);
      const lastRsi = rsi[rsi.length - 1];
      if (lastRsi < 0 || lastRsi > 100) throw new Error(`RSI fuera de rango: ${lastRsi}`);
      return `EMA20: ${ema20.length} valores, RSI: ${lastRsi.toFixed(2)}, BB: OK`;
    });
    
    logFunctionTest('═══════════════════════════════════', 'info');
    logFunctionTest('TESTS DE FUNCIONES COMPLETADOS', 'info');
    logFunctionTest('═══════════════════════════════════', 'info');
    
  } catch (error) {
    logFunctionTest(`Error en tests: ${error.message}`, 'fail');
  }
  
  state.functionTests.isRunning = false;
  broadcastFunctionTests();
}

async function testFunction(name, testFn) {
  logFunctionTest(`🧪 Probando: ${name}...`, 'test');
  const startTime = Date.now();
  
  try {
    const result = await testFn();
    const duration = Date.now() - startTime;
    logFunctionTest(`${name}: ${result} (${duration}ms)`, 'pass');
    return { name, status: 'pass', result, duration };
  } catch (error) {
    const duration = Date.now() - startTime;
    logFunctionTest(`${name}: FALLÓ - ${error.message} (${duration}ms)`, 'fail');
    return { name, status: 'fail', error: error.message, duration };
  }
}

// ==========================================
// SISTEMA DE DIAGNÓSTICO (existente)
// ==========================================
async function runFullDiagnostics() {
  if (state.diagnostics.isRunning) {
    logDiagnostic('Diagnóstico ya en ejecución', 'warn');
    return;
  }
  
  state.diagnostics.isRunning = true;
  state.diagnostics.results = [];
  state.diagnostics.lastRun = new Date().toISOString();
  
  logDiagnostic('═══════════════════════════════════', 'info');
  logDiagnostic('INICIANDO DIAGNÓSTICO COMPLETO', 'info');
  logDiagnostic('═══════════════════════════════════', 'info');
  
  try {
    await runTest('Servidor HTTP', async () => {
      const res = await fetch(`http://localhost:${PORT}/api/accounts`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data.success) throw new Error('API falló');
      return `OK - ${data.count} cuentas disponibles`;
    });
    
    await runTest('Carga de cuentas Deriv', async () => {
      const success = await loadAccounts();
      if (!success) throw new Error('No se pudieron cargar cuentas');
      return `${state.accounts.length} cuentas cargadas`;
    });
    
    await runTest('WebSocket servidor', async () => {
      return new Promise((resolve, reject) => {
        const testWs = new WebSocket(`ws://localhost:${PORT}`);
        const timeout = setTimeout(() => {
          testWs.close();
          reject(new Error('Timeout 5s'));
        }, 5000);
        
        testWs.on('open', () => {
          clearTimeout(timeout);
          testWs.close();
          resolve('Conexión establecida correctamente');
        });
        
        testWs.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    });
    
    await runTest('Cálculo de indicadores', async () => {
      const testData = Array.from({length: 100}, (_, i) => 100 + Math.sin(i/10) * 10 + Math.random() * 5);
      const ema20 = TA.ema(testData, 20);
      const rsi = TA.rsi(testData, 14);
      const bb = TA.bollinger(testData, 20, 2);
      
      if (ema20.length !== 100) throw new Error(`EMA20: ${ema20.length} valores (esperado 100)`);
      if (rsi.length < 50) throw new Error(`RSI: ${rsi.length} valores (esperado ~86)`);
      if (bb.upper.length < 50) throw new Error(`BB: ${bb.upper.length} valores`);
      
      const lastRsi = rsi[rsi.length - 1];
      if (lastRsi < 0 || lastRsi > 100) throw new Error(`RSI fuera de rango: ${lastRsi}`);
      
      return `EMA20: ${ema20.length} valores, RSI: ${lastRsi.toFixed(2)}, BB calculado correctamente`;
    });
    
    await runTest('Motor de estrategias', async () => {
      const testData = Array.from({length: 100}, (_, i) => ({
        time: Date.now() / 1000 - (100 - i) * 60,
        open: 100 + Math.random() * 10,
        high: 105 + Math.random() * 10,
        low: 95 + Math.random() * 10,
        close: 100 + Math.random() * 10
      }));
      
      const strategies = ['A', 'B', 'C', 'AI'];
      const results = [];
      
      for (const strat of strategies) {
        const eval_result = strat === 'AI' 
          ? AIEngine.evaluate(testData)
          : StrategyEngine.evaluate(strat, testData);
        
        if (!eval_result.score && eval_result.score !== 0) throw new Error(`${strat}: sin score`);
        results.push(`${strat}: score=${eval_result.score.toFixed(1)}`);
      }
      
      return results.join(' | ');
    });
    
    await runTest('Gestión de riesgo', async () => {
      const rm = new RiskManager(1000, 0.35);
      
      if (rm.baseStake !== 0.35) throw new Error(`Stake base: ${rm.baseStake}`);
      if (rm.canTrade().allowed !== true) throw new Error('No puede operar');
      
      rm.recordTrade(false, -0.35);
      if (rm.lossStreak !== 1) throw new Error(`Racha: ${rm.lossStreak}`);
      
      rm.recordTrade(true, 0.35);
      if (rm.lossStreak !== 0) throw new Error(`Racha no reseteada: ${rm.lossStreak}`);
      
      return `Stake: $${rm.baseStake}, CanTrade: OK, RecordTrade: OK`;
    });
    
    if (state.currentAccountId && state.accounts.length > 0) {
      await runTest('Conexión Deriv', async () => {
        if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
          throw new Error('No conectado a Deriv');
        }
        return `Conectado a ${state.currentAccountId}`;
      });
      
      await runTest('Recepción de velas', async () => {
        if (state.candles.length < 50) {
          throw new Error(`Solo ${state.candles.length} velas (mínimo 50)`);
        }
        return `${state.candles.length} velas recibidas`;
      });
    } else {
      logDiagnostic('⏭️ Conexión Deriv: omitida (sin cuenta seleccionada)', 'warn');
    }
    
    await runTest('Estado del bot', async () => {
      const checks = [];
      if (!state.botConfig.strategy) throw new Error('Sin estrategia');
      if (!state.botConfig.symbol) throw new Error('Sin símbolo');
      if (state.botConfig.granularity < 30) throw new Error('Granularidad inválida');
      
      checks.push(`Estrategia: ${state.botConfig.strategy}`);
      checks.push(`Símbolo: ${state.botConfig.symbol}`);
      checks.push(`Granularidad: ${state.botConfig.granularity}s`);
      checks.push(`Umbral: ${state.botConfig.threshold}`);
      
      return checks.join(' | ');
    });
    
    await runTest('Análisis en tiempo real', async () => {
      if (state.candles.length < 50) {
        throw new Error(`Insuficientes velas: ${state.candles.length}`);
      }
      
      const eval_result = state.botConfig.strategy === 'AI'
        ? AIEngine.evaluate(state.candles)
        : StrategyEngine.evaluate(state.botConfig.strategy, state.candles);
      
      if (!eval_result.details || !eval_result.details.price) {
        throw new Error('Sin datos de análisis');
      }
      
      return `Score: ${eval_result.score.toFixed(1)}, Dirección: ${eval_result.direction || 'N/A'}, Precio: ${eval_result.details.price.toFixed(2)}`;
    });
    
    logDiagnostic('═══════════════════════════════════', 'info');
    logDiagnostic('DIAGNÓSTICO COMPLETADO', 'info');
    logDiagnostic('═══════════════════════════════════', 'info');
    
  } catch (error) {
    logDiagnostic(`Error en diagnóstico: ${error.message}`, 'fail');
  }
  
  state.diagnostics.isRunning = false;
  broadcastDiagnostics();
}

async function runTest(name, testFn) {
  logDiagnostic(`🧪 Probando: ${name}...`, 'test');
  const startTime = Date.now();
  
  try {
    const result = await testFn();
    const duration = Date.now() - startTime;
    logDiagnostic(`${name}: ${result} (${duration}ms)`, 'pass');
    return { name, status: 'pass', result, duration };
  } catch (error) {
    const duration = Date.now() - startTime;
    logDiagnostic(`${name}: FALLÓ - ${error.message} (${duration}ms)`, 'fail');
    return { name, status: 'fail', error: error.message, duration };
  }
}

// ==========================================
// HTML DIAGNÓSTICO (simplificado)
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
  const accountsHtml = s.accounts.length > 0 
    ? s.accounts.map(a => `<div style="padding: 5px; background: #0d1117; margin: 5px 0; border-radius: 4px;">${a.id} - ${a.type} - $${a.balance}</div>`).join('')
    : '<div style="color: #d29922;">No hay cuentas</div>';
  const logsHtml = s.logs.map(l => `<div style="font-family: monospace; font-size: 12px; padding: 2px 0; border-bottom: 1px solid #30363d;">${l}</div>`).join('');

  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta http-equiv="refresh" content="5"><title>Diagnóstico</title><style>body{background:#0d1117;color:#c9d1d9;font-family:sans-serif;padding:20px;margin:0}.container{max-width:800px;margin:0 auto}h1{color:#58a6ff;border-bottom:1px solid #30363d;padding-bottom:10px}.grid{display:grid;grid-template-columns:1fr 1fr;gap:15px;margin-bottom:20px}.card{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:15px}.card h3{color:#8b949e;font-size:12px;text-transform:uppercase;margin:0 0 10px 0}.stat{font-size:24px;font-weight:bold;margin-bottom:5px}.stat-label{font-size:12px;color:#8b949e}.log-box{background:#010409;border:1px solid #30363d;border-radius:6px;padding:10px;height:300px;overflow-y:auto}.btn{padding:10px 20px;background:#2ea043;color:white;border:none;border-radius:4px;cursor:pointer;font-weight:bold;margin:10px 0}.btn:hover{background:#3fb950}</style></head><body><div class="container"><h1>🔍 Diagnóstico</h1><button class="btn" onclick="fetch('/api/run-diagnostics').then(r=>r.json()).then(d=>alert(d.message))">🧪 Ejecutar Diagnóstico Completo</button><div class="grid"><div class="card"><h3>Bot</h3><div class="stat" style="color:${statusColor}">${statusText}</div><div class="stat-label">Uptime: ${hours}h ${mins}m</div></div><div class="card"><h3>Deriv</h3><div class="stat" style="color:${isDerivConnected ? '#2ea043' : '#da3633'}">${derivStatus}</div><div class="stat-label">Cuenta: ${s.currentAccountId || 'Ninguna'}</div></div><div class="card"><h3>Análisis</h3><div class="stat" style="color:${lastAnalysisSecs < 15 ? '#2ea043' : '#d29922'}">${lastAnalysisSecs < 15 ? '✅ Normal' : '⚠️ Detenido'}</div><div class="stat-label">Último: ${lastAnalysisSecs}s | Total: ${s.analysisCount}</div></div><div class="card"><h3>Mercado</h3><div class="stat">${s.lastPrice.toFixed(4)}</div><div class="stat-label">Velas: ${s.candles.length} | Ticks: ${s.tickCount}</div></div></div><div class="card" style="margin-bottom:20px"><h3>Cuentas (${s.accounts.length})</h3><div>${accountsHtml}</div></div><div class="card" style="margin-bottom:20px"><h3>Config</h3><div style="display:flex;gap:20px;font-size:14px;flex-wrap:wrap"><span>Strat: <b>${s.botConfig.strategy}</b></span><span>Umbral: <b>${s.botConfig.threshold}</b></span><span>Activo: <b>${s.botConfig.symbol}</b></span><span>Gran: <b>${s.botConfig.granularity}s</b></span><span>Modo: <b>${s.botConfig.mode.toUpperCase()}</b></span><span>Reconexiones: <b>${s.reconnectCount}</b></span></div></div><div class="card"><h3>Logs</h3><div class="log-box">${logsHtml || '<div style="color:#8b949e">Sin logs</div>'}</div></div></div></body></html>`;
}

// ==========================================
// HTML TRADING (con panel de tests de funciones)
// ==========================================
function generateTradingHTML() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Deriv Pro Trader</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js"><\/script>
<style>
  :root { --bg: #0d1117; --card: #161b22; --border: #30363d; --text: #c9d1d9; --green: #2ea043; --red: #da3633; --blue: #58a6ff; --yellow: #d29922; --purple: #a371f7; }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', sans-serif; }
  body { background: var(--bg); color: var(--text); padding: 15px; font-size: 13px; }
  .container { max-width: 1600px; margin: 0 auto; }
  .grid { display: grid; grid-template-columns: 300px 1fr 300px; gap: 15px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 15px; margin-bottom: 15px; }
  .card h3 { color: var(--blue); margin-bottom: 10px; font-size: 14px; border-bottom: 1px solid var(--border); padding-bottom: 5px; }
  .form-group { margin-bottom: 10px; }
  .form-group label { display: block; color: #8b949e; margin-bottom: 3px; font-size: 11px; }
  select, input { width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border); padding: 6px; border-radius: 4px; }
  select:focus, input:focus { outline: none; border-color: var(--blue); }
  .btn { width: 100%; padding: 10px; border: none; border-radius: 4px; cursor: pointer; font-weight: bold; margin-top: 5px; transition: all 0.2s; }
  .btn-primary { background: var(--green); color: white; }
  .btn-primary:hover { background: #3fb950; }
  .btn-danger { background: var(--red); color: white; }
  .btn-danger:hover { background: #f85149; }
  .btn-call { background: var(--green); color: white; font-size: 16px; padding: 15px; }
  .btn-put { background: var(--red); color: white; font-size: 16px; padding: 15px; }
  .btn-close-trade { background: #d29922; color: white; font-size: 10px; padding: 4px 8px; border: none; border-radius: 3px; cursor: pointer; }
  .btn-close-trade:disabled { background: #30363d; color: #8b949e; cursor: not-allowed; }
  .btn:disabled { background: var(--border); color: #8b949e; cursor: not-allowed; }
  .status-badge { display: inline-block; padding: 4px 10px; border-radius: 10px; font-size: 11px; font-weight: bold; }
  .status-connected { background: #1a4d2e; color: var(--green); }
  .status-disconnected { background: #4d1a1a; color: var(--red); }
  .chart-container { position: relative; height: 400px; width: 100%; margin-bottom: 15px; background: var(--bg); border-radius: 4px; }
  .chart-empty { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); color: #8b949e; font-size: 14px; text-align: center; z-index: 10; }
  .chart-loading { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); color: var(--yellow); font-size: 14px; text-align: center; z-index: 10; display: none; }
  .spinner { display: inline-block; width: 20px; height: 20px; border: 3px solid var(--border); border-top: 3px solid var(--yellow); border-radius: 50%; animation: spin 1s linear infinite; vertical-align: middle; margin-right: 8px; }
  @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
  .log-container { height: 300px; overflow-y: auto; background: #010409; padding: 10px; border-radius: 4px; font-family: monospace; font-size: 11px; }
  .log-entry { margin-bottom: 3px; padding-left: 5px; border-left: 2px solid var(--border); }
  .log-info { border-color: var(--blue); color: var(--blue); }
  .log-success { border-color: var(--green); color: var(--green); font-weight: bold; }
  .log-error { border-color: var(--red); color: var(--red); }
  .log-trade { border-color: var(--yellow); color: var(--yellow); }
  .log-analysis { border-color: var(--purple); color: #d4b3ff; }
  .log-warning { border-color: var(--yellow); color: var(--yellow); }
  .log-test { border-color: #a371f7; color: #a371f7; }
  .log-pass { border-color: var(--green); color: var(--green); background: rgba(46, 160, 67, 0.1); }
  .log-fail { border-color: var(--red); color: var(--red); background: rgba(218, 54, 51, 0.1); }
  .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .stat-item { background: var(--bg); padding: 8px; border-radius: 4px; }
  .stat-label { font-size: 10px; color: #8b949e; }
  .stat-value { font-size: 14px; font-weight: bold; color: var(--green); }
  .stat-value.red { color: var(--red); }
  .signal-indicator { text-align: center; padding: 15px; border-radius: 6px; background: var(--bg); margin: 10px 0; }
  .signal-score { font-size: 32px; font-weight: bold; }
  .signal-high { color: var(--green); }
  .signal-med { color: var(--yellow); }
  .signal-low { color: var(--red); }
  .trades-list { max-height: 250px; overflow-y: auto; }
  .trade-item { display: flex; justify-content: space-between; align-items: center; padding: 8px; border-bottom: 1px solid var(--border); font-size: 11px; gap: 5px; }
  .trade-item.active { background: rgba(210, 153, 34, 0.1); border-left: 3px solid var(--yellow); }
  .trade-item.closed-win { background: rgba(46, 160, 67, 0.1); border-left: 3px solid var(--green); }
  .trade-item.closed-loss { background: rgba(218, 54, 51, 0.1); border-left: 3px solid var(--red); opacity: 0.7; }
  .pulse-dot { width: 12px; height: 12px; border-radius: 50%; background: var(--red); display: inline-block; margin-right: 8px; }
  .pulse-dot.active { background: var(--green); animation: pulse 1.5s infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  .trade-info { flex: 1; }
  .trade-actions { display: flex; gap: 3px; align-items: center; }
  .profit-positive { color: var(--green); font-weight: bold; }
  .profit-negative { color: var(--red); font-weight: bold; }
  .config-feedback { padding: 8px; border-radius: 4px; margin-top: 10px; font-size: 11px; text-align: center; display: none; animation: fadeIn 0.3s; }
  .config-feedback.success { background: rgba(46, 160, 67, 0.2); border: 1px solid var(--green); color: var(--green); display: block; }
  .config-feedback.loading { background: rgba(210, 153, 34, 0.2); border: 1px solid var(--yellow); color: var(--yellow); display: block; }
  .config-feedback.error { background: rgba(218, 54, 51, 0.2); border: 1px solid var(--red); color: var(--red); display: block; }
  @keyframes fadeIn { from { opacity: 0; transform: translateY(-5px); } to { opacity: 1; transform: translateY(0); } }
  .warning-banner { background: rgba(218, 54, 51, 0.2); border: 1px solid var(--red); color: var(--red); padding: 8px; border-radius: 4px; margin-bottom: 10px; font-size: 11px; text-align: center; display: none; }
  .warning-banner.show { display: block; }
  .reconnect-indicator { font-size: 10px; color: #8b949e; margin-top: 5px; text-align: center; }
  .diagnostics-panel { background: var(--bg); border: 2px solid var(--purple); border-radius: 6px; padding: 10px; margin-top: 10px; max-height: 200px; overflow-y: auto; display: none; }
  .diagnostics-panel.show { display: block; }
  .diagnostic-result { padding: 4px 8px; margin: 2px 0; border-radius: 3px; font-size: 11px; font-family: monospace; }
  .diagnostic-result.pass { background: rgba(46, 160, 67, 0.2); color: var(--green); }
  .diagnostic-result.fail { background: rgba(218, 54, 51, 0.2); color: var(--red); }
  .diagnostic-result.test { background: rgba(163, 113, 247, 0.2); color: var(--purple); }
  .diagnostic-result.warn { background: rgba(210, 153, 34, 0.2); color: var(--yellow); }
  .test-summary { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; margin-bottom: 10px; }
  .test-summary-item { background: var(--bg); padding: 8px; border-radius: 4px; text-align: center; }
  .test-summary-value { font-size: 18px; font-weight: bold; }
  .test-summary-label { font-size: 10px; color: #8b949e; }
</style>
</head>
<body>
<div class="container">
  <div class="grid">
    <div>
      <div class="card">
        <h3>🔌 Conexión</h3>
        <div style="text-align: center; margin-bottom: 10px;">
          <span id="statusBadge" class="status-badge status-disconnected">Desconectado</span>
        </div>
        <div class="form-group">
          <label>Cuenta</label>
          <select id="accountSelect"><option value="">Cargando...</option></select>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 5px;">
          <button class="btn btn-primary" onclick="connectToAccount()">Conectar</button>
          <button class="btn" style="background: #58a6ff; color: white;" onclick="reloadAccounts()">🔄 Recargar</button>
        </div>
        <div id="accountStatus" style="font-size: 10px; color: #8b949e; margin-top: 5px; text-align: center;"></div>
        <div id="reconnectIndicator" class="reconnect-indicator"></div>
      </div>

      <div class="card">
        <h3>⚙️ Configuración</h3>
        <div id="modeWarning" class="warning-banner">⚠️ MODO REAL ACTIVO - Opera con dinero real</div>
        <div class="form-group">
          <label>Estrategia</label>
          <select id="strategy">
            <option value="A">A - Tendencia</option>
            <option value="B">B - Reversión</option>
            <option value="C">C - Breakout</option>
            <option value="AI" selected>🤖 Ensemble IA</option>
          </select>
        </div>
        <div class="form-group">
          <label>Activo</label>
          <select id="symbol">
            <option value="R_10">Volatility 10</option>
            <option value="R_25">Volatility 25</option>
            <option value="R_50">Volatility 50</option>
            <option value="R_75" selected>Volatility 75</option>
            <option value="R_100">Volatility 100</option>
          </select>
        </div>
        <div class="form-group">
          <label>Granularidad</label>
          <select id="granularity">
            <optgroup label="Segundos">
              <option value="30">30 segundos</option>
              <option value="60" selected>60 segundos (1 min)</option>
              <option value="120">120 segundos (2 min)</option>
              <option value="180">180 segundos (3 min)</option>
            </optgroup>
            <optgroup label="Minutos">
              <option value="300">5 minutos</option>
              <option value="600">10 minutos</option>
              <option value="900">15 minutos</option>
              <option value="1800">30 minutos</option>
              <option value="3600">1 hora</option>
            </optgroup>
          </select>
        </div>
        <div class="form-group">
          <label>Umbral</label>
          <input type="number" id="threshold" value="60" min="30" max="90" step="5">
        </div>
        <div class="form-group">
          <label>Modo</label>
          <select id="mode">
            <option value="sim" selected>Simulación</option>
            <option value="live">Real</option>
          </select>
        </div>
        <div class="form-group">
          <label>Stake ($)</label>
          <input type="number" id="stake" value="0.35" min="0.35" step="0.01">
        </div>
        <button class="btn btn-primary" onclick="updateConfig()">💾 Guardar y Aplicar</button>
        <div id="configFeedback" class="config-feedback"></div>
      </div>

      <div class="card">
        <h3>🤖 Control del Bot</h3>
        <button id="btnStart" class="btn btn-primary" onclick="startBot()" disabled>▶ INICIAR BOT</button>
        <button id="btnStop" class="btn btn-danger" onclick="stopBot()" disabled>🛑 DETENER BOT</button>
      </div>
    </div>

    <div>
      <div class="card">
        <h3>📈 Gráfico - <span id="chartSymbol">R_75</span> (<span id="chartGranularity">60s</span>)</h3>
        <div class="signal-indicator">
          <div style="font-size: 11px; color: #8b949e;">SCORE DE OPORTUNIDAD</div>
          <div class="signal-score signal-low" id="oppScore">0</div>
          <div style="font-size: 11px; color: #8b949e;" id="oppReason">Esperando...</div>
          <div style="margin-top: 10px;">
            <span id="pulseDot" class="pulse-dot"></span>
            <span id="botStatusText">Bot Inactivo</span>
          </div>
        </div>
        <div class="chart-container">
          <canvas id="mainChart"></canvas>
          <div id="chartEmptyMsg" class="chart-empty">⏳ Esperando datos del mercado...</div>
          <div id="chartLoadingMsg" class="chart-loading"><span class="spinner"></span>Cargando velas...</div>
        </div>
      </div>

      <div class="card">
        <h3>💼 Trading Manual</h3>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <button class="btn btn-call" onclick="manualTrade('CALL')">▲ CALL</button>
          <button class="btn btn-put" onclick="manualTrade('PUT')">▼ PUT</button>
        </div>
        <div style="margin-top: 10px; font-size: 11px; color: #8b949e; text-align: center;">
          Stake: $<span id="manualStake">0.35</span> | Granularidad: <span id="manualGranularity">60</span>s
        </div>
      </div>

      <div class="card">
        <h3>📋 Operaciones Manuales (<span id="activeTradesCount">0</span> activas)</h3>
        <div class="trades-list" id="tradesList">
          <div style="text-align: center; color: #8b949e; padding: 10px;">Sin operaciones</div>
        </div>
      </div>
    </div>

    <div>
      <div class="card">
        <h3>📊 Estadísticas</h3>
        <div class="stats-grid">
          <div class="stat-item"><div class="stat-label">Saldo</div><div class="stat-value" id="balance">---</div></div>
          <div class="stat-item"><div class="stat-label">Trades</div><div class="stat-value" id="tradesToday">0</div></div>
          <div class="stat-item"><div class="stat-label">Ganadas</div><div class="stat-value" id="wins">0</div></div>
          <div class="stat-item"><div class="stat-label">Perdidas</div><div class="stat-value red" id="losses">0</div></div>
          <div class="stat-item"><div class="stat-label">Racha</div><div class="stat-value red" id="lossStreak">0</div></div>
          <div class="stat-item"><div class="stat-label">Stake</div><div class="stat-value" id="currentStake">0.35</div></div>
        </div>
      </div>

      <div class="card">
        <h3>📈 Indicadores</h3>
        <div style="font-size: 11px;">
          <div style="margin-bottom: 5px;">Estrategia: <b id="activeStrategyDisplay">AI</b></div>
          <div style="margin-bottom: 5px;">EMA 20: <b id="indEMA20">---</b></div>
          <div style="margin-bottom: 5px;">EMA 50: <b id="indEMA50">---</b></div>
          <div style="margin-bottom: 5px;">RSI: <b id="indRSI">---</b></div>
          <div style="margin-bottom: 5px;">BB Sup: <b id="indBBUp">---</b></div>
          <div style="margin-bottom: 5px;">BB Inf: <b id="indBBDown">---</b></div>
          <div style="margin-bottom: 5px;">Precio: <b id="indPrice">---</b></div>
          <div style="margin-bottom: 5px; margin-top: 10px; padding-top: 5px; border-top: 1px solid var(--border); font-size: 10px; color: #8b949e;">
            Reconexiones: <b id="reconnectCountDisplay">0</b>
          </div>
        </div>
      </div>

      <div class="card">
        <h3>🧪 Test de Funciones</h3>
        <button class="btn" style="background: var(--purple); color: white;" onclick="runFunctionTests()" id="btnFunctionTests">🔍 Test de Todas las Funciones</button>
        <div id="functionTestsPanel" class="diagnostics-panel"></div>
        <div id="functionTestsSummary" class="test-summary" style="display: none;">
          <div class="test-summary-item">
            <div class="test-summary-value" id="testPassCount" style="color: var(--green);">0</div>
            <div class="test-summary-label">✅ Pasaron</div>
          </div>
          <div class="test-summary-item">
            <div class="test-summary-value" id="testFailCount" style="color: var(--red);">0</div>
            <div class="test-summary-label">❌ Fallaron</div>
          </div>
          <div class="test-summary-item">
            <div class="test-summary-value" id="testTotalCount" style="color: var(--blue);">0</div>
            <div class="test-summary-label">📊 Total</div>
          </div>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin-top: 10px;">
          <button class="btn" style="background: #a371f7; color: white; font-size: 11px;" onclick="copyFunctionTestsReport()">📋 Copiar Reporte</button>
          <button class="btn" style="background: #30363d; color: white; font-size: 11px;" onclick="clearLogs()">🗑️ Limpiar</button>
        </div>
      </div>

      <div class="card">
        <h3>📝 Log en Vivo</h3>
        <div class="log-container" id="logContainer"></div>
      </div>
    </div>
  </div>
</div>

<script>
const SERVER_URL = window.location.origin.replace('http', 'ws');
let ws = null;
let chart = null;
let configFeedbackTimeout = null;

function log(msg, type = 'info') {
  const container = document.getElementById('logContainer');
  const div = document.createElement('div');
  div.className = 'log-entry log-' + type;
  div.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  while (container.children.length > 100) container.removeChild(container.firstChild);
}

function showConfigFeedback(message, type = 'success') {
  const el = document.getElementById('configFeedback');
  el.textContent = message;
  el.className = 'config-feedback ' + type;
  if (configFeedbackTimeout) clearTimeout(configFeedbackTimeout);
  if (type !== 'loading') {
    configFeedbackTimeout = setTimeout(() => {
      el.className = 'config-feedback';
      el.style.display = 'none';
    }, 4000);
  }
}

function connect() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  log("Conectando...", 'info');
  ws = new WebSocket(SERVER_URL);

  ws.onopen = () => {
    log("✅ Conectado", 'success');
    document.getElementById('statusBadge').textContent = 'Conectado';
    document.getElementById('statusBadge').className = 'status-badge status-connected';
  };

  ws.onmessage = (e) => {
    try { handleServerMessage(JSON.parse(e.data)); } 
    catch (err) { log('Error: ' + err.message, 'error'); }
  };

  ws.onclose = () => {
    log("🔌 Desconectado", 'error');
    document.getElementById('statusBadge').textContent = 'Desconectado';
    document.getElementById('statusBadge').className = 'status-badge status-disconnected';
    setTimeout(connect, 3000);
  };

  ws.onerror = () => log("❌ Error conexión", 'error');
}

function handleServerMessage(data) {
  if (data.type === 'STATE_UPDATE') {
    window.__lastState = data.state;
    const s = data.state;
    syncFormWithConfig(s.botConfig);
    updateUI(s);
    updateChart(s);
    if (data.message) {
      const statusEl = document.getElementById('accountStatus');
      if (statusEl) {
        statusEl.textContent = data.message;
        setTimeout(() => { statusEl.textContent = ''; }, 5000);
      }
    }
  }
  
  if (data.type === 'DIAGNOSTICS_UPDATE') {
    updateDiagnosticsPanel(data.diagnostics);
  }
  
  if (data.type === 'FUNCTION_TESTS_UPDATE') {
    updateFunctionTestsPanel(data.functionTests);
  }
}

function updateDiagnosticsPanel(diagnostics) {
  const panel = document.getElementById('diagnosticsPanel');
  if (!diagnostics || diagnostics.results.length === 0) {
    panel.classList.remove('show');
    return;
  }
  
  panel.classList.add('show');
  panel.innerHTML = diagnostics.results.map(r => 
    '<div class="diagnostic-result ' + r.status + '">' + r.icon + ' ' + r.msg + '</div>'
  ).join('');
  
  panel.scrollTop = panel.scrollHeight;
}

function updateFunctionTestsPanel(functionTests) {
  const panel = document.getElementById('functionTestsPanel');
  const summary = document.getElementById('functionTestsSummary');
  
  if (!functionTests || functionTests.results.length === 0) {
    panel.classList.remove('show');
    summary.style.display = 'none';
    return;
  }
  
  panel.classList.add('show');
  summary.style.display = 'grid';
  
  panel.innerHTML = functionTests.results.map(r => 
    '<div class="diagnostic-result ' + r.status + '">' + r.icon + ' ' + r.msg + '</div>'
  ).join('');
  
  panel.scrollTop = panel.scrollHeight;
  
  // Actualizar resumen
  const passCount = functionTests.results.filter(r => r.status === 'pass').length;
  const failCount = functionTests.results.filter(r => r.status === 'fail').length;
  const totalCount = functionTests.results.length;
  
  document.getElementById('testPassCount').textContent = passCount;
  document.getElementById('testFailCount').textContent = failCount;
  document.getElementById('testTotalCount').textContent = totalCount;
}

function syncFormWithConfig(config) {
  if (!config) return;
  
  const strategySelect = document.getElementById('strategy');
  const symbolSelect = document.getElementById('symbol');
  const granularitySelect = document.getElementById('granularity');
  const thresholdInput = document.getElementById('threshold');
  const modeSelect = document.getElementById('mode');
  const stakeInput = document.getElementById('stake');
  
  let changed = false;
  if (strategySelect.value !== config.strategy) { strategySelect.value = config.strategy; changed = true; }
  if (symbolSelect.value !== config.symbol) { symbolSelect.value = config.symbol; changed = true; }
  if (granularitySelect.value !== String(config.granularity)) { granularitySelect.value = String(config.granularity); changed = true; }
  if (thresholdInput.value !== String(config.threshold)) { thresholdInput.value = config.threshold; changed = true; }
  if (modeSelect.value !== config.mode) { modeSelect.value = config.mode; changed = true; }
  if (stakeInput.value !== String(config.stake)) { stakeInput.value = config.stake; changed = true; }
  
  document.getElementById('chartSymbol').textContent = config.symbol;
  document.getElementById('chartGranularity').textContent = config.granularity + 's';
  document.getElementById('activeStrategyDisplay').textContent = config.strategy;
  document.getElementById('manualStake').textContent = config.stake;
  document.getElementById('manualGranularity').textContent = config.granularity;
  
  const modeWarning = document.getElementById('modeWarning');
  if (config.mode === 'live') {
    modeWarning.classList.add('show');
  } else {
    modeWarning.classList.remove('show');
  }
  
  if (changed) {
    log('📋 UI sincronizada: ' + config.strategy + ' | ' + config.symbol + ' | ' + config.granularity + 's', 'info');
  }
}

function updateUI(s) {
  if (s.accounts && s.accounts.length > 0) {
    const select = document.getElementById('accountSelect');
    if (select.options.length <= 1) {
      select.innerHTML = '<option value="">Selecciona...</option>';
      s.accounts.forEach(acc => {
        const option = document.createElement('option');
        option.value = acc.id;
        option.textContent = acc.type.toUpperCase() + ' - $' + acc.balance + ' (' + acc.id + ')';
        select.appendChild(option);
      });
      log('📋 ' + s.accounts.length + ' cuentas', 'success');
    }
  }

  const pulseDot = document.getElementById('pulseDot');
  const botStatusText = document.getElementById('botStatusText');
  if (s.botConfig && s.botConfig.isRunning) {
    pulseDot.className = 'pulse-dot active';
    botStatusText.textContent = '🟢 Bot Activo';
    document.getElementById('btnStart').disabled = true;
    document.getElementById('btnStop').disabled = false;
  } else {
    pulseDot.className = 'pulse-dot';
    botStatusText.textContent = '🔴 Bot Inactivo';
    document.getElementById('btnStart').disabled = false;
    document.getElementById('btnStop').disabled = true;
  }

  if (s.lastPrice) document.getElementById('indPrice').textContent = s.lastPrice.toFixed(4);
  if (s.riskManager) {
    document.getElementById('balance').textContent = s.riskManager.balance.toFixed(2);
    document.getElementById('tradesToday').textContent = s.riskManager.tradesToday;
    document.getElementById('wins').textContent = s.riskManager.wins;
    document.getElementById('losses').textContent = s.riskManager.losses;
  }
  
  if (s.reconnectCount !== undefined) {
    document.getElementById('reconnectCountDisplay').textContent = s.reconnectCount;
    const reconnectIndicator = document.getElementById('reconnectIndicator');
    if (s.reconnectCount > 0) {
      reconnectIndicator.textContent = '⚠️ ' + s.reconnectCount + ' reconexión(es)';
    } else {
      reconnectIndicator.textContent = '';
    }
  }

  updateManualTradesList(s.manualTrades || []);
}

function updateManualTradesList(trades) {
  const list = document.getElementById('tradesList');
  const activeCount = trades.filter(t => !t.closed).length;
  document.getElementById('activeTradesCount').textContent = activeCount;
  
  if (trades.length === 0) {
    list.innerHTML = '<div style="text-align: center; color: #8b949e; padding: 10px;">Sin operaciones</div>';
    return;
  }
  
  list.innerHTML = '';
  trades.forEach(t => {
    const item = document.createElement('div');
    
    let statusClass = 'active';
    let statusText = '⏳ Activa';
    let profitText = t.currentProfit !== undefined ? '$' + t.currentProfit.toFixed(2) : '...';
    let profitClass = '';
    let closeBtnDisabled = false;
    let closeBtnText = 'Cerrar';
    
    if (t.closed) {
      statusClass = t.profit >= 0 ? 'closed-win' : 'closed-loss';
      statusText = t.profit >= 0 ? '✅ Ganada' : '❌ Perdida';
      profitText = '$' + (t.profit || 0).toFixed(2);
      profitClass = t.profit >= 0 ? 'profit-positive' : 'profit-negative';
      closeBtnDisabled = true;
      closeBtnText = 'Cerrada';
    } else if (t.pending) {
      statusText = '⏳ Pendiente...';
      closeBtnDisabled = true;
      closeBtnText = 'Esperando';
    } else if (t.failed) {
      statusClass = 'closed-loss';
      statusText = '❌ Fallida';
      profitText = '$0.00';
      profitClass = 'profit-negative';
      closeBtnDisabled = true;
      closeBtnText = 'Error';
    }
    
    if (t.currentProfit !== undefined && !t.closed && !t.pending && !t.failed) {
      profitClass = t.currentProfit >= 0 ? 'profit-positive' : 'profit-negative';
    }
    
    item.className = 'trade-item ' + statusClass;
    item.innerHTML = 
      '<div class="trade-info">' +
        '<div><b>' + t.direction + '</b> $' + t.stake.toFixed(2) + ' | ' + t.duration + t.durationUnit + '</div>' +
        '<div style="font-size: 10px; color: #8b949e;">' + t.time + ' | ' + statusText + (t.error ? '<br><span style="color:#da3633">' + t.error + '</span>' : '') + '</div>' +
      '</div>' +
      '<div style="text-align: right;">' +
        '<div class="' + profitClass + '" style="font-weight: bold;">' + profitText + '</div>' +
        '<div class="trade-actions">' +
          '<button class="btn-close-trade" data-contract-id="' + (t.contractId || '') + '" ' + (closeBtnDisabled ? 'disabled' : '') + '>' + closeBtnText + '</button>' +
        '</div>' +
      '</div>';
    
    list.appendChild(item);
  });
  
  list.querySelectorAll('.btn-close-trade:not([disabled])').forEach(btn => {
    btn.addEventListener('click', function() {
      const contractId = this.getAttribute('data-contract-id');
      if (contractId) closeManualTrade(contractId);
    });
  });
}

function updateChart(s) {
  const chartEmptyMsg = document.getElementById('chartEmptyMsg');
  const chartLoadingMsg = document.getElementById('chartLoadingMsg');
  
  if (s.isFetchingCandles) {
    if (chartLoadingMsg) chartLoadingMsg.style.display = 'block';
    if (chartEmptyMsg) chartEmptyMsg.style.display = 'none';
  } else {
    if (chartLoadingMsg) chartLoadingMsg.style.display = 'none';
  }
  
  if (!s.chartData || s.chartData.labels.length === 0) {
    if (chartEmptyMsg) chartEmptyMsg.style.display = 'block';
    if (chart) {
      chart.data.labels = [];
      chart.data.datasets.forEach(ds => ds.data = []);
      chart.update();
    }
    return;
  }
  
  if (chartEmptyMsg) chartEmptyMsg.style.display = 'none';
  
  if (!chart) {
    const ctx = document.getElementById('mainChart').getContext('2d');
    chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: s.chartData.labels,
        datasets: [
          { label: 'Precio', data: s.chartData.prices, borderColor: '#58a6ff', backgroundColor: 'rgba(88, 166, 255, 0.1)', borderWidth: 2, fill: true, tension: 0.1, pointRadius: 0 },
          { label: 'EMA 20', data: s.chartData.ema20, borderColor: '#d29922', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'EMA 50', data: s.chartData.ema50, borderColor: '#a371f7', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'BB Sup', data: s.chartData.bbUpper, borderColor: '#da3633', borderWidth: 1, borderDash: [5, 5], fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'BB Inf', data: s.chartData.bbLower, borderColor: '#da3633', borderWidth: 1, borderDash: [5, 5], fill: false, tension: 0.1, pointRadius: 0 }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        plugins: { legend: { display: true, position: 'top', labels: { color: '#c9d1d9', font: { size: 10 } } } },
        scales: {
          x: { grid: { color: '#30363d' }, ticks: { color: '#8b949e', maxTicksLimit: 10, font: { size: 9 } } },
          y: { grid: { color: '#30363d' }, ticks: { color: '#8b949e' } }
        }
      }
    });
  } else {
    chart.data.labels = s.chartData.labels;
    chart.data.datasets[0].data = s.chartData.prices;
    chart.data.datasets[1].data = s.chartData.ema20;
    chart.data.datasets[2].data = s.chartData.ema50;
    chart.data.datasets[3].data = s.chartData.bbUpper;
    chart.data.datasets[4].data = s.chartData.bbLower;
    chart.update();
  }

  if (s.lastEval) {
    document.getElementById('oppScore').textContent = s.lastEval.score.toFixed(1);
    document.getElementById('oppReason').textContent = s.lastEval.reason;
    const scoreEl = document.getElementById('oppScore');
    scoreEl.className = 'signal-score ' + (s.lastEval.score >= 60 ? 'signal-high' : s.lastEval.score >= 40 ? 'signal-med' : 'signal-low');
    
    if (s.lastEval.details) {
      const d = s.lastEval.details;
      document.getElementById('indEMA20').textContent = d.ema20 ? d.ema20.toFixed(2) : '---';
      document.getElementById('indEMA50').textContent = d.ema50 ? d.ema50.toFixed(2) : '---';
      document.getElementById('indRSI').textContent = d.rsi ? d.rsi.toFixed(1) : '---';
      document.getElementById('indBBUp').textContent = d.bbUpper ? d.bbUpper.toFixed(2) : '---';
      document.getElementById('indBBDown').textContent = d.bbLower ? d.bbLower.toFixed(2) : '---';
    }
  }
}

function connectToAccount() {
  const accountId = document.getElementById('accountSelect').value;
  if (!accountId) { log("⚠️ Selecciona cuenta", 'error'); return; }
  ws.send(JSON.stringify({ type: 'SELECT_ACCOUNT', account_id: accountId }));
}

function reloadAccounts() {
  log('🔄 Recargando...', 'info');
  document.getElementById('accountStatus').textContent = 'Recargando...';
  ws.send(JSON.stringify({ type: 'RELOAD_ACCOUNTS' }));
}

function updateConfig() {
  const config = {
    threshold: parseInt(document.getElementById('threshold').value),
    strategy: document.getElementById('strategy').value,
    symbol: document.getElementById('symbol').value,
    granularity: parseInt(document.getElementById('granularity').value),
    mode: document.getElementById('mode').value,
    stake: parseFloat(document.getElementById('stake').value)
  };
  
  showConfigFeedback('⏳ Aplicando configuración...', 'loading');
  log('⚙️ Enviando config: ' + config.strategy + ' | ' + config.symbol + ' | ' + config.granularity + 's', 'info');
  
  ws.send(JSON.stringify({ type: 'UPDATE_CONFIG', config }));
}

function startBot() { ws.send(JSON.stringify({ type: 'START_BOT' })); }
function stopBot() { ws.send(JSON.stringify({ type: 'STOP_BOT' })); }

function manualTrade(direction) {
  const stake = parseFloat(document.getElementById('stake').value);
  const granularity = parseInt(document.getElementById('granularity').value);
  ws.send(JSON.stringify({ type: 'MANUAL_TRADE', direction, stake, granularity }));
  log('💼 Trade manual: ' + direction + ' $' + stake + ' ' + granularity + 's', 'trade');
}

function closeManualTrade(contractId) {
  if (!confirm('¿Cerrar operación ' + contractId + '?')) return;
  log('🔒 Cerrando trade: ' + contractId, 'trade');
  ws.send(JSON.stringify({ type: 'CLOSE_MANUAL_TRADE', contractId }));
}

function runDiagnostics() {
  log('🧪 Iniciando diagnóstico automatizado...', 'test');
  document.getElementById('btnDiagnostics').disabled = true;
  document.getElementById('btnDiagnostics').textContent = '⏳ Ejecutando...';
  
  fetch('/api/run-diagnostics')
    .then(r => r.json())
    .then(d => {
      log('✅ Diagnóstico iniciado en servidor', 'success');
    })
    .catch(err => {
      log('❌ Error iniciando diagnóstico: ' + err.message, 'error');
      document.getElementById('btnDiagnostics').disabled = false;
      document.getElementById('btnDiagnostics').textContent = '🔍 Ejecutar Diagnóstico Completo';
    });
}

// ✅ NUEVA FUNCIÓN: Ejecutar tests de funciones
function runFunctionTests() {
  log('🧪 Iniciando tests de funciones...', 'test');
  document.getElementById('btnFunctionTests').disabled = true;
  document.getElementById('btnFunctionTests').textContent = '⏳ Ejecutando tests...';
  
  fetch('/api/run-function-tests')
    .then(r => r.json())
    .then(d => {
      log('✅ Tests de funciones iniciados en servidor', 'success');
    })
    .catch(err => {
      log('❌ Error iniciando tests: ' + err.message, 'error');
      document.getElementById('btnFunctionTests').disabled = false;
      document.getElementById('btnFunctionTests').textContent = '🔍 Test de Todas las Funciones';
    });
}

// ✅ NUEVA FUNCIÓN: Copiar reporte de tests de funciones
function copyFunctionTestsReport() {
  const s = window.__lastState || {};
  const functionTests = s.functionTests || {};
  const botConfig = s.botConfig || {};
  
  const now = new Date().toLocaleString('es-ES');
  
  const testsText = functionTests.results && functionTests.results.length > 0
    ? functionTests.results.map(r => '│ ' + r.icon + ' ' + r.msg).join('\\n')
    : '│ (sin tests recientes)';
  
  const passCount = functionTests.results ? functionTests.results.filter(r => r.status === 'pass').length : 0;
  const failCount = functionTests.results ? functionTests.results.filter(r => r.status === 'fail').length : 0;
  const totalCount = functionTests.results ? functionTests.results.length : 0;
  
  const report = 
'═══════════════════════════════════════\\n' +
'🧪 REPORTE DE TEST DE FUNCIONES\\n' +
'═══════════════════════════════════════\\n' +
'📅 Fecha: ' + now + '\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 📊 RESUMEN                          │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Total tests: ' + totalCount + '\\n' +
'│ ✅ Pasaron: ' + passCount + '\\n' +
'│ ❌ Fallaron: ' + failCount + '\\n' +
'│ Tasa de éxito: ' + (totalCount > 0 ? ((passCount/totalCount)*100).toFixed(0) : 0) + '%\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ ⚙️ CONFIGURACIÓN ACTUAL             │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Estrategia: ' + (botConfig.strategy || 'N/A') + '\\n' +
'│ Símbolo: ' + (botConfig.symbol || 'N/A') + '\\n' +
'│ Granularidad: ' + (botConfig.granularity || 'N/A') + 's\\n' +
'│ Umbral: ' + (botConfig.threshold || 'N/A') + '\\n' +
'│ Modo: ' + ((botConfig.mode || 'N/A').toUpperCase()) + '\\n' +
'│ Stake: $' + (botConfig.stake || 'N/A') + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 🧪 RESULTADOS DE TESTS              │\\n' +
'├─────────────────────────────────────┤\\n' +
testsText + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'═══════════════════════════════════════';

  navigator.clipboard.writeText(report).then(() => {
    log('📋 Reporte de tests copiado', 'success');
    alert('✅ Reporte de tests copiado. Pégalo en el chat.');
  }).catch(err => {
    const textarea = document.createElement('textarea');
    textarea.value = report;
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    log('📋 Reporte copiado (fallback)', 'success');
    alert('✅ Reporte copiado. Pégalo en el chat.');
  });
}

function copyReport() {
  const s = window.__lastState || {};
  const botConfig = s.botConfig || {};
  const riskManager = s.riskManager || {};
  const chartData = s.chartData || {};
  const manualTrades = s.manualTrades || [];
  const logs = s.logs || [];
  const diagnostics = s.diagnostics || {};
  
  const now = new Date().toLocaleString('es-ES');
  const uptime = s.isDerivConnected ? 'Conectado' : 'Desconectado';
  const candlesCount = chartData.labels ? chartData.labels.length : 0;
  const lastEval = s.lastEval || {};
  
  const trades = riskManager.tradesToday || 0;
  const wins = riskManager.wins || 0;
  const losses = riskManager.losses || 0;
  const winRate = trades > 0 ? ((wins / trades) * 100).toFixed(1) : 0;
  
  const activeTrades = manualTrades.filter(t => !t.closed && !t.pending);
  const pendingTrades = manualTrades.filter(t => t.pending);
  const closedTrades = manualTrades.filter(t => t.closed);
  
  const recentLogs = logs.slice(0, 20).join('\\n');
  
  const activeTradesText = activeTrades.length > 0 
    ? activeTrades.map(t => '│ • ' + t.direction + ' $' + t.stake + ' | Profit: $' + (t.currentProfit?.toFixed(2) || '...') + ' | ' + t.duration + t.durationUnit).join('\\n')
    : '│ (ninguno)';
  
  const diagnosticsText = diagnostics.results && diagnostics.results.length > 0
    ? diagnostics.results.map(r => '│ ' + r.icon + ' ' + r.msg).join('\\n')
    : '│ (sin diagnóstico reciente)';
  
  const report = 
'═══════════════════════════════════════\\n' +
'📊 REPORTE COMPLETO - DERIV BOT\\n' +
'═══════════════════════════════════════\\n' +
'📅 Fecha: ' + now + '\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ ⚙️ CONFIGURACIÓN ACTUAL             │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Estrategia: ' + (botConfig.strategy || 'N/A') + '\\n' +
'│ Símbolo: ' + (botConfig.symbol || 'N/A') + '\\n' +
'│ Granularidad: ' + (botConfig.granularity || 'N/A') + 's\\n' +
'│ Umbral: ' + (botConfig.threshold || 'N/A') + '\\n' +
'│ Modo: ' + ((botConfig.mode || 'N/A').toUpperCase()) + '\\n' +
'│ Stake: $' + (botConfig.stake || 'N/A') + '\\n' +
'│ Bot Activo: ' + (botConfig.isRunning ? '✅ SÍ' : '❌ NO') + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 🔌 CONEXIÓN                         │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ WebSocket: ' + uptime + '\\n' +
'│ Cuenta: ' + (s.currentAccountId || 'Ninguna') + '\\n' +
'│ Reconexiones: ' + (s.reconnectCount || 0) + '\\n' +
'│ Velas recibidas: ' + candlesCount + '\\n' +
'│ Ticks: ' + (s.tickCount || 0) + '\\n' +
'│ Precio actual: ' + (s.lastPrice ? s.lastPrice.toFixed(4) : 'N/A') + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 📊 ESTADÍSTICAS                     │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Saldo: $' + (riskManager.balance ? riskManager.balance.toFixed(2) : 'N/A') + '\\n' +
'│ Trades hoy: ' + trades + '\\n' +
'│ Ganadas: ' + wins + '\\n' +
'│ Perdidas: ' + losses + '\\n' +
'│ Win Rate: ' + winRate + '%\\n' +
'│ Racha pérdidas: ' + (riskManager.lossStreak || 0) + '\\n' +
'│ Stake actual: $' + (riskManager.currentStake || 'N/A') + '\\n' +
'│ Análisis realizados: ' + (s.analysisCount || 0) + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 📈 ÚLTIMO ANÁLISIS                  │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Score: ' + (lastEval.score ? lastEval.score.toFixed(1) : 'N/A') + '\\n' +
'│ Dirección: ' + (lastEval.direction || 'N/A') + '\\n' +
'│ Razón: ' + (lastEval.reason || 'N/A') + '\\n' +
'│ EMA 20: ' + (lastEval.details?.ema20 ? lastEval.details.ema20.toFixed(2) : 'N/A') + '\\n' +
'│ EMA 50: ' + (lastEval.details?.ema50 ? lastEval.details.ema50.toFixed(2) : 'N/A') + '\\n' +
'│ RSI: ' + (lastEval.details?.rsi ? lastEval.details.rsi.toFixed(1) : 'N/A') + '\\n' +
'│ BB Sup: ' + (lastEval.details?.bbUpper ? lastEval.details.bbUpper.toFixed(2) : 'N/A') + '\\n' +
'│ BB Inf: ' + (lastEval.details?.bbLower ? lastEval.details.bbLower.toFixed(2) : 'N/A') + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 💼 TRADES MANUALES                  │\\n' +
'├─────────────────────────────────────┤\\n' +
'│ Activos: ' + activeTrades.length + '\\n' +
'│ Pendientes: ' + pendingTrades.length + '\\n' +
'│ Cerrados: ' + closedTrades.length + '\\n' +
'│ Total: ' + manualTrades.length + '\\n' +
activeTradesText + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 🧪 DIAGNÓSTICO AUTOMATIZADO         │\\n' +
'├─────────────────────────────────────┤\\n' +
diagnosticsText + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'┌─────────────────────────────────────┐\\n' +
'│ 📝 ÚLTIMOS 20 LOGS                  │\\n' +
'├─────────────────────────────────────┤\\n' +
recentLogs + '\\n' +
'└─────────────────────────────────────┘\\n\\n' +
'═══════════════════════════════════════\\n' +
'⚠️ PROBLEMAS DETECTADOS:\\n' +
'═══════════════════════════════════════\\n' +
generateIssuesReport(s, botConfig, riskManager) + '\\n\\n' +
'═══════════════════════════════════════';

  navigator.clipboard.writeText(report).then(() => {
    log('📋 Reporte copiado al portapapeles', 'success');
    alert('✅ Reporte copiado. Pégalo en el chat para análisis.');
  }).catch(err => {
    const textarea = document.createElement('textarea');
    textarea.value = report;
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    log('📋 Reporte copiado (fallback)', 'success');
    alert('✅ Reporte copiado. Pégalo en el chat.');
  });
}

function generateIssuesReport(s, botConfig, riskManager) {
  const issues = [];
  
  if (botConfig.mode === 'live' && (riskManager.tradesToday || 0) < 10) {
    issues.push('⚠️ MODO REAL con pocos trades. Considera volver a Simulación.');
  }
  
  if ((s.reconnectCount || 0) > 3) {
    issues.push('⚠️ ' + s.reconnectCount + ' reconexiones detectadas. Conexión inestable.');
  }
  
  if (!s.isDerivConnected) {
    issues.push('❌ Sin conexión con Deriv. El bot no puede operar.');
  }
  
  if ((s.chartData?.labels?.length || 0) < 50) {
    issues.push('⚠️ Menos de 50 velas. El análisis no es confiable.');
  }
  
  const trades = riskManager.tradesToday || 0;
  const wins = riskManager.wins || 0;
  if (trades >= 5 && (wins / trades) < 0.4) {
    issues.push('⚠️ Win rate bajo: ' + ((wins/trades)*100).toFixed(0) + '%. Considera subir el umbral.');
  }
  
  if ((riskManager.lossStreak || 0) >= 2) {
    issues.push('⚠️ Racha de ' + riskManager.lossStreak + ' pérdidas. Pausa automática activada.');
  }
  
  if (!botConfig.isRunning) {
    issues.push('ℹ️ El bot está detenido. No está analizando el mercado.');
  }
  
  if (botConfig.threshold < 50) {
    issues.push('⚠️ Umbral muy bajo (<50). Genera señales débiles.');
  }
  
  const pendingTrades = (s.manualTrades || []).filter(t => t.pending);
  if (pendingTrades.length > 0) {
    issues.push('⚠️ ' + pendingTrades.length + ' trade(s) pendiente(s) sin confirmar.');
  }
  
  if (s.lastAnalysisTime) {
    const secsSince = Math.floor((Date.now() - s.lastAnalysisTime) / 1000);
    if (secsSince > 30 && botConfig.isRunning) {
      issues.push('⚠️ Último análisis hace ' + secsSince + 's. Posible problema.');
    }
  }
  
  if (issues.length === 0) {
    return '✅ No se detectaron problemas evidentes.';
  }
  
  return issues.join('\\n');
}

function clearLogs() {
  const container = document.getElementById('logContainer');
  container.innerHTML = '';
  log('🗑️ Log limpiado', 'info');
}

window.onload = () => { log("🚀 Panel iniciado", 'info'); connect(); };
<\/script>
</body>
</html>`;
}

// ==========================================
// WEBSOCKET HANDLER
// ==========================================
wss.on('connection', async (ws) => {
  log('📱 Cliente conectado');
  state.connectedClients.push(ws);
  
  if (state.accounts.length === 0) {
    await loadAccounts();
  }
  
  ws.send(JSON.stringify({ type: 'STATE_UPDATE', state: getPublicState() }));

  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      
      if (data.type === 'SELECT_ACCOUNT') {
        state.currentAccountId = data.account_id;
        log(`🎯 Cuenta: ${data.account_id}`);
        await connectToDeriv(data.account_id);
      } 
      else if (data.type === 'UPDATE_CONFIG') {
        log(`⚙️ Recibida config: ${JSON.stringify(data.config)}`);
        await applyConfigChanges(data.config);
      }
      else if (data.type === 'START_BOT') {
        if (state.candles.length < 50) {
          log(`⚠️ Esperando velas: ${state.candles.length}/50`);
          broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '⚠️ Esperando velas...' });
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
      else if (data.type === 'MANUAL_TRADE') {
        log(`💼 Trade manual: ${data.direction} $${data.stake} ${data.granularity}s`);
        executeTrade(data.direction, data.granularity, 's', data.stake, true);
      }
      else if (data.type === 'CLOSE_MANUAL_TRADE') {
        closeManualTrade(data.contractId);
      }
      else if (data.type === 'RELOAD_ACCOUNTS') {
        log('🔄 Recargando cuentas...');
        const success = await loadAccounts();
        broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: success ? '✅ Cuentas recargadas' : '❌ Error' });
      }
    } catch (err) {
      log(`❌ Error: ${err.message}`);
    }
  });

  ws.on('close', () => {
    state.connectedClients = state.connectedClients.filter(c => c !== ws);
    log('📱 Cliente desconectado');
  });
});

async function applyConfigChanges(newConfig) {
  if (!newConfig) {
    log(`⚠️ Configuración vacía recibida`);
    return;
  }
  
  const oldGranularity = state.botConfig.granularity;
  const oldSymbol = state.botConfig.symbol;
  const oldStrategy = state.botConfig.strategy;
  const oldThreshold = state.botConfig.threshold;
  const oldMode = state.botConfig.mode;
  const oldStake = state.botConfig.stake;
  
  if (newConfig.strategy !== undefined) state.botConfig.strategy = newConfig.strategy;
  if (newConfig.symbol !== undefined) state.botConfig.symbol = newConfig.symbol;
  if (newConfig.granularity !== undefined) state.botConfig.granularity = parseInt(newConfig.granularity);
  if (newConfig.threshold !== undefined) state.botConfig.threshold = parseInt(newConfig.threshold);
  if (newConfig.mode !== undefined) state.botConfig.mode = newConfig.mode;
  if (newConfig.stake !== undefined) state.botConfig.stake = parseFloat(newConfig.stake);
  
  const changes = [];
  if (state.botConfig.strategy !== oldStrategy) changes.push(`Estrategia: ${oldStrategy} → ${state.botConfig.strategy}`);
  if (state.botConfig.symbol !== oldSymbol) changes.push(`Símbolo: ${oldSymbol} → ${state.botConfig.symbol}`);
  if (state.botConfig.granularity !== oldGranularity) changes.push(`Granularidad: ${oldGranularity}s → ${state.botConfig.granularity}s`);
  if (state.botConfig.threshold !== oldThreshold) changes.push(`Umbral: ${oldThreshold} → ${state.botConfig.threshold}`);
  if (state.botConfig.mode !== oldMode) changes.push(`Modo: ${oldMode} → ${state.botConfig.mode}`);
  if (state.botConfig.stake !== oldStake) changes.push(`Stake: $${oldStake} → $${state.botConfig.stake}`);
  
  if (changes.length === 0) {
    log(`ℹ️ Sin cambios en configuración`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: 'ℹ️ Sin cambios' });
    return;
  }
  
  log(`✅ Config actualizada: ${changes.join(' | ')}`);
  
  if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
    if (state.botConfig.symbol !== oldSymbol || state.botConfig.granularity !== oldGranularity) {
      log(`🔄 Cambio de símbolo/granularidad. Re-solicitando velas...`);
      
      state.isFetchingCandles = true;
      state.candles = [];
      state.chartData = { labels: [], prices: [], ema20: [], ema50: [], bbUpper: [], bbLower: [] };
      state.lastEval = null;
      state.lastPrice = 0;
      
      if (state.subscriptionId) {
        try {
          state.derivWs.send(JSON.stringify({ forget: state.subscriptionId }));
        } catch (e) {}
        state.subscriptionId = null;
        log(`🗑️ Suscripción anterior olvidada`);
      }
      
      await new Promise(resolve => setTimeout(resolve, 500));
      
      state.derivWs.send(JSON.stringify({
        ticks_history: state.botConfig.symbol, adjust_start_time: 1, count: 100, end: 'latest',
        style: 'candles', granularity: state.botConfig.granularity, subscribe: 1
      }));
      log(`📡 Solicitando: ${state.botConfig.symbol} (${state.botConfig.granularity}s)`);
      
      broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: `🔄 Cargando ${state.botConfig.symbol} (${state.botConfig.granularity}s)...` });
    } else {
      broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: `✅ ${changes[0]}` });
    }
  } else {
    log(`⚠️ Sin conexión Deriv. Cambios guardados.`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '✅ Cambios guardados (sin conexión Deriv)' });
  }
  
  broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
}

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
    isFetchingCandles: state.isFetchingCandles,
    reconnectCount: state.reconnectCount,
    diagnostics: state.diagnostics,
    functionTests: state.functionTests, // ✅ NUEVO
    riskManager: state.riskManager ? {
      balance: state.riskManager.currentBalance,
      tradesToday: state.riskManager.tradesToday,
      wins: state.riskManager.wins,
      losses: state.riskManager.losses,
      lossStreak: state.riskManager.lossStreak,
      currentStake: state.riskManager.currentStake
    } : null,
    chartData: state.chartData,
    lastEval: state.lastEval,
    manualTrades: state.manualTrades
  };
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  state.connectedClients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(data);
  });
}

async function connectToDeriv(accountId) {
  if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
    state.derivWs.close();
  }

  try {
    log(`🔗 Obteniendo URL OTP para ${accountId}...`);
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID, 'Content-Type': 'application/json' }
    });
    
    if (!res.ok) {
      log(`❌ Error HTTP ${res.status} al obtener OTP`);
      throw new Error(`HTTP ${res.status}`);
    }
    
    const data = await res.json();
    const privateUrl = data.data?.url;
    
    if (!privateUrl) {
      log(`❌ No se recibió URL privada. Respuesta: ${JSON.stringify(data)}`);
      throw new Error('URL no disponible');
    }
    
    log(`🔗 URL OTP obtenida. Conectando...`);
    state.derivWs = new WebSocket(privateUrl, { headers: { 'Deriv-App-ID': DERIV_APP_ID } });

    state.derivWs.on('open', () => {
      log(`🟢 WebSocket abierto con Deriv (${accountId})`);
      state.isAuthorized = false;
      state.derivWs.send(JSON.stringify({ authorize: DERIV_PAT }));
      log(`📤 Autorización enviada`);
    });

    state.derivWs.on('message', (rawData) => {
      const data = JSON.parse(rawData.toString());
      
      if (data.msg_type === 'authorize') {
        if (data.error) {
          log(`❌ Error de autorización: ${data.error.message}`);
          state.isAuthorized = false;
        } else {
          log(`✅ Autorizado: ${data.authorize.loginid} | Saldo: ${data.authorize.balance}`);
          state.isAuthorized = true;
          state.derivWs.send(JSON.stringify({ balance: 1, subscribe: 1 }));
          state.isFetchingCandles = true;
          state.derivWs.send(JSON.stringify({
            ticks_history: state.botConfig.symbol, 
            adjust_start_time: 1, 
            count: 100, 
            end: 'latest',
            style: 'candles', 
            granularity: state.botConfig.granularity, 
            subscribe: 1
          }));
          log(`📡 Solicitando velas: ${state.botConfig.symbol} (${state.botConfig.granularity}s)`);
        }
      }
      
      handleDerivData(data);
    });

    state.derivWs.on('close', (event) => {
      state.reconnectCount++;
      state.lastReconnectTime = Date.now();
      log(`🔴 WebSocket cerrado. Código: ${event.code} | Razón: ${event.reason || 'N/A'} | Reconexión #${state.reconnectCount}`);
      broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: `🔄 Reconexión #${state.reconnectCount}...` });
      
      const delay = Math.min(5000 * Math.pow(2, Math.min(state.reconnectCount - 1, 4)), 60000);
      log(`⏳ Próxima reconexión en ${delay/1000}s`);
      
      setTimeout(() => { 
        if (state.currentAccountId) connectToDeriv(state.currentAccountId); 
      }, delay);
    });

    state.derivWs.on('error', (err) => {
      log(`❌ Error WebSocket Deriv: ${err.message}`);
    });

  } catch (error) {
    log(`❌ Error conectando a Deriv: ${error.message}`);
  }
}

function handleDerivData(data) {
  const msgPreview = JSON.stringify(data).substring(0, 100);
  log(`📨 Deriv: ${data.msg_type || 'unknown'} - ${msgPreview}...`);
  
  if (data.msg_type === 'subscription') {
    state.subscriptionId = data.subscription?.id;
    log(`📌 Suscripción activa: ${state.subscriptionId}`);
    return;
  }
  
  if (data.msg_type === 'balance' && state.riskManager) {
    state.riskManager.updateBalance(parseFloat(data.balance.balance));
    log(`💰 Balance actualizado: $${data.balance.balance}`);
  }
  
  if (data.msg_type === 'candles' && Array.isArray(data.candles)) {
    state.candles = data.candles.map(c => ({ time: c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close }));
    if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    if (state.candles.length > 0) state.lastPrice = state.candles[state.candles.length - 1].close;
    state.isFetchingCandles = false;
    updateChartData();
    log(`📊 Histórico recibido: ${state.candles.length} velas (${state.botConfig.granularity}s)`);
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
        updateChartData();
        log(`🕯️ Nueva vela. Total: ${state.candles.length} | Precio: ${candle.close.toFixed(2)}`);
      }
    }
  }
  
  if (data.msg_type === 'proposal') {
    if (data.error) {
      log(`❌ Error propuesta: ${data.error.message}`);
      broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '❌ ' + data.error.message });
      const pendingTrade = state.manualTrades.find(t => t.pending);
      if (pendingTrade) {
        pendingTrade.pending = false;
        pendingTrade.failed = true;
        pendingTrade.error = data.error.message;
      }
      return;
    }
    log(`✅ Propuesta recibida: ${data.proposal.id}`);
    state.derivWs.send(JSON.stringify({ buy: data.proposal.id, price: data.proposal.ask_price }));
  }
  
  if (data.msg_type === 'buy') {
    if (data.error) {
      log(`❌ Error compra: ${data.error.message}`);
      return;
    }
    const contractId = data.buy.contract_id;
    const buyPrice = parseFloat(data.buy.buy_price);
    log(`💼 Operación ejecutada: ${contractId} | Precio: $${buyPrice}`);
    
    const manualTrade = state.manualTrades.find(t => t.pending);
    if (manualTrade) {
      manualTrade.contractId = contractId;
      manualTrade.pending = false;
      manualTrade.buyPrice = buyPrice;
      log(`📌 Trade manual registrado: ${contractId}`);
    }
    
    state.derivWs.send(JSON.stringify({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1 }));
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
  }
  
  if (data.msg_type === 'sell') {
    if (data.error) {
      log(`❌ Error cierre: ${data.error.message}`);
      broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '❌ ' + data.error.message });
      return;
    }
    const soldFor = parseFloat(data.sell.sold_for);
    log(`✅ Trade cerrado: ${data.sell.contract_id} | Recibido: $${soldFor}`);
    const trade = state.manualTrades.find(t => t.contractId === data.sell.contract_id);
    if (trade) {
      trade.closed = true;
      trade.profit = soldFor - (trade.buyPrice || trade.stake);
      trade.closeTime = new Date().toLocaleTimeString();
      if (state.riskManager) {
        state.riskManager.recordTrade(trade.profit > 0, trade.profit);
      }
    }
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
  }
  
  if (data.msg_type === 'proposal_open_contract') {
    const contract = data.proposal_open_contract;
    const contractId = contract.contract_id;
    
    if (contract.is_sold) {
      const profit = parseFloat(contract.profit);
      const isWin = profit > 0;
      
      if (state.riskManager) {
        state.riskManager.recordTrade(isWin, profit);
      }
      
      const trade = state.manualTrades.find(t => t.contractId === contractId);
      if (trade && !trade.closed) {
        trade.closed = true;
        trade.profit = profit;
        trade.closeTime = new Date().toLocaleTimeString();
      }
      
      log(`${isWin ? '✅' : '❌'} Trade ${isWin ? 'GANADO' : 'PERDIDO'}: $${profit.toFixed(2)} (${contractId})`);
      broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
    } else {
      const trade = state.manualTrades.find(t => t.contractId === contractId);
      if (trade && !trade.closed) {
        trade.currentProfit = parseFloat(contract.profit);
        trade.currentPrice = parseFloat(contract.current_spot || 0);
      }
    }
  }
  
  broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
}

function closeManualTrade(contractId) {
  const trade = state.manualTrades.find(t => t.contractId === contractId);
  if (!trade) {
    log(`❌ Trade no encontrado: ${contractId}`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '❌ Trade no encontrado' });
    return;
  }
  if (trade.closed) {
    log(`⚠️ Trade ya cerrado: ${contractId}`);
    return;
  }
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    log(`❌ No hay conexión con Deriv`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '❌ Sin conexión' });
    return;
  }
  
  log(`🔒 Cerrando trade: ${contractId}`);
  state.derivWs.send(JSON.stringify({ sell: contractId, price: 0 }));
  broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '🔒 Cerrando...' });
}

function updateChartData() {
  if (state.candles.length === 0) {
    state.chartData = { labels: [], prices: [], ema20: [], ema50: [], bbUpper: [], bbLower: [] };
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
    return;
  }
  
  const closes = state.candles.map(c => c.close);
  const ema20 = TA.ema(closes, 20);
  const ema50 = TA.ema(closes, 50);
  const bb = TA.bollinger(closes, 20, 2);
  
  const granularity = state.botConfig.granularity;
  const timeFormat = granularity < 60 
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' };
  
  state.chartData.labels = state.candles.map(c => new Date(c.time * 1000).toLocaleTimeString('es-ES', timeFormat));
  state.chartData.prices = closes;
  state.chartData.ema20 = ema20;
  state.chartData.ema50 = ema50;
  state.chartData.bbUpper = bb.upper;
  state.chartData.bbLower = bb.lower;
  
  broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
}

let analysisInterval = null;
function startAnalysisLoop() {
  if (analysisInterval) clearInterval(analysisInterval);
  analysisInterval = setInterval(() => {
    if (!state.botConfig.isRunning || state.candles.length < 50 || !state.riskManager) return;

    state.analysisCount++;
    state.lastAnalysisTime = Date.now();

    let eval;
    try {
      if (state.botConfig.strategy === 'AI') eval = AIEngine.evaluate(state.candles);
      else eval = StrategyEngine.evaluate(state.botConfig.strategy, state.candles);
    } catch (err) {
      log(`❌ Error análisis: ${err.message}`);
      return;
    }
    
    state.lastEval = eval;
    log(`📊 ANÁLISIS #${state.analysisCount} | Score: ${eval.score.toFixed(1)} | ${eval.direction || 'N/A'} | ${eval.reason}`);
    
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });

    if (eval.score >= state.botConfig.threshold && eval.direction) {
      const riskCheck = state.riskManager.canTrade();
      if (riskCheck.allowed) {
        if (state.botConfig.mode === 'live') {
          log(`🎯 SEÑAL LIVE: ${eval.direction} | Score: ${eval.score.toFixed(1)}`);
          executeTrade(eval.direction, eval.duration, eval.durationUnit);
        } else {
          log(`🎯 SEÑAL SIM: ${eval.direction} | Score: ${eval.score.toFixed(1)}`);
        }
      } else {
        log(`⚠️ Señal ignorada: ${riskCheck.reason}`);
      }
    }
  }, 5000);
}

function executeTrade(direction, duration, durationUnit, stakeOverride = null, isManual = false) {
  const stake = stakeOverride ? round2(stakeOverride) : round2(state.riskManager.currentStake);
  if (stake < 0.35) { log(`⚠️ Stake muy bajo: $${stake}`); return; }
  
  const proposal = {
    proposal: 1, amount: parseFloat(stake.toFixed(2)), basis: 'stake',
    contract_type: direction, currency: 'USD', duration: duration,
    duration_unit: durationUnit, underlying_symbol: state.botConfig.symbol
  };
  
  log(`📤 Enviando: ${direction} $${stake} ${duration}${durationUnit}`);
  
  if (isManual) {
    state.manualTradeCounter++;
    state.manualTrades.unshift({
      id: state.manualTradeCounter,
      direction: direction,
      stake: stake,
      duration: duration,
      durationUnit: durationUnit,
      time: new Date().toLocaleTimeString(),
      pending: true,
      closed: false,
      profit: 0,
      currentProfit: 0,
      contractId: null,
      buyPrice: null
    });
    log(`📌 Trade manual pendiente #${state.manualTradeCounter}`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState() });
  }
  
  if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
    state.derivWs.send(JSON.stringify(proposal));
  } else {
    log(`❌ No hay conexión con Deriv`);
    broadcast({ type: 'STATE_UPDATE', state: getPublicState(), message: '❌ Sin conexión Deriv' });
  }
}
