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
  reconnectAttempts: 0,
  logs: [],
  
  // Trading
  selectedSymbol: 'R_75',
  granularity: 60, // segundos (0 = ticks)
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
  
  // Temperatura (0-100)
  temperature: 0,
  temperatureDirection: null, // 'CALL' o 'PUT'
  
  // Operaciones
  activeTrades: [],
  tradeCounter: 0,
  
  // Estrategia
  strategy: 'trend_follow'
};

// ==========================================
// SÍMBOLOS DISPONIBLES
// ==========================================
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
  }
};

// ==========================================
// CÁLCULO DE TEMPERATURA
// ==========================================
function calculateTemperature() {
  if (state.candles.length < 50) {
    state.temperature = 0;
    state.temperatureDirection = null;
    return;
  }
  
  const closes = state.candles.map(c => c.close);
  const lastClose = closes[closes.length - 1];
  const lastEma20 = state.ema20[state.ema20.length - 1];
  const lastEma50 = state.ema50[state.ema50.length - 1];
  const lastRsi = state.rsi[state.rsi.length - 1] || 50;
  const lastBBUpper = state.bbUpper[state.bbUpper.length - 1];
  const lastBBLower = state.bbLower[state.bbLower.length - 1];
  const mid = lastBBMid();
  
  let callSignals = 0;
  let putSignals = 0;
  
  // Señales CALL
  if (lastClose > lastEma20 && lastEma20 > lastEma50) callSignals++;
  if (lastRsi > 50 && lastRsi < 70) callSignals++;
  if (lastClose > mid) callSignals++;
  
  // Señales PUT
  if (lastClose < lastEma20 && lastEma20 < lastEma50) putSignals++;
  if (lastRsi < 50 && lastRsi > 30) putSignals++;
  if (lastClose < mid) putSignals++;
  
  let score = 0;
  let direction = null;
  
  if (callSignals > putSignals) {
    direction = 'CALL';
    score = (callSignals / 3) * 100;
  } else if (putSignals > callSignals) {
    direction = 'PUT';
    score = (putSignals / 3) * 100;
  } else {
    direction = null;
    score = 0;
  }
  
  state.temperature = Math.round(score);
  state.temperatureDirection = direction;
}

function lastBBMid() {
  return state.bbMid.length > 0 ? state.bbMid[state.bbMid.length - 1] : 0;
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
// CONEXIÓN A DERIV
// ==========================================
async function connectToDeriv(accountId) {
  if (state.derivWs) {
    if (state.derivWs.readyState === WebSocket.OPEN) state.derivWs.close();
    state.derivWs = null;
  }
  
  state.selectedAccountId = accountId;
  state.isConnected = false;
  state.balance = null;
  
  log(`🎯 Conectando a: ${accountId}`);
  
  try {
    const privateUrl = await getPrivateUrl(accountId);
    state.derivWs = new WebSocket(privateUrl, { headers: { 'Deriv-App-ID': DERIV_APP_ID } });
    
    state.derivWs.on('open', () => {
      log(`🟢 Conectado a Deriv (${accountId})`);
      state.isConnected = true;
      state.reconnectAttempts = 0;
      state.derivWs.send(JSON.stringify({ balance: 1, subscribe: 1 }));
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
    
    state.derivWs.on('close', () => {
      log(`🔴 Desconectado`, 'warn');
      state.isConnected = false;
      broadcast({ type: 'DISCONNECTED' });
      
      if (state.reconnectAttempts < 5 && state.selectedAccountId) {
        state.reconnectAttempts++;
        log(`🔄 Reconectando... (${state.reconnectAttempts}/5)`);
        setTimeout(() => connectToDeriv(state.selectedAccountId), 3000);
      }
    });
    
    state.derivWs.on('error', (err) => {
      log(`❌ Error: ${err.message}`, 'error');
    });
  } catch (error) {
    log(`❌ Error: ${error.message}`, 'error');
  }
}

function disconnectFromDeriv() {
  if (state.derivWs) {
    state.derivWs.close();
    state.derivWs = null;
  }
  state.isConnected = false;
  state.selectedAccountId = null;
  state.balance = null;
  state.reconnectAttempts = 0;
  state.candles = [];
  state.subscriptionId = null;
  log('🔌 Desconectado');
  broadcast({ type: 'DISCONNECTED' });
}

// ==========================================
// SUSCRIPCIÓN A VELAS/TICKS
// ==========================================
function subscribeToCandles() {
  if (!state.derivWs || state.derivWs.readyState !== WebSocket.OPEN) return;
  
  if (state.subscriptionId) {
    state.derivWs.send(JSON.stringify({ forget: state.subscriptionId }));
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
        log(`${isWin ? '✅' : '❌'} Trade ${isWin ? 'GANADO' : 'PERDIDO'}: $${profit.toFixed(2)}`);
        broadcastTrades();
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
  
  if (msg.ping !== undefined) {
    state.derivWs.send(JSON.stringify({ pong: 1 }));
  }
}

// ==========================================
// ACTUALIZAR INDICADORES
// ==========================================
function updateIndicators() {
  if (state.candles.length < 50) return;
  
  const closes = state.candles.map(c => c.close);
  state.ema20 = TA.ema(closes, 20);
  state.ema50 = TA.ema(closes, 50);
  const bb = TA.bollinger(closes, 20, 2);
  state.bbUpper = bb.upper;
  state.bbLower = bb.lower;
  state.bbMid = bb.mid;
  state.rsi = TA.rsi(closes, 14);
  
  calculateTemperature();
}

// ==========================================
// TRADING
// ==========================================
function executeTrade(direction, duration, durationUnit, stake) {
  if (!state.isConnected) {
    log('❌ No hay conexión', 'error');
    return;
  }
  
  if (stake < 0.35) {
    log('⚠️ Stake mínimo: $0.35', 'warn');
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
    error: null
  };
  
  state.activeTrades.unshift(trade);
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
  
  log(`📤 ${direction} $${stake.toFixed(2)} ${duration}${durationUnit}`);
  state.derivWs.send(JSON.stringify(proposal));
}

// ✅ MODIFICADO: Cerrar sin confirmación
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
      lastPrice: state.lastPrice,
      temperature: state.temperature,
      temperatureDirection: state.temperatureDirection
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
    trades: state.activeTrades
  }));
  
  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      
      if (data.type === 'LOAD_ACCOUNTS') {
        await loadAccounts();
      }
      else if (data.type === 'CONNECT') {
        await connectToDeriv(data.accountId);
      }
      else if (data.type === 'DISCONNECT') {
        disconnectFromDeriv();
      }
      else if (data.type === 'SET_SYMBOL') {
        state.selectedSymbol = data.symbol;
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
  console.log(`║  🚀 Deriv Trader Pro iniciado            ║`);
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
  <title>Deriv Trader Pro</title>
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
    .status-indicator { text-align: center; padding: 10px; border-radius: 6px; font-weight: bold; margin-bottom: 10px; }
    .status-connected { background: rgba(46, 160, 67, 0.2); color: #2ea043; border: 1px solid #2ea043; }
    .status-disconnected { background: rgba(218, 54, 51, 0.2); color: #da3633; border: 1px solid #da3633; }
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
    .log-container { height: 250px; overflow-y: auto; background: #010409; padding: 10px; border-radius: 4px; font-family: monospace; font-size: 11px; }
    .log-entry { margin-bottom: 2px; padding-left: 5px; border-left: 2px solid #30363d; }
    .log-info { border-color: #58a6ff; color: #58a6ff; }
    .log-success { border-color: #2ea043; color: #2ea043; }
    .log-error { border-color: #da3633; color: #da3633; }
    .log-warn { border-color: #d29922; color: #d29922; }
    .btn-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .duration-selector { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; margin-bottom: 10px; }
    .duration-btn { padding: 8px; font-size: 11px; background: #0d1117; border: 1px solid #30363d; }
    .duration-btn.active { background: #58a6ff; border-color: #58a6ff; color: white; }
  </style>
</head>
<body>
  <div class="container">
    <div class="grid">
      <div>
        <div class="card">
          <h3>🔌 Conexión</h3>
          <div id="statusIndicator" class="status-indicator status-disconnected">Desconectado</div>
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
          <div class="temperature-gauge">
            <div style="font-size: 11px; color: #8b949e;">TEMPERATURA DEL MERCADO</div>
            <div class="temperature-value temperature-low" id="temperatureValue">0°C</div>
            <div style="font-size: 12px; color: #8b949e;" id="temperatureDirection">Esperando...</div>
          </div>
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
    
    ws.onopen = () => addLog('✅ Conectado al servidor', 'success');
    ws.onmessage = (e) => {
      try { handleServerMessage(JSON.parse(e.data)); }
      catch (err) { console.error(err); }
    };
    ws.onclose = () => {
      addLog('🔌 Desconectado', 'warn');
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
      }
      else if (data.type === 'ACCOUNTS_LOADED') {
        populateAccounts(data.accounts);
      }
      else if (data.type === 'CONNECTED') {
        document.getElementById('statusIndicator').className = 'status-indicator status-connected';
        document.getElementById('statusIndicator').textContent = 'Conectado a ' + data.accountId;
        document.getElementById('btnDisconnect').disabled = false;
        document.getElementById('accountInfo').textContent = data.accountId;
      }
      else if (data.type === 'DISCONNECTED') {
        document.getElementById('statusIndicator').className = 'status-indicator status-disconnected';
        document.getElementById('statusIndicator').textContent = 'Desconectado';
        document.getElementById('btnDisconnect').disabled = true;
      }
      else if (data.type === 'BALANCE_UPDATE') {
        updateBalance(data.balance);
      }
      else if (data.type === 'CHART_UPDATE') {
        updateChart(data.data);
        updateTemperature(data.data.temperature, data.data.temperatureDirection);
      }
      else if (data.type === 'TRADES_UPDATE') {
        updateTrades(data.trades);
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
    
    function updateTemperature(temp, direction) {
      const el = document.getElementById('temperatureValue');
      const dirEl = document.getElementById('temperatureDirection');
      el.textContent = temp + '°C';
      
      el.className = 'temperature-value ';
      if (temp >= 70) el.classList.add('temperature-high');
      else if (temp >= 40) el.classList.add('temperature-med');
      else el.classList.add('temperature-low');
      
      if (direction) {
        dirEl.textContent = (direction === 'CALL' ? '▲' : '▼') + ' ' + direction + ' recomendado';
        dirEl.style.color = direction === 'CALL' ? '#2ea043' : '#da3633';
      } else {
        dirEl.textContent = 'Mercado lateral';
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
              { label: 'BB Inf', data: data.bbLower, borderColor: '#da3633', borderWidth: 1, borderDash: [5, 5], fill: false, pointRadius: 0 }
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
        
        item.innerHTML = '<div><b>' + t.direction + '</b> $' + t.stake + ' ' + t.duration + t.durationUnit + '<br><span style="font-size: 10px; color: #8b949e;">' + status + ' ' + profit + '</span></div><div>' + closeBtn + '</div>';
        list.appendChild(item);
      });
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
        const btnGran = btn.onclick.toString().match(/setGranularity\\((\\d+)/);
        if (btnGran && parseInt(btnGran[1]) === gran) {
          btn.classList.add('active');
        }
      });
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
      ws.send(JSON.stringify({ type: 'TRADE', direction, duration: selectedDuration, durationUnit: selectedDurationUnit, stake }));
    }
    
    // ✅ MODIFICADO: Cerrar sin confirmación
    function closeTrade(contractId) {
      addLog('🔒 Cerrando operación: ' + contractId, 'warn');
      ws.send(JSON.stringify({ type: 'CLOSE_TRADE', contractId }));
    }
    
    setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PING' }));
    }, 30000);
  <\/script>
</body>
</html>`;
}
