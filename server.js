const http = require('http');
const WebSocket = require('ws');

// ==========================================
// CONFIGURACIÓN
// ==========================================
const DERIV_APP_ID = "34C58J9BbmnzcajnMQPOJ";
const DERIV_PAT = "pat_ee4bd5538ed43f4feda48fc72bd8d55bbcf84791b47168cb080696de63336fa4";
// ✅ URL corregida - usa binaryws.com (más estable)
const DERIV_WS_URL = `wss://ws.binaryws.com/websockets/v3?app_id=${DERIV_APP_ID}`;
const DERIV_API_URL = "https://api.derivws.com";

const PORT = process.env.PORT || 8080;

// ==========================================
// ESTADO GLOBAL
// ==========================================
const state = {
  derivWs: null,
  currentAccountId: null,
  currentAccountType: null,
  accounts: [],
  availableSymbols: [
    { id: 'R_10', name: 'Volatility 10', category: 'Volatility' },
    { id: 'R_25', name: 'Volatility 25', category: 'Volatility' },
    { id: 'R_50', name: 'Volatility 50', category: 'Volatility' },
    { id: 'R_75', name: 'Volatility 75', category: 'Volatility' },
    { id: 'R_100', name: 'Volatility 100', category: 'Volatility' },
    { id: '1HZ10V', name: 'Volatility 10 (1s)', category: 'Volatility 1s' },
    { id: '1HZ25V', name: 'Volatility 25 (1s)', category: 'Volatility 1s' },
    { id: '1HZ50V', name: 'Volatility 50 (1s)', category: 'Volatility 1s' },
    { id: '1HZ75V', name: 'Volatility 75 (1s)', category: 'Volatility 1s' },
    { id: '1HZ100V', name: 'Volatility 100 (1s)', category: 'Volatility 1s' }
  ],
  candles: [],
  balance: 0,
  currency: 'USD',
  config: {
    symbol: 'R_75',
    granularity: 60,
    duration: 5,
    durationUnit: 't',
    stake: 0.35,
    threshold: 60,
    strategy: 'ensemble'
  },
  chartData: { labels: [], prices: [], ema20: [], ema50: [], rsi: [], bbUpper: [], bbLower: [], bbMid: [] },
  marketTemperature: 50,
  temperatureHistory: [],
  lastAnalysis: null,
  analysisCount: 0,
  lastAnalysisTime: null,
  isAnalyzing: false,
  activeTrades: [],
  tradeHistory: [],
  tradeCounter: 0,
  alerts: [],
  logs: [],
  isConnected: false,
  isAuthorized: false,
  reconnectCount: 0,
  subscriptionId: null,
  analysisInterval: null,
  heartbeatInterval: null
};

// ==========================================
// UTILIDADES
// ==========================================
function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const entry = { time, msg, type };
  state.logs.unshift(entry);
  if (state.logs.length > 200) state.logs.pop();
  console.log(`[${time}] [${type}] ${msg}`);
}

function round2(num) { return Math.round(num * 100) / 100; }

function addAlert(message, type = 'warning') {
  const alert = {
    id: Date.now(),
    message,
    type,
    time: new Date().toLocaleTimeString('es-ES', { hour12: false })
  };
  state.alerts.unshift(alert);
  if (state.alerts.length > 50) state.alerts.pop();
  log(`🚨 ${message}`, 'alert');
  broadcastState();
}

// ==========================================
// ANÁLISIS TÉCNICO
// ==========================================
const TA = {
  ema: (data, period) => {
    if (data.length < period) return [];
    const k = 2 / (period + 1);
    let ema = [data[0]];
    for (let i = 1; i < data.length; i++) {
      ema.push(data[i] * k + ema[i - 1] * (1 - k));
    }
    return ema;
  },
  rsi: (data, period = 14) => {
    if (data.length < period + 1) return [];
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
      const diff = data[i] - data[i - 1];
      if (diff > 0) gains += diff; else losses -= diff;
    }
    let avgGain = gains / period;
    let avgLoss = losses / period;
    const rsi = [];
    for (let i = period + 1; i < data.length; i++) {
      const diff = data[i] - data[i - 1];
      avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
      const rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
      rsi.push(100 - (100 / (1 + rs)));
    }
    return rsi;
  },
  bollinger: (data, period = 20, mult = 2) => {
    if (data.length < period) return { upper: [], lower: [], mid: [] };
    const upper = [], lower = [], mid = [];
    for (let i = period - 1; i < data.length; i++) {
      const slice = data.slice(i - period + 1, i + 1);
      const mean = slice.reduce((a, b) => a + b, 0) / period;
      const variance = slice.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / period;
      const std = Math.sqrt(variance);
      mid.push(mean);
      upper.push(mean + mult * std);
      lower.push(mean - mult * std);
    }
    return { upper, lower, mid };
  },
  macd: (data, fast = 12, slow = 26, signal = 9) => {
    if (data.length < slow + signal) return { macd: [], signal: [], histogram: [] };
    const emaFast = TA.ema(data, fast);
    const emaSlow = TA.ema(data, slow);
    const macdLine = emaFast.map((v, i) => v - emaSlow[i]);
    const signalLine = TA.ema(macdLine.slice(slow - 1), signal);
    const histogram = macdLine.slice(slow - 1).map((v, i) => v - signalLine[i]);
    return { macd: macdLine.slice(slow - 1), signal: signalLine, histogram };
  }
};

// ==========================================
// MOTOR DE ANÁLISIS
// ==========================================
const AnalysisEngine = {
  emaCross: (candles) => {
    if (candles.length < 50) return { score: 0, direction: null, reason: 'Datos insuficientes' };
    const closes = candles.map(c => c.close);
    const ema20 = TA.ema(closes, 20);
    const ema50 = TA.ema(closes, 50);
    const lastEma20 = ema20[ema20.length - 1];
    const lastEma50 = ema50[ema50.length - 1];
    const prevEma20 = ema20[ema20.length - 2];
    const prevEma50 = ema50[ema50.length - 2];
    let score = 0, direction = null;
    if (prevEma20 <= prevEma50 && lastEma20 > lastEma50) { score = 85; direction = 'CALL'; }
    else if (prevEma20 >= prevEma50 && lastEma20 < lastEma50) { score = 85; direction = 'PUT'; }
    else if (lastEma20 > lastEma50) { score = 60; direction = 'CALL'; }
    else if (lastEma20 < lastEma50) { score = 60; direction = 'PUT'; }
    return { score, direction, reason: `EMA20: ${lastEma20.toFixed(2)}, EMA50: ${lastEma50.toFixed(2)}` };
  },
  rsiStrategy: (candles) => {
    if (candles.length < 50) return { score: 0, direction: null, reason: 'Datos insuficientes' };
    const closes = candles.map(c => c.close);
    const rsi = TA.rsi(closes, 14);
    const lastRsi = rsi[rsi.length - 1];
    let score = 0, direction = null;
    if (lastRsi < 30) { score = 90; direction = 'CALL'; }
    else if (lastRsi > 70) { score = 90; direction = 'PUT'; }
    else if (lastRsi < 40) { score = 65; direction = 'CALL'; }
    else if (lastRsi > 60) { score = 65; direction = 'PUT'; }
    else { score = 30; }
    return { score, direction, reason: `RSI: ${lastRsi.toFixed(1)}` };
  },
  bollingerStrategy: (candles) => {
    if (candles.length < 50) return { score: 0, direction: null, reason: 'Datos insuficientes' };
    const closes = candles.map(c => c.close);
    const bb = TA.bollinger(closes, 20, 2);
    const lastPrice = closes[closes.length - 1];
    const lastUpper = bb.upper[bb.upper.length - 1];
    const lastLower = bb.lower[bb.lower.length - 1];
    const lastMid = bb.mid[bb.mid.length - 1];
    let score = 0, direction = null;
    if (lastPrice <= lastLower) { score = 85; direction = 'CALL'; }
    else if (lastPrice >= lastUpper) { score = 85; direction = 'PUT'; }
    else if (lastPrice < lastMid) { score = 55; direction = 'CALL'; }
    else if (lastPrice > lastMid) { score = 55; direction = 'PUT'; }
    return { score, direction, reason: `Precio: ${lastPrice.toFixed(2)}, BB: ${lastLower.toFixed(2)}-${lastUpper.toFixed(2)}` };
  },
  macdStrategy: (candles) => {
    if (candles.length < 50) return { score: 0, direction: null, reason: 'Datos insuficientes' };
    const closes = candles.map(c => c.close);
    const macd = TA.macd(closes);
    const lastMacd = macd.macd[macd.macd.length - 1];
    const lastSignal = macd.signal[macd.signal.length - 1];
    const prevMacd = macd.macd[macd.macd.length - 2];
    const prevSignal = macd.signal[macd.signal.length - 2];
    let score = 0, direction = null;
    if (prevMacd <= prevSignal && lastMacd > lastSignal) { score = 80; direction = 'CALL'; }
    else if (prevMacd >= prevSignal && lastMacd < lastSignal) { score = 80; direction = 'PUT'; }
    else if (lastMacd > lastSignal) { score = 60; direction = 'CALL'; }
    else if (lastMacd < lastSignal) { score = 60; direction = 'PUT'; }
    return { score, direction, reason: `MACD: ${lastMacd.toFixed(2)}, Signal: ${lastSignal.toFixed(2)}` };
  },
  ensemble: (candles) => {
    const strategies = [
      AnalysisEngine.emaCross(candles),
      AnalysisEngine.rsiStrategy(candles),
      AnalysisEngine.bollingerStrategy(candles),
      AnalysisEngine.macdStrategy(candles)
    ];
    let callScore = 0, putScore = 0, totalScore = 0;
    strategies.forEach(s => {
      if (s.direction === 'CALL') callScore += s.score;
      else if (s.direction === 'PUT') putScore += s.score;
      if (s.score > 0) totalScore += s.score;
    });
    const avgScore = totalScore / strategies.length;
    let direction = null, finalScore = 0;
    if (callScore > putScore && callScore > 0) { direction = 'CALL'; finalScore = callScore / strategies.length; }
    else if (putScore > callScore && putScore > 0) { direction = 'PUT'; finalScore = putScore / strategies.length; }
    else { finalScore = avgScore; }
    return { score: Math.min(100, finalScore), direction, reason: `Ensemble: CALL=${callScore.toFixed(0)}, PUT=${putScore.toFixed(0)}`, details: strategies };
  },
  analyze: (candles, strategy = 'ensemble') => {
    switch (strategy) {
      case 'ema': return AnalysisEngine.emaCross(candles);
      case 'rsi': return AnalysisEngine.rsiStrategy(candles);
      case 'bollinger': return AnalysisEngine.bollingerStrategy(candles);
      case 'macd': return AnalysisEngine.macdStrategy(candles);
      default: return AnalysisEngine.ensemble(candles);
    }
  },
  calculateTemperature: (candles, analysis) => {
    if (!analysis || candles.length < 50) return 50;
    let temp = 50;
    if (analysis.score >= 75) temp = 80;
    else if (analysis.score >= 60) temp = 70;
    else if (analysis.score >= 50) temp = 60;
    else if (analysis.score >= 40) temp = 40;
    else if (analysis.score >= 25) temp = 30;
    else temp = 20;
    if (analysis.direction === 'CALL') temp += 10;
    else if (analysis.direction === 'PUT') temp -= 10;
    return Math.max(0, Math.min(100, temp));
  }
};

// ==========================================
// CARGAR CUENTAS VÍA REST API
// ==========================================
async function loadAccountsFromAPI() {
  try {
    log('📋 Cargando cuentas desde API REST...', 'info');
    const res = await fetch(`${DERIV_API_URL}/v3/account/list?app_id=${DERIV_APP_ID}`, {
      headers: { 'Authorization': `Bearer ${DERIV_PAT}` }
    });
    if (!res.ok) {
      log(`❌ Error HTTP ${res.status} al cargar cuentas`, 'error');
      return [];
    }
    const data = await res.json();
    if (data.error) {
      log(`❌ Error API: ${data.error.message}`, 'error');
      return [];
    }
    const accounts = (data.account_list || []).map(acc => ({
      id: acc.loginid,
      type: acc.account_type,
      currency: acc.currency,
      balance: parseFloat(acc.balance || 0),
      isCurrent: false
    }));
    log(`✅ ${accounts.length} cuentas cargadas`, 'success');
    return accounts;
  } catch (error) {
    log(`❌ Error cargando cuentas: ${error.message}`, 'error');
    return [];
  }
}

// ==========================================
// CONEXIÓN A DERIV (CORREGIDA)
// ==========================================
async function connectToDeriv() {
  if (state.derivWs) {
    if (state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.close();
    }
    state.derivWs = null;
  }
  if (state.heartbeatInterval) {
    clearInterval(state.heartbeatInterval);
    state.heartbeatInterval = null;
  }
  
  state.isConnected = false;
  state.isAuthorized = false;
  state.reconnectCount = 0;
  broadcastState();
  
  log('🔗 Conectando a Deriv...', 'info');
  
  try {
    state.derivWs = new WebSocket(DERIV_WS_URL, {
      headers: {
        'Origin': 'https://app.deriv.com',
        'User-Agent': 'DerivProTrader/2.0'
      },
      rejectUnauthorized: false
    });
    
    const connectionTimeout = setTimeout(() => {
      if (state.derivWs && state.derivWs.readyState !== WebSocket.OPEN) {
        log('⏱️ Timeout de conexión (10s)', 'error');
        state.derivWs.close();
      }
    }, 10000);
    
    state.derivWs.on('open', () => {
      clearTimeout(connectionTimeout);
      log('🟢 WebSocket abierto con Deriv', 'success');
      state.isConnected = true;
      state.reconnectCount = 0;
      broadcastState();
      
      state.derivWs.send(JSON.stringify({ authorize: DERIV_PAT }));
      log('📤 Token de autorización enviado', 'info');
    });
    
    state.derivWs.on('message', (rawData) => {
      try {
        const data = JSON.parse(rawData.toString());
        handleDerivMessage(data);
      } catch (err) {
        log(`❌ Error parseando mensaje: ${err.message}`, 'error');
      }
    });
    
    state.derivWs.on('close', (event) => {
      clearTimeout(connectionTimeout);
      state.isConnected = false;
      state.isAuthorized = false;
      log(`🔴 WebSocket cerrado: código ${event.code || 'N/A'} | razón: ${event.reason || 'N/A'}`, 'warning');
      broadcastState();
      
      state.reconnectCount++;
      if (state.reconnectCount <= 5) {
        const delay = Math.min(5000 * Math.pow(1.5, state.reconnectCount - 1), 30000);
        log(`⏳ Reconexión en ${delay/1000}s (intento #${state.reconnectCount}/5)`, 'warning');
        setTimeout(() => connectToDeriv(), delay);
      } else {
        addAlert('Máximo de reconexiones alcanzado (5). Verifica tu conexión o token.', 'error');
        log('❌ Máximo de reconexiones alcanzado', 'error');
      }
    });
    
    state.derivWs.on('error', (err) => {
      clearTimeout(connectionTimeout);
      log(`❌ Error WebSocket: ${err.message}`, 'error');
      
      if (err.message && err.message.includes('520')) {
        log('⚠️ Error 520 de Cloudflare detectado. Esperando 15s...', 'warning');
        setTimeout(() => {
          if (state.reconnectCount < 3) connectToDeriv();
        }, 15000);
      }
    });
    
    state.heartbeatInterval = setInterval(() => {
      if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
        state.derivWs.send(JSON.stringify({ ping: 1 }));
      }
    }, 20000);
    
  } catch (error) {
    log(`❌ Error conectando: ${error.message}`, 'error');
    addAlert(`Error de conexión: ${error.message}`, 'error');
  }
}

function handleDerivMessage(data) {
  if (data.msg_type === 'ping') {
    if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.send(JSON.stringify({ pong: 1 }));
    }
    return;
  }
  
  if (data.msg_type === 'authorize') {
    if (data.error) {
      log(`❌ Error de autorización: ${data.error.message}`, 'error');
      addAlert(`Error de autorización: ${data.error.message}`, 'error');
      state.isAuthorized = false;
      broadcastState();
      return;
    }
    
    state.isAuthorized = true;
    state.balance = parseFloat(data.authorize.balance);
    state.currency = data.authorize.currency;
    state.currentAccountId = data.authorize.loginid;
    state.currentAccountType = data.authorize.account_type;
    
    log(`✅ Autorizado: ${state.currentAccountId} | Saldo: ${state.balance} ${state.currency}`, 'success');
    
    state.accounts.forEach(acc => {
      acc.isCurrent = (acc.id === state.currentAccountId);
    });
    
    state.derivWs.send(JSON.stringify({ balance: 1, subscribe: 1 }));
    requestCandles();
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'balance') {
    state.balance = parseFloat(data.balance.balance);
    state.currency = data.balance.currency;
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'subscription') {
    state.subscriptionId = data.subscription?.id;
    return;
  }
  
  if (data.msg_type === 'candles' && Array.isArray(data.candles)) {
    state.candles = data.candles.map(c => ({
      time: c.epoch,
      open: parseFloat(c.open),
      high: parseFloat(c.high),
      low: parseFloat(c.low),
      close: parseFloat(c.close)
    }));
    if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    log(`📊 ${state.candles.length} velas recibidas`, 'success');
    updateChartData();
    performAnalysis();
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'ohlc') {
    const ohlc = data.ohlc;
    const candle = {
      time: parseInt(ohlc.open_time),
      open: parseFloat(ohlc.open),
      high: parseFloat(ohlc.high),
      low: parseFloat(ohlc.low),
      close: parseFloat(ohlc.close)
    };
    const lastCandle = state.candles[state.candles.length - 1];
    if (lastCandle && lastCandle.time === candle.time) {
      state.candles[state.candles.length - 1] = candle;
    } else {
      state.candles.push(candle);
      if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    }
    updateChartData();
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'proposal') {
    if (data.error) {
      log(`❌ Error propuesta: ${data.error.message}`, 'error');
      addAlert(`Error en propuesta: ${data.error.message}`, 'error');
      const pendingTrade = state.activeTrades.find(t => t.status === 'pending');
      if (pendingTrade) {
        pendingTrade.status = 'failed';
        pendingTrade.error = data.error.message;
        broadcastState();
      }
      return;
    }
    log(`✅ Propuesta recibida: ${data.proposal.id}`, 'success');
    const pendingTrade = state.activeTrades.find(t => t.status === 'pending');
    if (pendingTrade && state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.send(JSON.stringify({ buy: data.proposal.id, price: data.proposal.ask_price }));
      pendingTrade.proposalId = data.proposal.id;
    }
    return;
  }
  
  if (data.msg_type === 'buy') {
    if (data.error) {
      log(`❌ Error compra: ${data.error.message}`, 'error');
      addAlert(`Error en compra: ${data.error.message}`, 'error');
      return;
    }
    const contractId = data.buy.contract_id;
    const buyPrice = parseFloat(data.buy.buy_price);
    log(`💼 Compra exitosa: ${contractId} | $${buyPrice}`, 'success');
    const pendingTrade = state.activeTrades.find(t => t.status === 'pending');
    if (pendingTrade) {
      pendingTrade.contractId = contractId;
      pendingTrade.buyPrice = buyPrice;
      pendingTrade.status = 'active';
      pendingTrade.startTime = Date.now();
    }
    if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.send(JSON.stringify({ proposal_open_contract: 1, contract_id: contractId, subscribe: 1 }));
    }
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'sell') {
    if (data.error) {
      log(`❌ Error venta: ${data.error.message}`, 'error');
      addAlert(`Error al cerrar: ${data.error.message}`, 'error');
      return;
    }
    const soldFor = parseFloat(data.sell.sold_for);
    const contractId = data.sell.contract_id;
    log(`✅ Trade cerrado manualmente: ${contractId} | $${soldFor}`, 'success');
    const trade = state.activeTrades.find(t => t.contractId === contractId);
    if (trade) {
      trade.status = 'closed';
      trade.soldFor = soldFor;
      trade.profit = soldFor - trade.buyPrice;
      trade.endTime = Date.now();
      trade.isWin = trade.profit > 0;
      state.tradeHistory.push(trade);
      state.activeTrades = state.activeTrades.filter(t => t.contractId !== contractId);
    }
    broadcastState();
    return;
  }
  
  if (data.msg_type === 'proposal_open_contract') {
    const contract = data.proposal_open_contract;
    const contractId = contract.contract_id;
    if (contract.is_sold) {
      const profit = parseFloat(contract.profit);
      const isWin = profit > 0;
      const trade = state.activeTrades.find(t => t.contractId === contractId);
      if (trade) {
        trade.status = 'closed';
        trade.profit = profit;
        trade.endTime = Date.now();
        trade.isWin = isWin;
        state.tradeHistory.push(trade);
        state.activeTrades = state.activeTrades.filter(t => t.contractId !== contractId);
        log(`${isWin ? '✅' : '❌'} Trade cerrado: $${profit.toFixed(2)}`, isWin ? 'success' : 'warning');
        if (!isWin) addAlert(`Trade perdido: -$${Math.abs(profit).toFixed(2)}`, 'warning');
        else addAlert(`Trade ganado: +$${profit.toFixed(2)}`, 'success');
      }
      broadcastState();
    } else {
      const trade = state.activeTrades.find(t => t.contractId === contractId);
      if (trade) {
        trade.currentProfit = parseFloat(contract.profit);
        trade.currentPrice = parseFloat(contract.current_spot || 0);
      }
    }
    return;
  }
}

function requestCandles() {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    log('⚠️ No se pueden pedir velas: no hay conexión', 'warning');
    return;
  }
  if (!state.isAuthorized) {
    log('⚠️ No se pueden pedir velas: no autorizado', 'warning');
    return;
  }
  if (state.subscriptionId) {
    state.derivWs.send(JSON.stringify({ forget: state.subscriptionId }));
    state.subscriptionId = null;
  }
  state.candles = [];
  state.chartData = { labels: [], prices: [], ema20: [], ema50: [], rsi: [], bbUpper: [], bbLower: [], bbMid: [] };
  state.lastAnalysis = null;
  
  state.derivWs.send(JSON.stringify({
    ticks_history: state.config.symbol,
    adjust_start_time: 1,
    count: 100,
    end: 'latest',
    style: 'candles',
    granularity: state.config.granularity,
    subscribe: 1
  }));
  log(`📡 Solicitando velas: ${state.config.symbol} (${state.config.granularity}s)`, 'info');
}

// ==========================================
// ACTUALIZACIÓN DE DATOS
// ==========================================
function updateChartData() {
  if (state.candles.length === 0) return;
  const closes = state.candles.map(c => c.close);
  const ema20 = TA.ema(closes, 20);
  const ema50 = TA.ema(closes, 50);
  const rsi = TA.rsi(closes, 14);
  const bb = TA.bollinger(closes, 20, 2);
  const granularity = state.config.granularity;
  const timeFormat = granularity < 60 
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit' }
    : { hour: '2-digit', minute: '2-digit' };
  state.chartData.labels = state.candles.map(c => new Date(c.time * 1000).toLocaleTimeString('es-ES', timeFormat));
  state.chartData.prices = closes;
  state.chartData.ema20 = ema20;
  state.chartData.ema50 = ema50;
  state.chartData.rsi = rsi;
  state.chartData.bbUpper = bb.upper;
  state.chartData.bbLower = bb.lower;
  state.chartData.bbMid = bb.mid;
}

function performAnalysis() {
  if (state.candles.length < 50) return;
  state.analysisCount++;
  state.lastAnalysisTime = Date.now();
  state.isAnalyzing = true;
  const analysis = AnalysisEngine.analyze(state.candles, state.config.strategy);
  state.lastAnalysis = analysis;
  const temperature = AnalysisEngine.calculateTemperature(state.candles, analysis);
  state.marketTemperature = temperature;
  state.temperatureHistory.push(temperature);
  if (state.temperatureHistory.length > 50) state.temperatureHistory.shift();
  
  if (state.lastAnalysis && state.candles.length >= 2) {
    const currentPrice = state.candles[state.candles.length - 1].close;
    const prevPrice = state.candles[state.candles.length - 2].close;
    const priceMovedUp = currentPrice > prevPrice;
    const prevDirection = analysis.direction;
    if (prevDirection) {
      const predictionCorrect = (prevDirection === 'CALL' && priceMovedUp) || (prevDirection === 'PUT' && !priceMovedUp);
      if (!predictionCorrect && analysis.score >= state.config.threshold) {
        addAlert(`⚠️ Predicción ${prevDirection} no se cumplió`, 'warning');
      }
    }
  }
  state.isAnalyzing = false;
  broadcastState();
}

// ==========================================
// TRADING
// ==========================================
function executeTrade(direction) {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    addAlert('No hay conexión con Deriv', 'error');
    return false;
  }
  if (!state.isAuthorized) {
    addAlert('No autorizado en Deriv', 'error');
    return false;
  }
  const stake = round2(state.config.stake);
  if (stake < 0.35) { addAlert('Stake mínimo es $0.35', 'error'); return false; }
  if (stake > state.balance) { addAlert('Saldo insuficiente', 'error'); return false; }
  state.tradeCounter++;
  const trade = {
    id: state.tradeCounter,
    direction,
    stake,
    symbol: state.config.symbol,
    granularity: state.config.granularity,
    duration: state.config.duration,
    durationUnit: state.config.durationUnit,
    status: 'pending',
    startTime: Date.now(),
    contractId: null,
    buyPrice: null,
    currentProfit: 0,
    profit: 0,
    isWin: null
  };
  state.activeTrades.unshift(trade);
  const proposal = {
    proposal: 1,
    amount: stake,
    basis: 'stake',
    contract_type: direction,
    currency: state.currency,
    duration: state.config.duration,
    duration_unit: state.config.durationUnit,
    underlying_symbol: state.config.symbol
  };
  log(`📤 Enviando propuesta: ${direction} $${stake} ${state.config.duration}${state.config.durationUnit}`, 'info');
  state.derivWs.send(JSON.stringify(proposal));
  broadcastState();
  return true;
}

function closeTrade(contractId) {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    addAlert('No hay conexión con Deriv', 'error');
    return false;
  }
  const trade = state.activeTrades.find(t => t.contractId === contractId);
  if (!trade) { addAlert('Trade no encontrado', 'error'); return false; }
  if (trade.status !== 'active') { addAlert('Trade no está activo', 'warning'); return false; }
  log(`🔒 Cerrando trade: ${contractId}`, 'info');
  state.derivWs.send(JSON.stringify({ sell: contractId, price: 0 }));
  broadcastState();
  return true;
}

// ==========================================
// SERVIDOR HTTP
// ==========================================
const server = http.createServer(async (req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(generateHTML());
  } else if (req.url === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(getPublicState()));
  } else if (req.url === '/api/connect') {
    await connectToDeriv();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } else if (req.url === '/api/disconnect') {
    if (state.derivWs) state.derivWs.close();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  } else if (req.url === '/api/accounts') {
    const accounts = await loadAccountsFromAPI();
    state.accounts = accounts;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, accounts }));
  } else if (req.url === '/api/test-connection') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const testWs = new WebSocket(DERIV_WS_URL, {
      headers: { 'Origin': 'https://app.deriv.com', 'User-Agent': 'DerivProTrader/2.0' },
      rejectUnauthorized: false
    });
    const timeout = setTimeout(() => {
      testWs.close();
      res.end(JSON.stringify({ success: false, error: 'Timeout - No se pudo conectar en 10s', url: DERIV_WS_URL }));
    }, 10000);
    testWs.on('open', () => {
      clearTimeout(timeout);
      testWs.close();
      res.end(JSON.stringify({ success: true, message: 'Conexión WebSocket exitosa', url: DERIV_WS_URL }));
    });
    testWs.on('error', (err) => {
      clearTimeout(timeout);
      res.end(JSON.stringify({ success: false, error: err.message, url: DERIV_WS_URL }));
    });
    return;
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocket.Server({ server });

server.listen(PORT, async () => {
  log(`🚀 Servidor iniciado en puerto ${PORT}`, 'success');
  log(`🌐 Panel: http://localhost:${PORT}/`, 'info');
  state.accounts = await loadAccountsFromAPI();
});

// ==========================================
// WEBSOCKET (Cliente UI)
// ==========================================
wss.on('connection', (ws) => {
  log('📱 Cliente UI conectado', 'info');
  ws.send(JSON.stringify({ type: 'state', state: getPublicState() }));
  
  ws.on('message', (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      handleClientMessage(data);
    } catch (err) {
      log(`❌ Error procesando mensaje: ${err.message}`, 'error');
    }
  });
  
  ws.on('close', () => log('📱 Cliente UI desconectado', 'info'));
});

function handleClientMessage(data) {
  switch (data.type) {
    case 'connect_deriv':
      connectToDeriv();
      break;
    case 'disconnect_deriv':
      if (state.derivWs) state.derivWs.close();
      break;
    case 'update_config':
      const oldSymbol = state.config.symbol;
      const oldGranularity = state.config.granularity;
      state.config = { ...state.config, ...data.config };
      log(`⚙️ Configuración actualizada`, 'info');
      if (state.config.symbol !== oldSymbol || state.config.granularity !== oldGranularity) {
        if (state.isAuthorized) requestCandles();
      }
      broadcastState();
      break;
    case 'trade':
      executeTrade(data.direction);
      break;
    case 'close_trade':
      closeTrade(data.contractId);
      break;
    case 'start_analysis':
      if (state.analysisInterval) clearInterval(state.analysisInterval);
      state.analysisInterval = setInterval(performAnalysis, 5000);
      log('🤖 Análisis automático iniciado (cada 5s)', 'info');
      break;
    case 'stop_analysis':
      if (state.analysisInterval) {
        clearInterval(state.analysisInterval);
        state.analysisInterval = null;
        log('🛑 Análisis automático detenido', 'info');
      }
      break;
  }
}

function getPublicState() {
  return {
    isConnected: state.isConnected,
    isAuthorized: state.isAuthorized,
    currentAccountId: state.currentAccountId,
    currentAccountType: state.currentAccountType,
    accounts: state.accounts,
    availableSymbols: state.availableSymbols,
    balance: state.balance,
    currency: state.currency,
    config: state.config,
    chartData: state.chartData,
    marketTemperature: state.marketTemperature,
    temperatureHistory: state.temperatureHistory,
    lastAnalysis: state.lastAnalysis,
    analysisCount: state.analysisCount,
    lastAnalysisTime: state.lastAnalysisTime,
    isAnalyzing: state.isAnalyzing,
    activeTrades: state.activeTrades,
    tradeHistory: state.tradeHistory.slice(-20),
    alerts: state.alerts.slice(0, 20),
    logs: state.logs.slice(0, 50),
    candlesCount: state.candles.length,
    reconnectCount: state.reconnectCount
  };
}

function broadcastState() {
  const stateData = JSON.stringify({ type: 'state', state: getPublicState() });
  wss.clients.forEach(ws => {
    if (ws.readyState === WebSocket.OPEN) ws.send(stateData);
  });
}

// ==========================================
// HTML
// ==========================================
function generateHTML() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Deriv Pro Trader v2.0</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<style>
  :root {
    --bg: #0a0e1a; --card: #151b2d; --border: #2a3449;
    --text: #e4e7eb; --text-dim: #8b949e;
    --green: #00d084; --red: #ff4757; --blue: #3b82f6;
    --yellow: #fbbf24; --purple: #a855f7; --orange: #f97316;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', system-ui, sans-serif; }
  body { background: var(--bg); color: var(--text); padding: 20px; min-height: 100vh; }
  .container { max-width: 1800px; margin: 0 auto; }
  .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; padding: 15px 20px; background: var(--card); border: 1px solid var(--border); border-radius: 8px; }
  .header h1 { font-size: 20px; color: var(--blue); }
  .connection-status { display: flex; align-items: center; gap: 10px; font-size: 14px; }
  .status-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--red); }
  .status-dot.connected { background: var(--green); animation: pulse 2s infinite; }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  .grid { display: grid; grid-template-columns: 320px 1fr 320px; gap: 20px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 20px; margin-bottom: 20px; }
  .card h3 { color: var(--blue); font-size: 14px; margin-bottom: 15px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
  .form-group { margin-bottom: 12px; }
  .form-group label { display: block; color: var(--text-dim); font-size: 11px; margin-bottom: 5px; text-transform: uppercase; }
  select, input { width: 100%; background: var(--bg); color: var(--text); border: 1px solid var(--border); padding: 8px 12px; border-radius: 4px; font-size: 13px; }
  select:focus, input:focus { outline: none; border-color: var(--blue); }
  .btn { width: 100%; padding: 12px; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 14px; transition: all 0.2s; margin-top: 8px; }
  .btn-primary { background: var(--green); color: white; }
  .btn-primary:hover:not(:disabled) { background: #00b873; }
  .btn-danger { background: var(--red); color: white; }
  .btn-danger:hover:not(:disabled) { background: #e63e4d; }
  .btn-secondary { background: var(--blue); color: white; }
  .btn-secondary:hover:not(:disabled) { background: #2563eb; }
  .btn:disabled { background: var(--border); color: var(--text-dim); cursor: not-allowed; }
  .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .account-list { max-height: 200px; overflow-y: auto; }
  .account-item { padding: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; margin-bottom: 8px; cursor: pointer; transition: all 0.2s; }
  .account-item:hover { border-color: var(--blue); }
  .account-item.active { border-color: var(--green); background: rgba(0, 208, 132, 0.1); }
  .account-item .id { font-weight: bold; font-size: 13px; }
  .account-item .info { font-size: 11px; color: var(--text-dim); margin-top: 3px; }
  .symbol-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; max-height: 250px; overflow-y: auto; }
  .symbol-item { padding: 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; cursor: pointer; text-align: center; transition: all 0.2s; }
  .symbol-item:hover { border-color: var(--blue); }
  .symbol-item.active { border-color: var(--green); background: rgba(0, 208, 132, 0.1); }
  .symbol-item .name { font-size: 11px; font-weight: bold; }
  .symbol-item .id { font-size: 10px; color: var(--text-dim); margin-top: 3px; }
  .chart-container { position: relative; height: 400px; margin-bottom: 20px; }
  .temperature-gauge { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; padding: 20px; text-align: center; margin-bottom: 20px; }
  .temperature-value { font-size: 48px; font-weight: bold; margin: 10px 0; }
  .temperature-bar { height: 8px; background: var(--border); border-radius: 4px; overflow: hidden; margin: 15px 0; }
  .temperature-fill { height: 100%; transition: width 0.5s, background 0.5s; border-radius: 4px; }
  .temperature-label { font-size: 12px; color: var(--text-dim); }
  .analysis-panel { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 15px; margin-bottom: 15px; }
  .analysis-score { font-size: 32px; font-weight: bold; text-align: center; margin: 10px 0; }
  .analysis-direction { text-align: center; font-size: 18px; font-weight: bold; margin: 10px 0; }
  .stats-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .stat-item { background: var(--bg); padding: 12px; border-radius: 6px; }
  .stat-label { font-size: 10px; color: var(--text-dim); text-transform: uppercase; }
  .stat-value { font-size: 18px; font-weight: bold; margin-top: 5px; }
  .stat-value.positive { color: var(--green); }
  .stat-value.negative { color: var(--red); }
  .trade-list { max-height: 300px; overflow-y: auto; }
  .trade-item { padding: 12px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; margin-bottom: 8px; }
  .trade-item.active { border-left: 3px solid var(--yellow); }
  .trade-item.win { border-left: 3px solid var(--green); }
  .trade-item.loss { border-left: 3px solid var(--red); }
  .trade-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
  .trade-direction { font-weight: bold; font-size: 14px; }
  .trade-direction.call { color: var(--green); }
  .trade-direction.put { color: var(--red); }
  .trade-status { font-size: 11px; padding: 3px 8px; border-radius: 3px; background: var(--border); }
  .trade-details { font-size: 11px; color: var(--text-dim); }
  .trade-profit { font-size: 14px; font-weight: bold; margin-top: 8px; }
  .alert-list { max-height: 200px; overflow-y: auto; }
  .alert-item { padding: 10px; background: var(--bg); border-left: 3px solid var(--yellow); border-radius: 4px; margin-bottom: 8px; font-size: 12px; }
  .alert-item.error { border-left-color: var(--red); }
  .alert-item.success { border-left-color: var(--green); }
  .log-container { max-height: 200px; overflow-y: auto; background: var(--bg); padding: 10px; border-radius: 4px; font-family: 'Courier New', monospace; font-size: 11px; }
  .log-entry { padding: 3px 0; border-bottom: 1px solid var(--border); }
  .log-entry.info { color: var(--blue); }
  .log-entry.success { color: var(--green); }
  .log-entry.error { color: var(--red); }
  .log-entry.warning { color: var(--yellow); }
  .log-entry.alert { color: var(--orange); font-weight: bold; }
  .indicators-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 11px; }
  .indicator-item { background: var(--bg); padding: 8px; border-radius: 4px; }
  .indicator-label { color: var(--text-dim); font-size: 10px; }
  .indicator-value { font-weight: bold; margin-top: 3px; }
  .balance-display { font-size: 24px; font-weight: bold; color: var(--green); text-align: center; margin: 10px 0; }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <h1>🚀 Deriv Pro Trader v2.0</h1>
    <div class="connection-status">
      <div class="status-dot" id="statusDot"></div>
      <span id="statusText">Desconectado de Deriv</span>
    </div>
  </div>
  <div class="grid">
    <div>
      <div class="card">
        <h3>💼 Cuentas</h3>
        <div id="accountList" class="account-list">
          <div style="text-align: center; color: var(--text-dim); padding: 20px;">Cargando cuentas...</div>
        </div>
        <button class="btn btn-primary" id="btnConnect" onclick="connectToDerivFromUI()">🔌 Conectar a Deriv</button>
      </div>
      <div class="card">
        <h3>📊 Comercios Disponibles</h3>
        <div id="symbolGrid" class="symbol-grid"></div>
      </div>
      <div class="card">
        <h3>⚙️ Configuración</h3>
        <div class="form-group">
          <label>Estrategia</label>
          <select id="strategy" onchange="updateConfig()">
            <option value="ensemble">🤖 Ensemble IA (Recomendado)</option>
            <option value="ema">📈 Cruce de EMAs</option>
            <option value="rsi">📊 RSI</option>
            <option value="bollinger">📉 Bandas de Bollinger</option>
            <option value="macd">📈 MACD</option>
          </select>
        </div>
        <div class="form-group">
          <label>Granularidad</label>
          <select id="granularity" onchange="updateConfig()">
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
            </optgroup>
          </select>
        </div>
        <div class="form-group">
          <label>Duración del Trade</label>
          <div style="display: grid; grid-template-columns: 2fr 1fr; gap: 8px;">
            <input type="number" id="duration" value="5" min="1" max="30" onchange="updateConfig()">
            <select id="durationUnit" onchange="updateConfig()">
              <option value="t">Ticks</option>
              <option value="m">Minutos</option>
            </select>
          </div>
        </div>
        <div class="form-group">
          <label>Umbral de Señal</label>
          <input type="number" id="threshold" value="60" min="30" max="90" step="5" onchange="updateConfig()">
        </div>
        <div class="form-group">
          <label>Stake por Operación ($)</label>
          <input type="number" id="stake" value="0.35" min="0.35" step="0.01" onchange="updateConfig()">
        </div>
      </div>
    </div>
    <div>
      <div class="card">
        <h3>📈 Gráfico - <span id="chartSymbol">R_75</span> (<span id="chartGranularity">60s</span>)</h3>
        <div class="chart-container"><canvas id="mainChart"></canvas></div>
      </div>
      <div class="card">
        <h3>🌡️ Temperatura del Mercado</h3>
        <div class="temperature-gauge">
          <div class="temperature-label">Condiciones del Mercado</div>
          <div class="temperature-value" id="temperatureValue">--°</div>
          <div class="temperature-bar"><div class="temperature-fill" id="temperatureFill" style="width: 0%;"></div></div>
          <div class="temperature-label" id="temperatureLabel">Esperando datos...</div>
        </div>
      </div>
      <div class="card">
        <h3>🎯 Análisis en Tiempo Real</h3>
        <div class="analysis-panel">
          <div class="analysis-score" id="analysisScore">--</div>
          <div class="analysis-direction" id="analysisDirection">Esperando datos...</div>
          <div style="font-size: 12px; color: var(--text-dim); text-align: center;" id="analysisReason">---</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-primary" onclick="executeTrade('CALL')" id="btnCall">▲ CALL</button>
          <button class="btn btn-danger" onclick="executeTrade('PUT')" id="btnPut">▼ PUT</button>
        </div>
      </div>
      <div class="card">
        <h3>💼 Operaciones Activas (<span id="activeTradesCount">0</span>)</h3>
        <div id="activeTradesList" class="trade-list">
          <div style="text-align: center; color: var(--text-dim); padding: 20px;">Sin operaciones activas</div>
        </div>
      </div>
    </div>
    <div>
      <div class="card">
        <h3>💰 Balance</h3>
        <div class="balance-display" id="balanceDisplay">$0.00</div>
        <div style="text-align: center; font-size: 12px; color: var(--text-dim);" id="accountInfo">---</div>
      </div>
      <div class="card">
        <h3>📊 Estadísticas</h3>
        <div class="stats-grid">
          <div class="stat-item"><div class="stat-label">Trades Activos</div><div class="stat-value" id="statActiveTrades">0</div></div>
          <div class="stat-item"><div class="stat-label">Trades Totales</div><div class="stat-value" id="statTotalTrades">0</div></div>
          <div class="stat-item"><div class="stat-label">Ganados</div><div class="stat-value positive" id="statWins">0</div></div>
          <div class="stat-item"><div class="stat-label">Perdidos</div><div class="stat-value negative" id="statLosses">0</div></div>
          <div class="stat-item"><div class="stat-label">Win Rate</div><div class="stat-value" id="statWinRate">0%</div></div>
          <div class="stat-item"><div class="stat-label">Análisis</div><div class="stat-value" id="statAnalysis">0</div></div>
        </div>
      </div>
      <div class="card">
        <h3>📈 Indicadores</h3>
        <div class="indicators-grid">
          <div class="indicator-item"><div class="indicator-label">EMA 20</div><div class="indicator-value" id="indEma20">---</div></div>
          <div class="indicator-item"><div class="indicator-label">EMA 50</div><div class="indicator-value" id="indEma50">---</div></div>
          <div class="indicator-item"><div class="indicator-label">RSI</div><div class="indicator-value" id="indRsi">---</div></div>
          <div class="indicator-item"><div class="indicator-label">BB Superior</div><div class="indicator-value" id="indBbUpper">---</div></div>
          <div class="indicator-item"><div class="indicator-label">BB Inferior</div><div class="indicator-value" id="indBbLower">---</div></div>
          <div class="indicator-item"><div class="indicator-label">Precio</div><div class="indicator-value" id="indPrice">---</div></div>
        </div>
      </div>
      <div class="card">
        <h3>🚨 Alertas</h3>
        <div id="alertList" class="alert-list">
          <div style="text-align: center; color: var(--text-dim); padding: 20px;">Sin alertas</div>
        </div>
      </div>
      <div class="card">
        <h3>📝 Logs</h3>
        <div id="logContainer" class="log-container"></div>
      </div>
    </div>
  </div>
</div>

<script>
const WS_URL = window.location.origin.replace('http', 'ws');
let ws = null;
let chart = null;
let currentState = null;
let serverConnected = false;

function connectToServer() {
  if (ws && ws.readyState === WebSocket.OPEN) return;
  log('Conectando al servidor...', 'info');
  ws = new WebSocket(WS_URL);
  ws.onopen = () => {
    log('✅ Conectado al servidor', 'success');
    serverConnected = true;
  };
  ws.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data.type === 'state') {
        currentState = data.state;
        updateUI(data.state);
      }
    } catch (err) { log('Error: ' + err.message, 'error'); }
  };
  ws.onclose = () => {
    log('🔌 Desconectado del servidor', 'warning');
    serverConnected = false;
    setTimeout(connectToServer, 3000);
  };
  ws.onerror = () => log('❌ Error de conexión al servidor', 'error');
}

function sendToServer(data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  } else {
    log('⚠️ No hay conexión con el servidor', 'warning');
  }
}

function connectToDerivFromUI() {
  if (!serverConnected) {
    log('⚠️ Primero conecta al servidor', 'warning');
    return;
  }
  log('🔌 Conectando a Deriv...', 'info');
  sendToServer({ type: 'connect_deriv' });
}

function updateUI(state) {
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const btnConnect = document.getElementById('btnConnect');
  
  if (state.isConnected && state.isAuthorized) {
    statusDot.className = 'status-dot connected';
    statusDot.style.background = '';
    statusText.textContent = 'Conectado a Deriv';
    btnConnect.textContent = '✅ Conectado a Deriv';
    btnConnect.disabled = true;
  } else if (state.isConnected) {
    statusDot.className = 'status-dot';
    statusDot.style.background = 'var(--yellow)';
    statusText.textContent = 'Conectando a Deriv...';
    btnConnect.textContent = '⏳ Conectando...';
    btnConnect.disabled = true;
  } else {
    statusDot.className = 'status-dot';
    statusDot.style.background = 'var(--red)';
    statusText.textContent = 'Desconectado de Deriv';
    btnConnect.textContent = '🔌 Conectar a Deriv';
    btnConnect.disabled = false;
  }
  
  updateAccountList(state.accounts, state.currentAccountId);
  updateSymbolGrid(state.availableSymbols, state.config.symbol);
  
  document.getElementById('balanceDisplay').textContent = '$' + state.balance.toFixed(2);
  document.getElementById('accountInfo').textContent = state.currentAccountId 
    ? state.currentAccountId + ' (' + (state.currentAccountType || '') + ')' 
    : '---';
  
  document.getElementById('chartSymbol').textContent = state.config.symbol;
  document.getElementById('chartGranularity').textContent = state.config.granularity + 's';
  
  updateTemperature(state.marketTemperature, state.candlesCount);
  
  if (state.lastAnalysis) {
    document.getElementById('analysisScore').textContent = state.lastAnalysis.score.toFixed(1);
    document.getElementById('analysisDirection').textContent = state.lastAnalysis.direction || 'Sin dirección';
    document.getElementById('analysisReason').textContent = state.lastAnalysis.reason;
    const scoreEl = document.getElementById('analysisScore');
    if (state.lastAnalysis.score >= 75) scoreEl.style.color = 'var(--green)';
    else if (state.lastAnalysis.score >= 50) scoreEl.style.color = 'var(--yellow)';
    else scoreEl.style.color = 'var(--red)';
    const dirEl = document.getElementById('analysisDirection');
    if (state.lastAnalysis.direction === 'CALL') dirEl.style.color = 'var(--green)';
    else if (state.lastAnalysis.direction === 'PUT') dirEl.style.color = 'var(--red)';
    else dirEl.style.color = 'var(--text-dim)';
  } else {
    document.getElementById('analysisScore').textContent = '--';
    document.getElementById('analysisDirection').textContent = state.candlesCount >= 50 ? 'Analizando...' : 'Esperando ' + (50 - state.candlesCount) + ' velas...';
  }
  
  if (state.chartData.prices.length > 0) {
    const lastPrice = state.chartData.prices[state.chartData.prices.length - 1];
    document.getElementById('indPrice').textContent = lastPrice.toFixed(2);
    if (state.chartData.ema20.length > 0) document.getElementById('indEma20').textContent = state.chartData.ema20[state.chartData.ema20.length - 1].toFixed(2);
    if (state.chartData.ema50.length > 0) document.getElementById('indEma50').textContent = state.chartData.ema50[state.chartData.ema50.length - 1].toFixed(2);
    if (state.chartData.rsi.length > 0) document.getElementById('indRsi').textContent = state.chartData.rsi[state.chartData.rsi.length - 1].toFixed(1);
    if (state.chartData.bbUpper.length > 0) {
      document.getElementById('indBbUpper').textContent = state.chartData.bbUpper[state.chartData.bbUpper.length - 1].toFixed(2);
      document.getElementById('indBbLower').textContent = state.chartData.bbLower[state.chartData.bbLower.length - 1].toFixed(2);
    }
  }
  
  document.getElementById('statActiveTrades').textContent = state.activeTrades.length;
  document.getElementById('statTotalTrades').textContent = state.tradeHistory.length;
  const wins = state.tradeHistory.filter(t => t.isWin).length;
  const losses = state.tradeHistory.filter(t => t.isWin === false).length;
  document.getElementById('statWins').textContent = wins;
  document.getElementById('statLosses').textContent = losses;
  const winRate = state.tradeHistory.length > 0 ? ((wins / state.tradeHistory.length) * 100).toFixed(0) : 0;
  document.getElementById('statWinRate').textContent = winRate + '%';
  document.getElementById('statAnalysis').textContent = state.analysisCount;
  
  updateActiveTrades(state.activeTrades);
  updateAlerts(state.alerts);
  updateLogs(state.logs);
  updateChart(state.chartData);
}

function updateAccountList(accounts, currentId) {
  const container = document.getElementById('accountList');
  if (!accounts || accounts.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-dim); padding: 20px;">Sin cuentas disponibles</div>';
    return;
  }
  container.innerHTML = accounts.map(acc => 
    '<div class="account-item ' + (acc.id === currentId ? 'active' : '') + '">' +
      '<div class="id">' + acc.id + (acc.isCurrent ? ' ✓' : '') + '</div>' +
      '<div class="info">' + acc.type.toUpperCase() + ' | ' + acc.currency + ' | $' + acc.balance.toFixed(2) + '</div>' +
    '</div>'
  ).join('');
}

function updateSymbolGrid(symbols, currentSymbol) {
  const container = document.getElementById('symbolGrid');
  container.innerHTML = symbols.map(sym => 
    '<div class="symbol-item ' + (sym.id === currentSymbol ? 'active' : '') + '" onclick="selectSymbol(\\'' + sym.id + '\\')">' +
      '<div class="name">' + sym.name + '</div>' +
      '<div class="id">' + sym.id + '</div>' +
    '</div>'
  ).join('');
}

function updateTemperature(temp, candlesCount) {
  const valueEl = document.getElementById('temperatureValue');
  const fillEl = document.getElementById('temperatureFill');
  const labelEl = document.getElementById('temperatureLabel');
  
  if (candlesCount < 50) {
    valueEl.textContent = '--°';
    fillEl.style.width = '0%';
    labelEl.textContent = 'Esperando datos...';
    return;
  }
  
  valueEl.textContent = temp.toFixed(0) + '°';
  fillEl.style.width = temp + '%';
  
  if (temp >= 75) { fillEl.style.background = 'var(--green)'; labelEl.textContent = '🔥 Muy Favorable'; valueEl.style.color = 'var(--green)'; }
  else if (temp >= 60) { fillEl.style.background = 'var(--green)'; labelEl.textContent = '✅ Favorable'; valueEl.style.color = 'var(--green)'; }
  else if (temp >= 45) { fillEl.style.background = 'var(--yellow)'; labelEl.textContent = '⚖️ Neutral'; valueEl.style.color = 'var(--yellow)'; }
  else if (temp >= 30) { fillEl.style.background = 'var(--orange)'; labelEl.textContent = '⚠️ Desfavorable'; valueEl.style.color = 'var(--orange)'; }
  else { fillEl.style.background = 'var(--red)'; labelEl.textContent = '❌ Muy Desfavorable'; valueEl.style.color = 'var(--red)'; }
}

function updateActiveTrades(trades) {
  const container = document.getElementById('activeTradesList');
  document.getElementById('activeTradesCount').textContent = trades.length;
  if (!trades || trades.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-dim); padding: 20px;">Sin operaciones activas</div>';
    return;
  }
  container.innerHTML = trades.map(trade => {
    const statusClass = trade.status === 'active' ? 'active' : trade.status === 'closed' ? (trade.isWin ? 'win' : 'loss') : '';
    const directionClass = trade.direction === 'CALL' ? 'call' : 'put';
    const profitClass = trade.profit > 0 ? 'positive' : trade.profit < 0 ? 'negative' : '';
    const profitText = trade.currentProfit !== undefined ? '$' + trade.currentProfit.toFixed(2) : (trade.profit ? '$' + trade.profit.toFixed(2) : '---');
    const closeBtn = trade.status === 'active' && trade.contractId 
      ? '<button class="btn btn-danger" style="margin-top: 8px; padding: 6px; font-size: 12px;" onclick="closeTrade(\\'' + trade.contractId + '\\')">Cerrar</button>' 
      : '';
    return '<div class="trade-item ' + statusClass + '">' +
      '<div class="trade-header"><span class="trade-direction ' + directionClass + '">' + trade.direction + '</span><span class="trade-status">' + trade.status.toUpperCase() + '</span></div>' +
      '<div class="trade-details">' + trade.symbol + ' | $' + trade.stake.toFixed(2) + ' | ' + trade.duration + trade.durationUnit + '</div>' +
      '<div class="trade-profit ' + profitClass + '">' + profitText + '</div>' +
      closeBtn +
    '</div>';
  }).join('');
}

function updateAlerts(alerts) {
  const container = document.getElementById('alertList');
  if (!alerts || alerts.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-dim); padding: 20px;">Sin alertas</div>';
    return;
  }
  container.innerHTML = alerts.slice(0, 10).map(alert => 
    '<div class="alert-item ' + alert.type + '"><div style="font-size: 10px; color: var(--text-dim);">' + alert.time + '</div><div>' + alert.message + '</div></div>'
  ).join('');
}

function updateLogs(logs) {
  const container = document.getElementById('logContainer');
  if (!logs || logs.length === 0) return;
  container.innerHTML = logs.slice(0, 30).map(l => 
    '<div class="log-entry ' + l.type + '">[' + l.time + '] ' + l.msg + '</div>'
  ).join('');
}

function updateChart(chartData) {
  if (!chartData || chartData.labels.length === 0) return;
  if (!chart) {
    const ctx = document.getElementById('mainChart').getContext('2d');
    chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: chartData.labels,
        datasets: [
          { label: 'Precio', data: chartData.prices, borderColor: '#3b82f6', backgroundColor: 'rgba(59, 130, 246, 0.1)', borderWidth: 2, fill: true, tension: 0.1, pointRadius: 0 },
          { label: 'EMA 20', data: chartData.ema20, borderColor: '#fbbf24', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'EMA 50', data: chartData.ema50, borderColor: '#a855f7', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'BB Sup', data: chartData.bbUpper, borderColor: '#ff4757', borderWidth: 1, borderDash: [5, 5], fill: false, tension: 0.1, pointRadius: 0 },
          { label: 'BB Inf', data: chartData.bbLower, borderColor: '#ff4757', borderWidth: 1, borderDash: [5, 5], fill: false, tension: 0.1, pointRadius: 0 }
        ]
      },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false,
        plugins: { legend: { display: true, position: 'top', labels: { color: '#e4e7eb', font: { size: 10 } } } },
        scales: { x: { grid: { color: '#2a3449' }, ticks: { color: '#8b949e', maxTicksLimit: 10, font: { size: 9 } } }, y: { grid: { color: '#2a3449' }, ticks: { color: '#8b949e' } } }
      }
    });
  } else {
    chart.data.labels = chartData.labels;
    chart.data.datasets[0].data = chartData.prices;
    chart.data.datasets[1].data = chartData.ema20;
    chart.data.datasets[2].data = chartData.ema50;
    chart.data.datasets[3].data = chartData.bbUpper;
    chart.data.datasets[4].data = chartData.bbLower;
    chart.update();
  }
}

function selectSymbol(symbolId) {
  sendToServer({ type: 'update_config', config: { symbol: symbolId } });
  log('📊 Símbolo cambiado a: ' + symbolId, 'info');
}

function updateConfig() {
  const config = {
    strategy: document.getElementById('strategy').value,
    granularity: parseInt(document.getElementById('granularity').value),
    duration: parseInt(document.getElementById('duration').value),
    durationUnit: document.getElementById('durationUnit').value,
    threshold: parseInt(document.getElementById('threshold').value),
    stake: parseFloat(document.getElementById('stake').value)
  };
  sendToServer({ type: 'update_config', config });
  log('⚙️ Configuración actualizada', 'info');
}

function executeTrade(direction) {
  sendToServer({ type: 'trade', direction });
  log('💼 Trade ' + direction + ' enviado', 'info');
}

function closeTrade(contractId) {
  sendToServer({ type: 'close_trade', contractId });
  log('🔒 Cierre de trade solicitado: ' + contractId, 'info');
}

function log(msg, type = 'info') {
  const container = document.getElementById('logContainer');
  if (!container) return;
  const div = document.createElement('div');
  div.className = 'log-entry ' + type;
  div.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
  container.insertBefore(div, container.firstChild);
  while (container.children.length > 50) container.removeChild(container.lastChild);
}

window.onload = () => {
  log('Panel iniciado', 'info');
  connectToServer();
  setTimeout(() => sendToServer({ type: 'start_analysis' }), 5000);
};
</script>
</body>
</html>`;
}
