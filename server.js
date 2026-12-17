const http = require('http');
const WebSocket = require('ws');

// ==========================================
// CREDENCIALES DERIV
// ==========================================
const DERIV_APP_ID = "34C58J9BbmnzcajnMQPOJ";
const DERIV_PAT = "pat_ee4bd5538ed43f4feda48fc72bd8d55bbcf84791b47168cb080696de63336fa4";
const API_BASE = "https://api.derivws.com";

const PORT = process.env.PORT || 8080;

// ==========================================
// ESTADO GLOBAL
// ==========================================
const state = {
  accounts: [],
  selectedAccountId: null,
  derivWs: null,
  balance: null,
  isConnected: false,
  isConnecting: false, // 🆕 Evita reconexiones duplicadas
  reconnectAttempts: 0,
  maxReconnectAttempts: 5,
  reconnectTimeout: null, // 🆕 Para cancelar reconexiones pendientes
  heartbeatInterval: null, // 🆕 Para limpiar el heartbeat al desconectar
  logs: [],
  
  // Trading
  selectedSymbol: 'R_75',
  granularity: 60,
  candles: [],
  subscriptionId: null,
  lastPrice: 0,
  tickCount: 0,
  
  // Indicadores
  ema20: [],
  ema50: [],
  bbUpper: [],
  bbLower: [],
  bbMid: [],
  rsi: [],
  
  // Temperatura
  temperature: 0,
  temperatureDirection: null,
  lastSignalTime: 0,
  signalCooldown: 30000,
  
  // Historial
  signalHistory: [],
  totalSignals: 0,
  correctSignals: 0,
  
  // Operaciones
  activeTrades: [],
  tradeCounter: 0,
  
  // Estado del mercado
  marketState: 'neutral',
  volatility: 0
};

const AVAILABLE_SYMBOLS = [
  { value: 'R_10', label: 'Volatility 10 Index', group: 'Volatility' },
  { value: 'R_25', label: 'Volatility 25 Index', group: 'Volatility' },
  { value: 'R_50', label: 'Volatility 50 Index', group: 'Volatility' },
  { value: 'R_75', label: 'Volatility 75 Index', group: 'Volatility' },
  { value: 'R_100', label: 'Volatility 100 Index', group: 'Volatility' },
  { value: '1HZ10V', label: 'Volatility 10 (1s)', group: 'Volatility (1s)' },
  { value: '1HZ25V', label: 'Volatility 25 (1s)', group: 'Volatility (1s)' },
  { value: '1HZ50V', label: 'Volatility 50 (1s)', group: 'Volatility (1s)' },
  { value: '1HZ75V', label: 'Volatility 75 (1s)', group: 'Volatility (1s)' },
  { value: '1HZ100V', label: 'Volatility 100 (1s)', group: 'Volatility (1s)' }
];

// ==========================================
// FUNCIONES AUXILIARES
// ==========================================
function log(msg, type = 'info') {
  const time = new Date().toLocaleTimeString('es-ES', { hour12: false });
  const entry = { time, msg, type };
  state.logs.unshift(entry);
  if (state.logs.length > 50) state.logs.pop();
  console.log(`[${time}] ${msg}`);
  broadcast({ type: 'LOG', entry });
}

function broadcast(msg) {
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(msg));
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
    for (let i = 1; i < data.length; i++) {
      emaArray.push(data[i] * k + emaArray[i - 1] * (1 - k));
    }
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
      mid.push(mean);
      upper.push(mean + mult * std);
      lower.push(mean - mult * std);
    }
    return { upper, lower, mid };
  },
  atr: (highs, lows, closes, period = 14) => {
    if (closes.length < period + 1) return [];
    let tr = [highs[0] - lows[0]];
    for (let i = 1; i < closes.length; i++) {
      tr.push(Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      ));
    }
    const k = 2 / (period + 1);
    let atrArray = [tr[0]];
    for (let i = 1; i < tr.length; i++) {
      atrArray.push(tr[i] * k + atrArray[i - 1] * (1 - k));
    }
    return atrArray;
  }
};

// ==========================================
// LÓGICA DE REVERSIÓN A LA MEDIA
// ==========================================
function calculateTemperature() {
  if (state.candles.length < 50) {
    state.temperature = 0;
    state.temperatureDirection = null;
    state.marketState = 'neutral';
    return;
  }
  
  const closes = state.candles.map(c => c.close);
  const highs = state.candles.map(c => c.high);
  const lows = state.candles.map(c => c.low);
  const lastClose = closes[closes.length - 1];
  const lastEma20 = state.ema20[state.ema20.length - 1];
  const lastEma50 = state.ema50[state.ema50.length - 1];
  const lastRsi = state.rsi[state.rsi.length - 1] || 50;
  const lastBBUpper = state.bbUpper[state.bbUpper.length - 1];
  const lastBBLower = state.bbLower[state.bbLower.length - 1];
  const mid = state.bbMid.length > 0 ? state.bbMid[state.bbMid.length - 1] : lastClose;
  
  const atrValues = TA.atr(highs, lows, closes, 14);
  const lastATR = atrValues[atrValues.length - 1] || 0;
  state.volatility = lastATR;
  const volatilityRatio = lastATR / lastClose;
  
  const emaSpread = Math.abs(lastEma20 - lastEma50) / lastClose;
  if (emaSpread > 0.002) {
    state.marketState = lastEma20 > lastEma50 ? 'trending_up' : 'trending_down';
  } else if (volatilityRatio > 0.005) {
    state.marketState = 'volatile';
  } else {
    state.marketState = 'ranging';
  }
  
  let callScore = 0;
  let putScore = 0;
  
  const bbPosition = (lastClose - lastBBLower) / (lastBBUpper - lastBBLower);
  
  if (bbPosition < 0.1) callScore += 40;
  else if (bbPosition > 0.9) putScore += 40;
  else if (bbPosition < 0.3) callScore += 20;
  else if (bbPosition > 0.7) putScore += 20;
  
  if (lastRsi < 25) callScore += 35;
  else if (lastRsi > 75) putScore += 35;
  else if (lastRsi < 35) callScore += 15;
  else if (lastRsi > 65) putScore += 15;
  
  const distanceFromMid = (lastClose - mid) / mid;
  if (distanceFromMid < -0.003) callScore += 25;
  else if (distanceFromMid > 0.003) putScore += 25;
  
  if (state.marketState === 'trending_up' && putScore > callScore) {
    putScore *= 0.5;
  }
  if (state.marketState === 'trending_down' && callScore > putScore) {
    callScore *= 0.5;
  }
  
  if (volatilityRatio > 0.008) {
    callScore *= 0.7;
    putScore *= 0.7;
  }
  
  let direction = null;
  let maxScore = Math.max(callScore, putScore);
  
  if (callScore > putScore && callScore >= 30) {
    direction = 'CALL';
  } else if (putScore > callScore && putScore >= 30) {
    direction = 'PUT';
  }
  
  state.temperature = Math.min(100, Math.round(maxScore));
  state.temperatureDirection = direction;
  
  if (state.tickCount % 10 === 0) {
    log(`🌡️ Temp: ${state.temperature}°C | ${direction || 'NEUTRAL'} | RSI: ${lastRsi.toFixed(1)} | BB pos: ${bbPosition.toFixed(2)} | Mercado: ${state.marketState}`);
  }
}

// ==========================================
// API DERIV
// ==========================================
async function loadAccounts() {
  try {
    log('🔄 Cargando cuentas...');
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    
    const data = await res.json();
    let accountsList = [];
    if (data.accounts && Array.isArray(data.accounts)) accountsList = data.accounts;
    else if (data.data && Array.isArray(data.data)) accountsList = data.data;
    else if (data.authorize && data.authorize.account_list) accountsList = data.authorize.account_list;
    
    if (accountsList.length === 0) throw new Error('No se encontraron cuentas');
    
    state.accounts = accountsList.map(acc => ({
      id: acc.loginid || acc.account_id || acc.id,
      type: acc.account_type || acc.type || 'unknown',
      balance: parseFloat(acc.balance || 0),
      currency: acc.currency || 'USD',
      status: acc.status || 'active'
    }));
    
    log(`✅ ${state.accounts.length} cuentas cargadas`);
    broadcast({ type: 'ACCOUNTS_LOADED', accounts: state.accounts });
    return true;
  } catch (error) {
    log(`❌ Error: ${error.message}`, 'error');
    return false;
  }
}

async function getPrivateUrl(accountId) {
  try {
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${DERIV_PAT}`, 'Deriv-App-ID': DERIV_APP_ID, 'Content-Type': 'application/json' }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data.data?.url;
  } catch (error) {
    log(`❌ Error URL: ${error.message}`, 'error');
    throw error;
  }
}

// ==========================================
// 🆕 CONEXIÓN A DERIV MEJORADA
// ==========================================
async function connectToDeriv(accountId) {
  // 🆕 Evitar reconexiones duplicadas
  if (state.isConnecting) {
    log('⚠️ Ya hay una conexión en proceso, esperando...', 'warn');
    return;
  }
  
  // 🆕 Cancelar cualquier reconexión pendiente
  if (state.reconnectTimeout) {
    clearTimeout(state.reconnectTimeout);
    state.reconnectTimeout = null;
  }
  
  // 🆕 Limpiar heartbeat anterior
  if (state.heartbeatInterval) {
    clearInterval(state.heartbeatInterval);
    state.heartbeatInterval = null;
  }
  
  // Cerrar conexión anterior si existe
  if (state.derivWs) {
    try {
      state.derivWs.removeAllListeners();
      if (state.derivWs.readyState === WebSocket.OPEN || 
          state.derivWs.readyState === WebSocket.CONNECTING) {
        state.derivWs.close(1000, 'Reconexión manual');
      }
    } catch (e) {}
    state.derivWs = null;
  }
  
  state.selectedAccountId = accountId;
  state.isConnected = false;
  state.balance = null;
  state.isConnecting = true;
  
  log(`🎯 Conectando a: ${accountId} (intento ${state.reconnectAttempts + 1}/${state.maxReconnectAttempts})`);
  
  try {
    const privateUrl = await getPrivateUrl(accountId);
    if (!privateUrl) {
      throw new Error('URL privada no disponible - token OTP puede haber expirado');
    }
    
    state.derivWs = new WebSocket(privateUrl, { 
      headers: { 'Deriv-App-ID': DERIV_APP_ID },
      // 🆕 Opciones de WebSocket para mayor estabilidad
      handshakeTimeout: 10000,
      perMessageDeflate: false
    });
    
    let connectionEstablished = false;
    const connectionTimeout = setTimeout(() => {
      if (!connectionEstablished) {
        log('⏱️ Timeout de conexión (10s)', 'error');
        state.isConnecting = false;
        handleConnectionFailure('Timeout de conexión');
      }
    }, 10000);
    
    state.derivWs.on('open', () => {
      clearTimeout(connectionTimeout);
      connectionEstablished = true;
      state.isConnecting = false;
      state.isConnected = true;
      state.reconnectAttempts = 0;
      
      log(`🟢 Conectado a Deriv (${accountId})`);
      
      // 🆕 Iniciar heartbeat CADA 15 SEGUNDOS (crítico)
      startHeartbeat();
      
      // Suscribirse al balance
      state.derivWs.send(JSON.stringify({ balance: 1, subscribe: 1 }));
      
      // Suscribirse a velas/ticks
      subscribeToCandles();
      
      broadcast({ type: 'CONNECTED', accountId });
    });
    
    state.derivWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        handleDerivMessage(msg);
      } catch (err) {
        log(`⚠️ Error parseando: ${err.message}`, 'warn');
      }
    });
    
    state.derivWs.on('close', (event) => {
      clearTimeout(connectionTimeout);
      state.isConnecting = false;
      state.isConnected = false;
      
      // 🆕 Limpiar heartbeat
      stopHeartbeat();
      
      const code = event?.code || 'desconocido';
      const reason = event?.reason || 'sin razón';
      log(`🔴 Deriv cerrado (código: ${code}, razón: ${reason})`, 'warn');
      broadcast({ type: 'DISCONNECTED' });
      
      // 🆕 Solo reconectar si fue una desconexión "normal"
      // Códigos 1000-1001 = cierre normal, no reconectar
      // Códigos 1006 = error de red, SÍ reconectar
      if (code === 1000 || code === 1001) {
        log('ℹ️ Cierre normal, no se reconectará automáticamente', 'info');
        return;
      }
      
      scheduleReconnect(accountId);
    });
    
    state.derivWs.on('error', (err) => {
      clearTimeout(connectionTimeout);
      state.isConnecting = false;
      log(`❌ Error WebSocket: ${err.message}`, 'error');
      handleConnectionFailure(err.message);
    });
    
  } catch (error) {
    state.isConnecting = false;
    log(`❌ Error conectando: ${error.message}`, 'error');
    handleConnectionFailure(error.message);
  }
}

// 🆕 Función para manejar fallos de conexión
function handleConnectionFailure(reason) {
  if (state.selectedAccountId) {
    scheduleReconnect(state.selectedAccountId);
  }
}

// 🆕 Programar reconexión con backoff exponencial
function scheduleReconnect(accountId) {
  if (state.reconnectAttempts >= state.maxReconnectAttempts) {
    log(`❌ Máximo de reconexiones alcanzado (${state.maxReconnectAttempts}). Deteniendo.`, 'error');
    state.isConnecting = false;
    return;
  }
  
  // 🆕 Backoff exponencial: 3s, 6s, 12s, 24s, 48s
  const delay = Math.min(3000 * Math.pow(2, state.reconnectAttempts), 30000);
  state.reconnectAttempts++;
  
  log(`🔄 Reconectando en ${delay/1000}s... (intento ${state.reconnectAttempts}/${state.maxReconnectAttempts})`, 'warn');
  
  state.reconnectTimeout = setTimeout(() => {
    connectToDeriv(accountId);
  }, delay);
}

// 🆕 Iniciar heartbeat (CRÍTICO para mantener conexión)
function startHeartbeat() {
  stopHeartbeat();
  state.heartbeatInterval = setInterval(() => {
    if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.send(JSON.stringify({ ping: 1 }));
    }
  }, 15000); // Cada 15 segundos
  log('💓 Heartbeat iniciado (cada 15s)', 'info');
}

// 🆕 Detener heartbeat
function stopHeartbeat() {
  if (state.heartbeatInterval) {
    clearInterval(state.heartbeatInterval);
    state.heartbeatInterval = null;
  }
}

function disconnectFromDeriv() {
  // 🆕 Cancelar reconexiones pendientes
  if (state.reconnectTimeout) {
    clearTimeout(state.reconnectTimeout);
    state.reconnectTimeout = null;
  }
  
  stopHeartbeat();
  
  if (state.derivWs) {
    try {
      state.derivWs.removeAllListeners();
      if (state.derivWs.readyState === WebSocket.OPEN || 
          state.derivWs.readyState === WebSocket.CONNECTING) {
        state.derivWs.close(1000, 'Desconexión manual');
      }
    } catch (e) {}
    state.derivWs = null;
  }
  
  state.isConnected = false;
  state.isConnecting = false;
  state.selectedAccountId = null;
  state.balance = null;
  state.reconnectAttempts = 0;
  state.candles = [];
  state.subscriptionId = null;
  log('🔌 Desconectado manualmente');
  broadcast({ type: 'DISCONNECTED' });
}

// ==========================================
// SUSCRIPCIÓN A VELAS/TICKS
// ==========================================
function subscribeToCandles() {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    log('⚠️ No se puede suscribir: WebSocket no está abierto', 'warn');
    return;
  }
  
  if (state.subscriptionId) {
    try {
      state.derivWs.send(JSON.stringify({ forget: state.subscriptionId }));
    } catch (e) {}
    state.subscriptionId = null;
  }
  
  state.candles = [];
  log(`📡 Suscribiendo a ${state.selectedSymbol} (${state.granularity === 0 ? 'ticks' : state.granularity + 's'})`);
  
  if (state.granularity === 0) {
    state.derivWs.send(JSON.stringify({ ticks: state.selectedSymbol, subscribe: 1 }));
  } else {
    state.derivWs.send(JSON.stringify({
      ticks_history: state.selectedSymbol,
      adjust_start_time: 1,
      count: 100,
      end: 'latest',
      style: 'candles',
      granularity: state.granularity,
      subscribe: 1
    }));
  }
}

// ==========================================
// MANEJO DE MENSAJES DE DERIV
// ==========================================
function handleDerivMessage(msg) {
  if (msg.msg_type === 'balance') {
    state.balance = parseFloat(msg.balance.balance);
    log(`💰 Balance: $${state.balance.toFixed(2)}`);
    broadcast({ type: 'BALANCE_UPDATE', balance: state.balance });
  }
  
  if (msg.msg_type === 'subscription') {
    state.subscriptionId = msg.subscription?.id;
    log(`📌 Suscripción: ${state.subscriptionId}`);
  }
  
  if (msg.msg_type === 'candles' && Array.isArray(msg.candles)) {
    state.candles = msg.candles.map(c => ({
      time: c.epoch,
      open: +c.open,
      high: +c.high,
      low: +c.low,
      close: +c.close
    }));
    if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    if (state.candles.length > 0) state.lastPrice = state.candles[state.candles.length - 1].close;
    updateIndicators();
    log(`📊 ${state.candles.length} velas cargadas`);
    broadcastChartData();
  }
  
  if (msg.msg_type === 'ohlc') {
    const ohlc = msg.ohlc;
    const candleTime = parseInt(ohlc.open_time);
    const candle = {
      time: candleTime,
      open: +ohlc.open,
      high: +ohlc.high,
      low: +ohlc.low,
      close: +ohlc.close
    };
    state.lastPrice = candle.close;
    state.tickCount++;
    
    const lastCandle = state.candles[state.candles.length - 1];
    if (lastCandle && lastCandle.time === candleTime) {
      state.candles[state.candles.length - 1] = candle;
    } else {
      if (!state.candles.some(c => c.time === candleTime)) {
        state.candles.push(candle);
        if (state.candles.length > 100) state.candles = state.candles.slice(-100);
        updateIndicators();
      }
    }
    broadcastChartData();
  }
  
  if (msg.msg_type === 'tick') {
    state.lastPrice = +msg.tick.quote;
    state.tickCount++;
    
    const tickCandle = {
      time: msg.tick.epoch,
      open: state.lastPrice,
      high: state.lastPrice,
      low: state.lastPrice,
      close: state.lastPrice
    };
    
    state.candles.push(tickCandle);
    if (state.candles.length > 100) state.candles = state.candles.slice(-100);
    updateIndicators();
    broadcastChartData();
  }
  
  if (msg.msg_type === 'proposal') {
    if (msg.error) {
      log(`❌ Error propuesta: ${msg.error.message}`, 'error');
      const trade = state.activeTrades.find(t => t.pending);
      if (trade) {
        trade.pending = false;
        trade.failed = true;
        trade.error = msg.error.message;
        broadcastTrades();
      }
      return;
    }
    log(`✅ Propuesta: ${msg.proposal.id}`);
    state.derivWs.send(JSON.stringify({ buy: msg.proposal.id, price: msg.proposal.ask_price }));
  }
  
  if (msg.msg_type === 'buy') {
    if (msg.error) {
      log(`❌ Error compra: ${msg.error.message}`, 'error');
      return;
    }
    const contractId = msg.buy.contract_id;
    log(`💼 Operación: ${contractId}`);
    
    const trade = state.activeTrades.find(t => t.pending);
    if (trade) {
      trade.contractId = contractId;
      trade.pending = false;
      trade.buyPrice = parseFloat(msg.buy.buy_price);
      trade.startTime = Date.now();
      broadcastTrades();
    }
    
    state.derivWs.send(JSON.stringify({
      proposal_open_contract: 1,
      contract_id: contractId,
      subscribe: 1
    }));
  }
  
  if (msg.msg_type === 'proposal_open_contract') {
    const contract = msg.proposal_open_contract;
    const contractId = contract.contract_id;
    
    if (contract.is_sold) {
      const profit = parseFloat(contract.profit);
      const isWin = profit > 0;
      
      const trade = state.activeTrades.find(t => t.contractId === contractId);
      if (trade) {
        trade.closed = true;
        trade.profit = profit;
        trade.closeTime = Date.now();
        registerSignalResult(trade.direction, isWin);
        log(`${isWin ? '✅' : '❌'} Trade ${isWin ? 'GANADO' : 'PERDIDO'}: $${profit.toFixed(2)}`);
        broadcastTrades();
        broadcastSignalStats();
      }
    } else {
      const trade = state.activeTrades.find(t => t.contractId === contractId);
      if (trade) {
        trade.currentProfit = parseFloat(contract.profit);
        trade.currentSpot = parseFloat(contract.current_spot || 0);
        broadcastTrades();
      }
    }
  }
  
  if (msg.msg_type === 'sell') {
    if (msg.error) {
      log(`❌ Error cierre: ${msg.error.message}`, 'error');
      return;
    }
    const soldFor = parseFloat(msg.sell.sold_for);
    log(`✅ Cerrado: ${msg.sell.contract_id} | $${soldFor.toFixed(2)}`);
    
    const trade = state.activeTrades.find(t => t.contractId === msg.sell.contract_id);
    if (trade) {
      trade.closed = true;
      trade.profit = soldFor - (trade.buyPrice || trade.stake);
      trade.closeTime = Date.now();
      trade.manualClose = true;
      broadcastTrades();
    }
  }
  
  // 🆕 Responder al ping de Deriv con pong
  if (msg.ping !== undefined) {
    if (state.derivWs && state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.send(JSON.stringify({ pong: 1 }));
    }
  }
}

function registerSignalResult(direction, isWin) {
  state.totalSignals++;
  if (isWin) state.correctSignals++;
  
  state.signalHistory.unshift({
    time: new Date().toLocaleTimeString(),
    direction,
    result: isWin ? 'WIN' : 'LOSS',
    temperature: state.temperature
  });
  
  if (state.signalHistory.length > 20) state.signalHistory.pop();
  
  const winRate = ((state.correctSignals / state.totalSignals) * 100).toFixed(1);
  log(`📊 Señal ${direction}: ${isWin ? '✅ WIN' : '❌ LOSS'} | Win rate: ${winRate}% (${state.correctSignals}/${state.totalSignals})`);
}

function broadcastSignalStats() {
  const winRate = state.totalSignals > 0 
    ? ((state.correctSignals / state.totalSignals) * 100).toFixed(1) 
    : 0;
  
  broadcast({
    type: 'SIGNAL_STATS',
    totalSignals: state.totalSignals,
    correctSignals: state.correctSignals,
    winRate: parseFloat(winRate),
    history: state.signalHistory
  });
}

function updateIndicators() {
  if (state.candles.length < 50) return;
  
  const closes = state.candles.map(c => c.close);
  const highs = state.candles.map(c => c.high);
  const lows = state.candles.map(c => c.low);
  
  state.ema20 = TA.ema(closes, 20);
  state.ema50 = TA.ema(closes, 50);
  const bb = TA.bollinger(closes, 20, 2);
  state.bbUpper = bb.upper;
  state.bbLower = bb.lower;
  state.bbMid = bb.mid;
  state.rsi = TA.rsi(closes, 14);
  
  calculateTemperature();
}

function executeTrade(direction, duration, durationUnit, stake) {
  if (!state.isConnected) {
    log('❌ No hay conexión', 'error');
    return;
  }
  
  if (stake < 0.35) {
    log('⚠️ Stake mínimo: $0.35', 'warn');
    return;
  }
  
  const now = Date.now();
  const timeSinceLastSignal = now - state.lastSignalTime;
  if (timeSinceLastSignal < state.signalCooldown) {
    const waitSecs = Math.ceil((state.signalCooldown - timeSinceLastSignal) / 1000);
    log(`⏳ Cooldown: espera ${waitSecs}s antes de operar`, 'warn');
    return;
  }
  
  state.tradeCounter++;
  const trade = {
    id: state.tradeCounter,
    direction,
    duration,
    durationUnit,
    stake: Math.round(stake * 100) / 100,
    pending: true,
    closed: false,
    profit: 0,
    currentProfit: 0,
    contractId: null,
    buyPrice: null,
    startTime: null,
    closeTime: null,
    manualClose: false,
    error: null,
    signalTemperature: state.temperature
  };
  
  state.activeTrades.unshift(trade);
  state.lastSignalTime = now;
  broadcastTrades();
  
  const proposal = {
    proposal: 1,
    amount: parseFloat(stake.toFixed(2)),
    basis: 'stake',
    contract_type: direction,
    currency: 'USD',
    duration: duration,
    duration_unit: durationUnit,
    underlying_symbol: state.selectedSymbol
  };
  
  log(`📤 ${direction} $${stake.toFixed(2)} ${duration}${durationUnit} (Temp: ${state.temperature}°C)`);
  state.derivWs.send(JSON.stringify(proposal));
}

function closeTrade(contractId) {
  const trade = state.activeTrades.find(t => t.contractId === contractId);
  if (!trade) {
    log('❌ Trade no encontrado', 'error');
    return;
  }
  if (trade.closed) {
    log('⚠️ Ya cerrado', 'warn');
    return;
  }
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) {
    log('❌ Sin conexión', 'error');
    return;
  }
  
  log(`🔒 Cerrando: ${contractId}`);
  state.derivWs.send(JSON.stringify({ sell: contractId, price: 0 }));
}

function broadcastTrades() {
  broadcast({ type: 'TRADES_UPDATE', trades: state.activeTrades });
}

function broadcastChartData() {
  const labels = state.candles.map(c => {
    const date = new Date(c.time * 1000);
    if (state.granularity === 0) {
      return date.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    return date.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  });
  
  broadcast({
    type: 'CHART_UPDATE',
    data: {
      labels,
      prices: state.candles.map(c => c.close),
      ema20: state.ema20,
      ema50: state.ema50,
      bbUpper: state.bbUpper,
      bbLower: state.bbLower,
      bbMid: state.bbMid,
      lastPrice: state.lastPrice,
      temperature: state.temperature,
      temperatureDirection: state.temperatureDirection,
      marketState: state.marketState,
      volatility: state.volatility
    }
  });
}

// ==========================================
// SERVIDOR HTTP
// ==========================================
const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(getHTML());
  } else {
    res.writeHead(404);
    res.end('Not Found');
  }
});

const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  log('📱 Panel conectado');
  
  ws.send(JSON.stringify({
    type: 'INITIAL_STATE',
    accounts: state.accounts,
    selectedAccountId: state.selectedAccountId,
    isConnected: state.isConnected,
    balance: state.balance,
    symbols: AVAILABLE_SYMBOLS,
    selectedSymbol: state.selectedSymbol,
    granularity: state.granularity,
    logs: state.logs,
    trades: state.activeTrades,
    signalStats: {
      totalSignals: state.totalSignals,
      correctSignals: state.correctSignals,
      winRate: state.totalSignals > 0 ? ((state.correctSignals / state.totalSignals) * 100).toFixed(1) : 0,
      history: state.signalHistory
    }
  }));
  
  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      
      if (data.type === 'LOAD_ACCOUNTS') {
        await loadAccounts();
      }
      else if (data.type === 'CONNECT') {
        // 🆕 Cancelar reconexiones automáticas antes de conectar manualmente
        if (state.reconnectTimeout) {
          clearTimeout(state.reconnectTimeout);
          state.reconnectTimeout = null;
        }
        state.reconnectAttempts = 0;
        await connectToDeriv(data.accountId);
      }
      else if (data.type === 'DISCONNECT') {
        disconnectFromDeriv();
      }
      else if (data.type === 'SET_SYMBOL') {
        state.selectedSymbol = data.symbol;
        state.signalHistory = [];
        state.totalSignals = 0;
        state.correctSignals = 0;
        log(`📊 Símbolo: ${data.symbol}`);
        if (state.isConnected) subscribeToCandles();
        broadcast({ type: 'SYMBOL_CHANGED', symbol: data.symbol });
      }
      else if (data.type === 'SET_GRANULARITY') {
        state.granularity = data.granularity;
        log(`⏱️ Granularidad: ${data.granularity === 0 ? 'ticks' : data.granularity + 's'}`);
        if (state.isConnected) subscribeToCandles();
        broadcast({ type: 'GRANULARITY_CHANGED', granularity: data.granularity });
      }
      else if (data.type === 'TRADE') {
        executeTrade(data.direction, data.duration, data.durationUnit, data.stake);
      }
      else if (data.type === 'CLOSE_TRADE') {
        closeTrade(data.contractId);
      }
      else if (data.type === 'RESET_SIGNALS') {
        state.signalHistory = [];
        state.totalSignals = 0;
        state.correctSignals = 0;
        log('🔄 Estadísticas de señales reseteadas');
        broadcastSignalStats();
      }
      else if (data.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG' }));
      }
    } catch (err) {
      log(`❌ Error: ${err.message}`, 'error');
    }
  });
  
  ws.on('close', () => {
    log('📱 Panel desconectado');
  });
});

server.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║  🚀 Deriv Trader Pro - Stable Connection ║`);
  console.log(`║  🌐 Puerto: ${PORT}                          ║`);
  console.log(`╚══════════════════════════════════════════╝\n`);
  loadAccounts();
});

// ==========================================
// HTML DEL PANEL
// ==========================================
function getHTML() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Deriv Trader Pro - Reversión a la Media</title>
  <script src="https://cdn.jsdelivr.net/npm/chart.js"><\/script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', sans-serif; }
    body { background: #0d1117; color: #c9d1d9; padding: 15px; }
    .container { max-width: 1400px; margin: 0 auto; }
    .grid { display: grid; grid-template-columns: 300px 1fr 300px; gap: 15px; }
    .card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 15px; margin-bottom: 15px; }
    .card h3 { color: #58a6ff; font-size: 14px; margin-bottom: 10px; border-bottom: 1px solid #30363d; padding-bottom: 5px; }
    select, input, button { width: 100%; padding: 8px; border-radius: 4px; border: 1px solid #30363d; background: #0d1117; color: #c9d1d9; font-size: 13px; margin-bottom: 8px; }
    select:focus, input:focus { outline: none; border-color: #58a6ff; }
    button { cursor: pointer; font-weight: bold; transition: all 0.2s; }
    button:hover:not(:disabled) { transform: translateY(-1px); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-primary { background: #2ea043; color: white; border-color: #2ea043; }
    .btn-danger { background: #da3633; color: white; border-color: #da3633; }
    .btn-call { background: #2ea043; color: white; font-size: 16px; padding: 15px; }
    .btn-put { background: #da3633; color: white; font-size: 16px; padding: 15px; }
    .btn-close { background: #d29922; color: white; font-size: 10px; padding: 4px 8px; width: auto; }
    .btn-secondary { background: #30363d; color: white; border-color: #30363d; }
    .status-indicator { text-align: center; padding: 10px; border-radius: 6px; font-weight: bold; margin-bottom: 10px; }
    .status-connected { background: rgba(46, 160, 67, 0.2); color: #2ea043; border: 1px solid #2ea043; }
    .status-disconnected { background: rgba(218, 54, 51, 0.2); color: #da3633; border: 1px solid #da3633; }
    .status-connecting { background: rgba(210, 153, 34, 0.2); color: #d29922; border: 1px solid #d29922; }
    .balance-display { text-align: center; padding: 15px; background: #0d1117; border-radius: 6px; margin-bottom: 10px; }
    .balance-value { font-size: 28px; font-weight: bold; color: #2ea043; font-family: 'Courier New', monospace; }
    .chart-container { position: relative; height: 400px; background: #0d1117; border-radius: 6px; padding: 10px; }
    .temperature-gauge { text-align: center; padding: 15px; background: #0d1117; border-radius: 6px; margin-bottom: 10px; }
    .temperature-value { font-size: 36px; font-weight: bold; }
    .temperature-high { color: #da3633; }
    .temperature-med { color: #d29922; }
    .temperature-low { color: #58a6ff; }
    .trades-list { max-height: 300px; overflow-y: auto; }
    .trade-item { display: flex; justify-content: space-between; align-items: center; padding: 8px; border-bottom: 1px solid #30363d; font-size: 11px; }
    .trade-active { background: rgba(210, 153, 34, 0.1); border-left: 3px solid #d29922; }
    .trade-win { background: rgba(46, 160, 67, 0.1); border-left: 3px solid #2ea043; }
    .trade-loss { background: rgba(218, 54, 51, 0.1); border-left: 3px solid #da3633; opacity: 0.7; }
    .log-container { height: 200px; overflow-y: auto; background: #010409; padding: 10px; border-radius: 4px; font-family: monospace; font-size: 11px; }
    .log-entry { margin-bottom: 2px; padding-left: 5px; border-left: 2px solid #30363d; }
    .log-info { border-color: #58a6ff; color: #58a6ff; }
    .log-success { border-color: #2ea043; color: #2ea043; }
    .log-error { border-color: #da3633; color: #da3633; }
    .log-warn { border-color: #d29922; color: #d29922; }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .duration-selector { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; margin-bottom: 10px; }
    .duration-btn { padding: 8px; font-size: 11px; background: #0d1117; border: 1px solid #30363d; }
    .duration-btn.active { background: #58a6ff; border-color: #58a6ff; color: white; }
    .signal-stats { background: #0d1117; padding: 10px; border-radius: 6px; margin-bottom: 10px; }
    .signal-stats-row { display: flex; justify-content: space-between; padding: 4px 0; font-size: 12px; border-bottom: 1px solid #30363d; }
    .signal-stats-row:last-child { border-bottom: none; }
    .win-rate-high { color: #2ea043; font-weight: bold; }
    .win-rate-low { color: #da3633; font-weight: bold; }
    .signal-history { max-height: 150px; overflow-y: auto; font-size: 10px; }
    .signal-history-item { padding: 3px; border-bottom: 1px solid #30363d; display: flex; justify-content: space-between; }
    .market-state { text-align: center; padding: 8px; border-radius: 4px; font-size: 12px; font-weight: bold; margin-bottom: 10px; }
    .state-trending-up { background: rgba(46, 160, 67, 0.2); color: #2ea043; }
    .state-trending-down { background: rgba(218, 54, 51, 0.2); color: #da3633; }
    .state-ranging { background: rgba(88, 166, 255, 0.2); color: #58a6ff; }
    .state-volatile { background: rgba(210, 153, 34, 0.2); color: #d29922; }
    .cooldown-indicator { text-align: center; padding: 6px; border-radius: 4px; font-size: 11px; margin-bottom: 10px; display: none; }
    .cooldown-active { background: rgba(210, 153, 34, 0.2); color: #d29922; display: block; }
    .connection-info { font-size: 10px; color: #8b949e; text-align: center; margin-top: 5px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="grid">
      <div>
        <div class="card">
          <h3>🔌 Conexión</h3>
          <div id="statusIndicator" class="status-indicator status-disconnected">Desconectado</div>
          <div class="connection-info" id="connectionInfo"></div>
          <select id="accountSelect"><option>Cargando...</option></select>
          <div class="btn-row">
            <button class="btn-primary" onclick="connect()">Conectar</button>
            <button class="btn-danger" onclick="disconnect()" disabled id="btnDisconnect">Desconectar</button>
          </div>
        </div>
        
        <div class="card">
          <h3>💰 Saldo</h3>
          <div class="balance-display">
            <div class="balance-value" id="balanceValue">$0.00</div>
            <div style="font-size: 11px; color: #8b949e;" id="accountInfo">Sin cuenta</div>
          </div>
        </div>
        
        <div class="card">
          <h3>📊 Símbolo</h3>
          <select id="symbolSelect" onchange="changeSymbol()"></select>
          <h3 style="margin-top: 15px;">⏱️ Temporalidad</h3>
          <div class="duration-selector" id="granularitySelector">
            <button class="duration-btn" onclick="setGranularity(0, this)">Ticks</button>
            <button class="duration-btn" onclick="setGranularity(15, this)">15s</button>
            <button class="duration-btn active" onclick="setGranularity(30, this)">30s</button>
            <button class="duration-btn" onclick="setGranularity(60, this)">1min</button>
          </div>
        </div>
      </div>
      
      <div>
        <div class="card">
          <h3>📈 Gráfico - <span id="chartTitle">R_75 (60s)</span></h3>
          <div id="marketState" class="market-state state-ranging">Mercado: Neutral</div>
          <div class="temperature-gauge">
            <div style="font-size: 11px; color: #8b949e;">🎯 SEÑAL DE REVERSIÓN</div>
            <div class="temperature-value temperature-low" id="temperatureValue">0°C</div>
            <div style="font-size: 12px; color: #8b949e;" id="temperatureDirection">Esperando...</div>
            <div style="font-size: 10px; color: #8b949e; margin-top: 5px;">Estrategia: Reversión a la Media</div>
          </div>
          <div id="cooldownIndicator" class="cooldown-indicator">⏳ Cooldown: <span id="cooldownTime">0</span>s</div>
          <div class="chart-container">
            <canvas id="mainChart"></canvas>
          </div>
        </div>
        
        <div class="card">
          <h3>💼 Trading Manual</h3>
          <div style="margin-bottom: 10px;">
            <label style="font-size: 11px; color: #8b949e;">Duración:</label>
            <div class="duration-selector" id="tradeDurationSelector">
              <button class="duration-btn active" data-duration="15" data-unit="s" onclick="selectTradeDuration(this)">15s</button>
              <button class="duration-btn" data-duration="30" data-unit="s" onclick="selectTradeDuration(this)">30s</button>
              <button class="duration-btn" data-duration="1" data-unit="m" onclick="selectTradeDuration(this)">1min</button>
              <button class="duration-btn" data-duration="5" data-unit="t" onclick="selectTradeDuration(this)">5 ticks</button>
            </div>
          </div>
          <div style="margin-bottom: 10px;">
            <label style="font-size: 11px; color: #8b949e;">Stake ($):</label>
            <input type="number" id="stakeInput" value="0.35" min="0.35" step="0.01">
          </div>
          <div class="btn-row">
            <button class="btn-call" onclick="trade('CALL')">▲ CALL</button>
            <button class="btn-put" onclick="trade('PUT')">▼ PUT</button>
          </div>
        </div>
      </div>
      
      <div>
        <div class="card">
          <h3>📊 Efectividad de Señales</h3>
          <div class="signal-stats">
            <div class="signal-stats-row">
              <span>Total señales:</span>
              <span id="totalSignals">0</span>
            </div>
            <div class="signal-stats-row">
              <span>Aciertos:</span>
              <span id="correctSignals">0</span>
            </div>
            <div class="signal-stats-row">
              <span>Win Rate:</span>
              <span id="winRate">0%</span>
            </div>
          </div>
          <button class="btn-secondary" onclick="resetSignals()" style="font-size: 11px;">🔄 Resetear estadísticas</button>
          <h3 style="margin-top: 15px;">📝 Historial</h3>
          <div class="signal-history" id="signalHistory">
            <div style="text-align: center; color: #8b949e; padding: 10px;">Sin datos</div>
          </div>
        </div>
        
        <div class="card">
          <h3>📋 Operaciones (<span id="activeCount">0</span> activas)</h3>
          <div class="trades-list" id="tradesList">
            <div style="text-align: center; color: #8b949e; padding: 10px;">Sin operaciones</div>
          </div>
        </div>
        
        <div class="card">
          <h3>📝 Log</h3>
          <div class="log-container" id="logContainer"></div>
        </div>
      </div>
    </div>
  </div>
  
  <script>
    const ws = new WebSocket('wss://' + window.location.host);
    let chart = null;
    let selectedDuration = 15;
    let selectedDurationUnit = 's';
    let currentGranularity = 60;
    let currentSymbol = 'R_75';
    let lastSignalTime = 0;
    const SIGNAL_COOLDOWN = 30000;
    
    ws.onopen = () => addLog('✅ Conectado al servidor', 'success');
    ws.onmessage = (e) => {
      try { handleServerMessage(JSON.parse(e.data)); }
      catch (err) { console.error(err); }
    };
    ws.onclose = () => {
      addLog('🔌 Desconectado del servidor', 'warn');
      setTimeout(() => window.location.reload(), 3000);
    };
    
    function handleServerMessage(data) {
      if (data.type === 'INITIAL_STATE') {
        if (data.accounts) populateAccounts(data.accounts);
        if (data.symbols) populateSymbols(data.symbols);
        if (data.isConnected) {
          document.getElementById('statusIndicator').className = 'status-indicator status-connected';
          document.getElementById('statusIndicator').textContent = 'Conectado';
          document.getElementById('btnDisconnect').disabled = false;
        }
        if (data.balance !== null) updateBalance(data.balance);
        if (data.trades) updateTrades(data.trades);
        if (data.logs) {
          data.logs.slice().reverse().forEach(entry => addLog(entry.msg, entry.type, false));
        }
        if (data.selectedSymbol) {
          currentSymbol = data.selectedSymbol;
          document.getElementById('symbolSelect').value = data.selectedSymbol;
        }
        if (data.granularity !== undefined) {
          currentGranularity = data.granularity;
          updateGranularityButtons(data.granularity);
          updateChartTitle();
        }
        if (data.signalStats) updateSignalStats(data.signalStats);
      }
      else if (data.type === 'ACCOUNTS_LOADED') {
        populateAccounts(data.accounts);
      }
      else if (data.type === 'CONNECTED') {
        document.getElementById('statusIndicator').className = 'status-indicator status-connected';
        document.getElementById('statusIndicator').textContent = 'Conectado a ' + data.accountId;
        document.getElementById('btnDisconnect').disabled = false;
        document.getElementById('accountInfo').textContent = data.accountId;
        document.getElementById('connectionInfo').textContent = '💓 Heartbeat activo';
      }
      else if (data.type === 'DISCONNECTED') {
        document.getElementById('statusIndicator').className = 'status-indicator status-disconnected';
        document.getElementById('statusIndicator').textContent = 'Desconectado';
        document.getElementById('btnDisconnect').disabled = true;
        document.getElementById('connectionInfo').textContent = '';
      }
      else if (data.type === 'BALANCE_UPDATE') {
        updateBalance(data.balance);
      }
      else if (data.type === 'CHART_UPDATE') {
        updateChart(data.data);
        updateTemperature(data.data.temperature, data.data.temperatureDirection);
        updateMarketState(data.data.marketState);
      }
      else if (data.type === 'TRADES_UPDATE') {
        updateTrades(data.trades);
      }
      else if (data.type === 'SIGNAL_STATS') {
        updateSignalStats(data);
      }
      else if (data.type === 'SYMBOL_CHANGED') {
        currentSymbol = data.symbol;
        updateChartTitle();
      }
      else if (data.type === 'GRANULARITY_CHANGED') {
        currentGranularity = data.granularity;
        updateGranularityButtons(data.granularity);
        updateChartTitle();
      }
      else if (data.type === 'LOG') {
        addLog(data.entry.msg, data.entry.type);
      }
    }
    
    function populateAccounts(accounts) {
      const select = document.getElementById('accountSelect');
      select.innerHTML = '<option value="">-- Selecciona --</option>';
      accounts.forEach(acc => {
        const option = document.createElement('option');
        option.value = acc.id;
        const type = acc.type === 'demo' ? '🎮 DEMO' : '💼 REAL';
        option.textContent = type + ' - $' + acc.balance.toFixed(2) + ' (' + acc.id + ')';
        select.appendChild(option);
      });
    }
    
    function populateSymbols(symbols) {
      const select = document.getElementById('symbolSelect');
      select.innerHTML = '';
      let currentGroup = '';
      symbols.forEach(sym => {
        if (sym.group !== currentGroup) {
          const optgroup = document.createElement('optgroup');
          optgroup.label = sym.group;
          select.appendChild(optgroup);
          currentGroup = sym.group;
        }
        const option = document.createElement('option');
        option.value = sym.value;
        option.textContent = sym.label;
        if (sym.value === currentSymbol) option.selected = true;
        select.lastChild.appendChild(option);
      });
    }
    
    function updateBalance(balance) {
      document.getElementById('balanceValue').textContent = '$' + balance.toFixed(2);
    }
    
    function updateMarketState(marketState) {
      const el = document.getElementById('marketState');
      const states = {
        'trending_up': { text: '📈 Tendencia Alcista', class: 'state-trending-up' },
        'trending_down': { text: '📉 Tendencia Bajista', class: 'state-trending-down' },
        'ranging': { text: '➡️ Mercado Lateral', class: 'state-ranging' },
        'volatile': { text: '⚡ Alta Volatilidad', class: 'state-volatile' }
      };
      const stateInfo = states[marketState] || states['ranging'];
      el.textContent = stateInfo.text;
      el.className = 'market-state ' + stateInfo.class;
    }
    
    function updateTemperature(temp, direction) {
      const el = document.getElementById('temperatureValue');
      const dirEl = document.getElementById('temperatureDirection');
      el.textContent = temp + '°C';
      
      el.className = 'temperature-value ';
      if (temp >= 70) el.classList.add('temperature-high');
      else if (temp >= 40) el.classList.add('temperature-med');
      else el.classList.add('temperature-low');
      
      if (direction) {
        const icon = direction === 'CALL' ? '▲' : '▼';
        const meaning = direction === 'CALL' ? 'Reversión al alza' : 'Reversión a la baja';
        dirEl.innerHTML = icon + ' ' + direction + ' - ' + meaning;
        dirEl.style.color = direction === 'CALL' ? '#2ea043' : '#da3633';
      } else {
        dirEl.textContent = 'Sin señal clara';
        dirEl.style.color = '#8b949e';
      }
    }
    
    function updateChart(data) {
      if (!chart) {
        const ctx = document.getElementById('mainChart').getContext('2d');
        chart = new Chart(ctx, {
          type: 'line',
          data: {
            labels: data.labels,
            datasets: [
              { label: 'Precio', data: data.prices, borderColor: '#58a6ff', borderWidth: 2, fill: false, tension: 0.1, pointRadius: 0 },
              { label: 'EMA 20', data: data.ema20, borderColor: '#d29922', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
              { label: 'EMA 50', data: data.ema50, borderColor: '#a371f7', borderWidth: 1.5, fill: false, tension: 0.1, pointRadius: 0 },
              { label: 'BB Sup', data: data.bbUpper, borderColor: '#da3633', borderWidth: 1, borderDash: [5, 5], fill: false, pointRadius: 0 },
              { label: 'BB Inf', data: data.bbLower, borderColor: '#da3633', borderWidth: 1, borderDash: [5, 5], fill: false, pointRadius: 0 },
              { label: 'BB Media', data: data.bbMid || [], borderColor: '#8b949e', borderWidth: 1, borderDash: [2, 2], fill: false, pointRadius: 0 }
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
        chart.data.labels = data.labels;
        chart.data.datasets[0].data = data.prices;
        chart.data.datasets[1].data = data.ema20;
        chart.data.datasets[2].data = data.ema50;
        chart.data.datasets[3].data = data.bbUpper;
        chart.data.datasets[4].data = data.bbLower;
        if (data.bbMid) chart.data.datasets[5].data = data.bbMid;
        chart.update();
      }
    }
    
    function updateTrades(trades) {
      const list = document.getElementById('tradesList');
      const active = trades.filter(t => !t.closed);
      document.getElementById('activeCount').textContent = active.length;
      
      if (trades.length === 0) {
        list.innerHTML = '<div style="text-align: center; color: #8b949e; padding: 10px;">Sin operaciones</div>';
        return;
      }
      
      list.innerHTML = '';
      trades.forEach(t => {
        const item = document.createElement('div');
        let cls = 'trade-item ';
        if (t.closed) cls += t.profit >= 0 ? 'trade-win' : 'trade-loss';
        else cls += 'trade-active';
        item.className = cls;
        
        const status = t.closed ? (t.profit >= 0 ? '✅' : '❌') : (t.pending ? '⏳' : '🟢');
        const profit = t.closed ? '$' + t.profit.toFixed(2) : (t.currentProfit !== undefined ? '$' + t.currentProfit.toFixed(2) : '...');
        const closeBtn = t.closed || t.pending ? '' : '<button class="btn-close" onclick="closeTrade(\\'' + t.contractId + '\\')">Cerrar</button>';
        const tempInfo = t.signalTemperature ? ' (Temp: ' + t.signalTemperature + '°C)' : '';
        
        item.innerHTML = '<div><b>' + t.direction + '</b> $' + t.stake + ' ' + t.duration + t.durationUnit + tempInfo + '<br><span style="font-size: 10px; color: #8b949e;">' + status + ' ' + profit + '</span></div><div>' + closeBtn + '</div>';
        list.appendChild(item);
      });
    }
    
    function updateSignalStats(stats) {
      document.getElementById('totalSignals').textContent = stats.totalSignals || 0;
      document.getElementById('correctSignals').textContent = stats.correctSignals || 0;
      
      const winRateEl = document.getElementById('winRate');
      const winRate = parseFloat(stats.winRate || 0);
      winRateEl.textContent = winRate.toFixed(1) + '%';
      winRateEl.className = winRate >= 50 ? 'win-rate-high' : 'win-rate-low';
      
      const historyEl = document.getElementById('signalHistory');
      if (stats.history && stats.history.length > 0) {
        historyEl.innerHTML = stats.history.map(h => 
          '<div class="signal-history-item">' +
            '<span>' + h.time + ' ' + h.direction + '</span>' +
            '<span style="color: ' + (h.result === 'WIN' ? '#2ea043' : '#da3633') + '">' + 
            (h.result === 'WIN' ? '✅' : '❌') + ' ' + h.temperature + '°C</span>' +
          '</div>'
        ).join('');
      } else {
        historyEl.innerHTML = '<div style="text-align: center; color: #8b949e; padding: 10px;">Sin datos</div>';
      }
    }
    
    function addLog(msg, type = 'info', send = true) {
      const container = document.getElementById('logContainer');
      const entry = document.createElement('div');
      entry.className = 'log-entry log-' + type;
      entry.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
      container.insertBefore(entry, container.firstChild);
      while (container.children.length > 50) container.removeChild(container.lastChild);
    }
    
    function connect() {
      const accountId = document.getElementById('accountSelect').value;
      if (!accountId) { addLog('⚠️ Selecciona cuenta', 'warn'); return; }
      ws.send(JSON.stringify({ type: 'CONNECT', accountId }));
    }
    
    function disconnect() {
      ws.send(JSON.stringify({ type: 'DISCONNECT' }));
    }
    
    function changeSymbol() {
      const symbol = document.getElementById('symbolSelect').value;
      ws.send(JSON.stringify({ type: 'SET_SYMBOL', symbol }));
    }
    
    function setGranularity(gran, btn) {
      document.querySelectorAll('#granularitySelector .duration-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ws.send(JSON.stringify({ type: 'SET_GRANULARITY', granularity: gran }));
    }
    
    function updateGranularityButtons(gran) {
      document.querySelectorAll('#granularitySelector .duration-btn').forEach(btn => {
        btn.classList.remove('active');
      });
      const buttons = document.querySelectorAll('#granularitySelector .duration-btn');
      const granMap = { 0: 0, 15: 1, 30: 2, 60: 3 };
      if (granMap[gran] !== undefined && buttons[granMap[gran]]) {
        buttons[granMap[gran]].classList.add('active');
      }
    }
    
    function updateChartTitle() {
      const label = currentGranularity === 0 ? 'ticks' : currentGranularity + 's';
      document.getElementById('chartTitle').textContent = currentSymbol + ' (' + label + ')';
    }
    
    function selectTradeDuration(btn) {
      document.querySelectorAll('#tradeDurationSelector .duration-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      selectedDuration = parseInt(btn.dataset.duration);
      selectedDurationUnit = btn.dataset.unit;
    }
    
    function trade(direction) {
      const stake = parseFloat(document.getElementById('stakeInput').value);
      const now = Date.now();
      const timeSinceLast = now - lastSignalTime;
      if (timeSinceLast < SIGNAL_COOLDOWN) {
        const waitSecs = Math.ceil((SIGNAL_COOLDOWN - timeSinceLast) / 1000);
        addLog('⏳ Espera ' + waitSecs + 's antes de operar', 'warn');
        return;
      }
      ws.send(JSON.stringify({ type: 'TRADE', direction, duration: selectedDuration, durationUnit: selectedDurationUnit, stake }));
      lastSignalTime = now;
    }
    
    function closeTrade(contractId) {
      addLog('🔒 Cerrando operación: ' + contractId, 'warn');
      ws.send(JSON.stringify({ type: 'CLOSE_TRADE', contractId }));
    }
    
    function resetSignals() {
      if (confirm('¿Resetear estadísticas de señales?')) {
        ws.send(JSON.stringify({ type: 'RESET_SIGNALS' }));
        addLog('🔄 Estadísticas reseteadas', 'info');
      }
    }
    
    setInterval(() => {
      const now = Date.now();
      const timeSinceLast = now - lastSignalTime;
      const cooldownEl = document.getElementById('cooldownIndicator');
      const cooldownTimeEl = document.getElementById('cooldownTime');
      
      if (timeSinceLast < SIGNAL_COOLDOWN) {
        const remaining = Math.ceil((SIGNAL_COOLDOWN - timeSinceLast) / 1000);
        cooldownTimeEl.textContent = remaining;
        cooldownEl.classList.add('cooldown-active');
      } else {
        cooldownEl.classList.remove('cooldown-active');
      }
    }, 1000);
    
    setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PING' }));
    }, 30000);
  <\/script>
</body>
</html>`;
}
