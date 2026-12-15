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
  accounts: [],           // Lista de cuentas (demo + real)
  selectedAccountId: null, // Cuenta seleccionada por el usuario
  derivWs: null,          // WebSocket con Deriv
  balance: null,          // Saldo actual
  isConnected: false,     // Estado de conexión con Deriv
  reconnectAttempts: 0,   // Intentos de reconexión
  logs: []                // Log de eventos
};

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
// API DERIV
// ==========================================
async function loadAccounts() {
  try {
    log('🔄 Cargando cuentas desde Deriv...');
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
      headers: {
        'Authorization': `Bearer ${DERIV_PAT}`,
        'Deriv-App-ID': DERIV_APP_ID
      }
    });
    
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    
    const data = await res.json();
    let accountsList = [];
    
    if (data.accounts && Array.isArray(data.accounts)) accountsList = data.accounts;
    else if (data.data && Array.isArray(data.data)) accountsList = data.data;
    else if (data.authorize && data.authorize.account_list) accountsList = data.authorize.account_list;
    
    if (accountsList.length === 0) {
      throw new Error('No se encontraron cuentas');
    }
    
    // Normalizar formato
    state.accounts = accountsList.map(acc => ({
      id: acc.loginid || acc.account_id || acc.id,
      type: acc.account_type || acc.type || 'unknown',
      balance: parseFloat(acc.balance || 0),
      currency: acc.currency || 'USD',
      status: acc.status || 'active'
    }));
    
    log(`✅ ${state.accounts.length} cuentas cargadas`);
    state.accounts.forEach(acc => {
      log(`   • ${acc.type.toUpperCase()}: ${acc.id} - $${acc.balance} ${acc.currency}`);
    });
    
    broadcast({ type: 'ACCOUNTS_LOADED', accounts: state.accounts });
    return true;
  } catch (error) {
    log(`❌ Error cargando cuentas: ${error.message}`, 'error');
    return false;
  }
}

async function getPrivateUrl(accountId) {
  try {
    log(`🔑 Obteniendo URL privada para ${accountId}...`);
    const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${DERIV_PAT}`,
        'Deriv-App-ID': DERIV_APP_ID,
        'Content-Type': 'application/json'
      }
    });
    
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    
    const data = await res.json();
    const url = data.data?.url;
    
    if (!url) {
      throw new Error('URL privada no disponible en la respuesta');
    }
    
    log(`✅ URL privada obtenida`);
    return url;
  } catch (error) {
    log(`❌ Error obteniendo URL: ${error.message}`, 'error');
    throw error;
  }
}

// ==========================================
// CONEXIÓN A DERIV
// ==========================================
async function connectToDeriv(accountId) {
  // Cerrar conexión anterior si existe
  if (state.derivWs) {
    if (state.derivWs.readyState === WebSocket.OPEN) {
      state.derivWs.close();
    }
    state.derivWs = null;
  }
  
  state.selectedAccountId = accountId;
  state.isConnected = false;
  state.balance = null;
  
  log(`🎯 Conectando a cuenta: ${accountId}`);
  
  try {
    const privateUrl = await getPrivateUrl(accountId);
    
    log(`🔗 Estableciendo WebSocket...`);
    state.derivWs = new WebSocket(privateUrl, {
      headers: { 'Deriv-App-ID': DERIV_APP_ID }
    });
    
    state.derivWs.on('open', () => {
      log(`🟢 Conectado a Deriv (${accountId})`);
      state.isConnected = true;
      state.reconnectAttempts = 0;
      
      // Suscribirse al balance en tiempo real
      state.derivWs.send(JSON.stringify({
        balance: 1,
        subscribe: 1
      }));
      
      broadcast({ type: 'CONNECTED', accountId });
    });
    
    state.derivWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        handleDerivMessage(msg);
      } catch (err) {
        log(`⚠️ Error parseando mensaje: ${err.message}`, 'warn');
      }
    });
    
    state.derivWs.on('close', () => {
      log(`🔴 Desconectado de Deriv`, 'warn');
      state.isConnected = false;
      broadcast({ type: 'DISCONNECTED' });
      
      // Reconexión automática (máximo 5 intentos)
      if (state.reconnectAttempts < 5 && state.selectedAccountId) {
        state.reconnectAttempts++;
        log(`🔄 Reconectando... (intento ${state.reconnectAttempts}/5)`);
        setTimeout(() => connectToDeriv(state.selectedAccountId), 3000);
      } else if (state.reconnectAttempts >= 5) {
        log(`❌ Máximo de intentos de reconexión alcanzado`, 'error');
      }
    });
    
    state.derivWs.on('error', (err) => {
      log(`❌ Error WebSocket: ${err.message}`, 'error');
    });
    
  } catch (error) {
    log(`❌ Error conectando: ${error.message}`, 'error');
    broadcast({ type: 'CONNECTION_ERROR', message: error.message });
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
  log('🔌 Desconectado manualmente');
  broadcast({ type: 'DISCONNECTED' });
}

// ==========================================
// MANEJO DE MENSAJES DE DERIV
// ==========================================
function handleDerivMessage(msg) {
  // Balance en tiempo real
  if (msg.msg_type === 'balance') {
    const newBalance = parseFloat(msg.balance.balance);
    const currency = msg.balance.currency;
    const loginid = msg.balance.loginid;
    
    const changed = state.balance !== null && state.balance !== newBalance;
    state.balance = newBalance;
    
    log(`💰 Balance: $${newBalance.toFixed(2)} ${currency} (${loginid})${changed ? ' [CAMBIO]' : ''}`);
    broadcast({ type: 'BALANCE_UPDATE', balance: newBalance, currency, loginid });
  }
  
  // Ping/Pong (keep-alive)
  if (msg.ping !== undefined) {
    state.derivWs.send(JSON.stringify({ pong: 1 }));
  }
  
  // Otros mensajes (log para debugging)
  if (msg.msg_type && !['balance', 'ping'].includes(msg.msg_type)) {
    log(`📨 ${msg.msg_type}`);
  }
}

// ==========================================
// SERVIDOR HTTP (sirve el panel HTML)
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

// ==========================================
// SERVIDOR WEBSOCKET (comunicación con el panel)
// ==========================================
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  log('📱 Panel conectado');
  
  // Enviar estado inicial al panel
  ws.send(JSON.stringify({
    type: 'INITIAL_STATE',
    accounts: state.accounts,
    selectedAccountId: state.selectedAccountId,
    isConnected: state.isConnected,
    balance: state.balance,
    logs: state.logs
  }));
  
  ws.on('message', async (msg) => {
    try {
      const data = JSON.parse(msg.toString());
      
      if (data.type === 'LOAD_ACCOUNTS') {
        await loadAccounts();
      }
      else if (data.type === 'CONNECT') {
        if (!data.accountId) {
          log('⚠️ No se seleccionó cuenta', 'warn');
          return;
        }
        await connectToDeriv(data.accountId);
      }
      else if (data.type === 'DISCONNECT') {
        disconnectFromDeriv();
      }
      else if (data.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG' }));
      }
    } catch (err) {
      log(`❌ Error procesando mensaje: ${err.message}`, 'error');
    }
  });
  
  ws.on('close', () => {
    log('📱 Panel desconectado');
  });
});

// ==========================================
// INICIO DEL SERVIDOR
// ==========================================
server.listen(PORT, () => {
  console.log(`\n╔══════════════════════════════════════════╗`);
  console.log(`║  🚀 Servidor Deriv iniciado              ║`);
  console.log(`║  🌐 Puerto: ${PORT}                          ║`);
  console.log(`║  📊 Panel: http://localhost:${PORT}/         ║`);
  console.log(`╚══════════════════════════════════════════╝\n`);
  
  // Cargar cuentas automáticamente al iniciar
  loadAccounts();
});

// ==========================================
// HTML DEL PANEL (minimalista)
// ==========================================
function getHTML() {
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Deriv Connection Manager</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: 'Segoe UI', sans-serif; }
    body {
      background: #0d1117;
      color: #c9d1d9;
      padding: 20px;
      min-height: 100vh;
    }
    .container {
      max-width: 600px;
      margin: 0 auto;
    }
    h1 {
      color: #58a6ff;
      text-align: center;
      margin-bottom: 30px;
      font-size: 24px;
    }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 8px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .card h2 {
      color: #58a6ff;
      font-size: 14px;
      margin-bottom: 15px;
      text-transform: uppercase;
      letter-spacing: 1px;
    }
    .status-indicator {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      padding: 15px;
      border-radius: 6px;
      font-weight: bold;
      font-size: 16px;
      margin-bottom: 15px;
    }
    .status-connected {
      background: rgba(46, 160, 67, 0.2);
      color: #2ea043;
      border: 1px solid #2ea043;
    }
    .status-disconnected {
      background: rgba(218, 54, 51, 0.2);
      color: #da3633;
      border: 1px solid #da3633;
    }
    .status-connecting {
      background: rgba(210, 153, 34, 0.2);
      color: #d29922;
      border: 1px solid #d29922;
    }
    .dot {
      width: 12px;
      height: 12px;
      border-radius: 50%;
      background: currentColor;
      animation: pulse 1.5s infinite;
    }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }
    select, button {
      width: 100%;
      padding: 12px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #c9d1d9;
      font-size: 14px;
      cursor: pointer;
      margin-bottom: 10px;
    }
    select:focus {
      outline: none;
      border-color: #58a6ff;
    }
    button {
      font-weight: bold;
      transition: all 0.2s;
    }
    button:hover:not(:disabled) {
      transform: translateY(-1px);
    }
    button:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
    .btn-connect {
      background: #2ea043;
      color: white;
      border-color: #2ea043;
    }
    .btn-connect:hover:not(:disabled) {
      background: #3fb950;
    }
    .btn-disconnect {
      background: #da3633;
      color: white;
      border-color: #da3633;
    }
    .btn-disconnect:hover:not(:disabled) {
      background: #f85149;
    }
    .btn-reload {
      background: #58a6ff;
      color: white;
      border-color: #58a6ff;
    }
    .btn-reload:hover:not(:disabled) {
      background: #79b8ff;
    }
    .balance-display {
      text-align: center;
      padding: 20px;
      background: #0d1117;
      border-radius: 6px;
      margin-bottom: 15px;
    }
    .balance-label {
      font-size: 12px;
      color: #8b949e;
      text-transform: uppercase;
      letter-spacing: 1px;
    }
    .balance-value {
      font-size: 32px;
      font-weight: bold;
      color: #2ea043;
      margin-top: 5px;
      font-family: 'Courier New', monospace;
    }
    .account-info {
      font-size: 12px;
      color: #8b949e;
      text-align: center;
      margin-top: 5px;
    }
    .log-container {
      background: #010409;
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 10px;
      height: 300px;
      overflow-y: auto;
      font-family: 'Courier New', monospace;
      font-size: 11px;
    }
    .log-entry {
      padding: 3px 5px;
      margin-bottom: 2px;
      border-left: 3px solid #30363d;
      padding-left: 8px;
    }
    .log-info { border-color: #58a6ff; color: #58a6ff; }
    .log-success { border-color: #2ea043; color: #2ea043; }
    .log-error { border-color: #da3633; color: #da3633; }
    .log-warn { border-color: #d29922; color: #d29922; }
    .btn-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }
  </style>
</head>
<body>
  <div class="container">
    <h1>🔌 Deriv Connection Manager</h1>
    
    <!-- Estado de Conexión -->
    <div class="card">
      <h2>Estado</h2>
      <div id="statusIndicator" class="status-indicator status-disconnected">
        <span class="dot"></span>
        <span id="statusText">Desconectado</span>
      </div>
    </div>
    
    <!-- Saldo -->
    <div class="card">
      <h2>Saldo</h2>
      <div class="balance-display">
        <div class="balance-label">Balance Actual</div>
        <div class="balance-value" id="balanceValue">$0.00</div>
        <div class="account-info" id="accountInfo">Sin cuenta seleccionada</div>
      </div>
    </div>
    
    <!-- Selección de Cuenta -->
    <div class="card">
      <h2>Cuenta</h2>
      <select id="accountSelect">
        <option value="">Cargando cuentas...</option>
      </select>
      <div class="btn-row">
        <button class="btn-reload" onclick="reloadAccounts()">🔄 Recargar</button>
        <button class="btn-connect" id="btnConnect" onclick="connect()" disabled>Conectar</button>
      </div>
      <button class="btn-disconnect" id="btnDisconnect" onclick="disconnect()" disabled style="margin-top: 5px;">Desconectar</button>
    </div>
    
    <!-- Log -->
    <div class="card">
      <h2>Log de Eventos</h2>
      <div class="log-container" id="logContainer"></div>
    </div>
  </div>
  
  <script>
    const ws = new WebSocket('wss://' + window.location.host);
    let connectionState = 'disconnected'; // 'disconnected', 'connecting', 'connected'
    
    // ==========================================
    // WEBSOCKET CON EL SERVIDOR
    // ==========================================
    ws.onopen = () => {
      addLog('✅ Conectado al servidor', 'success');
    };
    
    ws.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        handleServerMessage(data);
      } catch (err) {
        console.error('Error:', err);
      }
    };
    
    ws.onclose = () => {
      addLog('🔌 Desconectado del servidor', 'warn');
      setTimeout(() => {
        window.location.reload();
      }, 3000);
    };
    
    ws.onerror = (err) => {
      addLog('❌ Error de conexión con el servidor', 'error');
    };
    
    // ==========================================
    // MANEJO DE MENSAJES
    // ==========================================
    function handleServerMessage(data) {
      if (data.type === 'INITIAL_STATE') {
        // Estado inicial al conectar
        if (data.accounts && data.accounts.length > 0) {
          populateAccounts(data.accounts);
        }
        if (data.isConnected) {
          setConnectionState('connected', data.selectedAccountId);
          if (data.balance !== null) {
            updateBalance(data.balance);
          }
        }
        if (data.logs) {
          data.logs.slice().reverse().forEach(entry => {
            addLog(entry.msg, entry.type, false);
          });
        }
      }
      else if (data.type === 'ACCOUNTS_LOADED') {
        populateAccounts(data.accounts);
      }
      else if (data.type === 'CONNECTED') {
        setConnectionState('connected', data.accountId);
      }
      else if (data.type === 'DISCONNECTED') {
        setConnectionState('disconnected');
      }
      else if (data.type === 'BALANCE_UPDATE') {
        updateBalance(data.balance, data.currency, data.loginid);
      }
      else if (data.type === 'CONNECTION_ERROR') {
        addLog('❌ ' + data.message, 'error');
        setConnectionState('disconnected');
      }
      else if (data.type === 'LOG') {
        addLog(data.entry.msg, data.entry.type);
      }
    }
    
    // ==========================================
    // FUNCIONES DE UI
    // ==========================================
    function populateAccounts(accounts) {
      const select = document.getElementById('accountSelect');
      select.innerHTML = '<option value="">-- Selecciona una cuenta --</option>';
      
      accounts.forEach(acc => {
        const option = document.createElement('option');
        option.value = acc.id;
        const typeLabel = acc.type === 'demo' ? '🎮 DEMO' : '💼 REAL';
        option.textContent = typeLabel + ' - $' + acc.balance.toFixed(2) + ' ' + acc.currency + ' (' + acc.id + ')';
        select.appendChild(option);
      });
      
      select.onchange = () => {
        const btnConnect = document.getElementById('btnConnect');
        btnConnect.disabled = !select.value || connectionState === 'connected';
      };
      
      addLog('📋 ' + accounts.length + ' cuentas disponibles', 'success');
    }
    
    function setConnectionState(state, accountId = null) {
      connectionState = state;
      const indicator = document.getElementById('statusIndicator');
      const statusText = document.getElementById('statusText');
      const btnConnect = document.getElementById('btnConnect');
      const btnDisconnect = document.getElementById('btnDisconnect');
      const accountSelect = document.getElementById('accountSelect');
      const accountInfo = document.getElementById('accountInfo');
      
      indicator.className = 'status-indicator';
      
      if (state === 'connected') {
        indicator.classList.add('status-connected');
        statusText.textContent = 'Conectado a ' + accountId;
        btnConnect.disabled = true;
        btnDisconnect.disabled = false;
        accountSelect.disabled = true;
        accountInfo.textContent = 'Cuenta: ' + accountId;
      }
      else if (state === 'connecting') {
        indicator.classList.add('status-connecting');
        statusText.textContent = 'Conectando...';
        btnConnect.disabled = true;
        btnDisconnect.disabled = true;
      }
      else {
        indicator.classList.add('status-disconnected');
        statusText.textContent = 'Desconectado';
        btnConnect.disabled = !accountSelect.value;
        btnDisconnect.disabled = true;
        accountSelect.disabled = false;
        accountInfo.textContent = 'Sin cuenta seleccionada';
      }
    }
    
    function updateBalance(balance, currency = 'USD', loginid = null) {
      const balanceEl = document.getElementById('balanceValue');
      balanceEl.textContent = '$' + balance.toFixed(2);
      
      if (loginid) {
        document.getElementById('accountInfo').textContent = 'Cuenta: ' + loginid + ' | ' + currency;
      }
    }
    
    function addLog(msg, type = 'info', sendToServer = true) {
      const container = document.getElementById('logContainer');
      const entry = document.createElement('div');
      entry.className = 'log-entry log-' + type;
      entry.textContent = '[' + new Date().toLocaleTimeString() + '] ' + msg;
      container.insertBefore(entry, container.firstChild);
      
      // Limitar a 50 entradas
      while (container.children.length > 50) {
        container.removeChild(container.lastChild);
      }
    }
    
    // ==========================================
    // ACCIONES
    // ==========================================
    function reloadAccounts() {
      addLog('🔄 Recargando cuentas...', 'info');
      ws.send(JSON.stringify({ type: 'LOAD_ACCOUNTS' }));
    }
    
    function connect() {
      const accountId = document.getElementById('accountSelect').value;
      if (!accountId) {
        addLog('⚠️ Selecciona una cuenta primero', 'warn');
        return;
      }
      
      setConnectionState('connecting');
      addLog('🔗 Conectando a ' + accountId + '...', 'info');
      ws.send(JSON.stringify({ type: 'CONNECT', accountId }));
    }
    
    function disconnect() {
      addLog('🔌 Desconectando...', 'info');
      ws.send(JSON.stringify({ type: 'DISCONNECT' }));
    }
    
    // Mantener conexión viva
    setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'PING' }));
      }
    }, 30000);
  </script>
</body>
</html>`;
}
