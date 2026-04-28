const vscode = require('vscode');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const AUTH_ENDPOINT = 'https://auth.openai.com/oauth/authorize';
const TOKEN_ENDPOINT = 'https://auth.openai.com/oauth/token';
const DEFAULT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const DEFAULT_CALLBACK_PORT = 1455;
const DEFAULT_REDIRECT_PATH = '/auth/callback';
const CODEX_API_URL = 'https://chatgpt.com/backend-api/codex/responses';
const CODEX_TEST_MODEL = 'gpt-5.4';
const CODEX_VERSION = '0.104.0';
const CODEX_USER_AGENT = 'codex_cli_rs/0.104.0';
const OAUTH_SCOPE = 'openid profile email offline_access';
const REFRESH_SCOPE = 'openid profile email';

const SECRET_KEYS = {
  accessToken: 'codexQuery.accessToken',
  refreshToken: 'codexQuery.refreshToken',
  expiresAt: 'codexQuery.expiresAt',
  idToken: 'codexQuery.idToken',
  email: 'codexQuery.email',
  accountId: 'codexQuery.accountId',
  planType: 'codexQuery.planType'
};

let statusBar;
let refreshStatusBar;
let output;
let lastQuota;
let refreshTimer;
let treeProvider;

class CodexQueryTreeProvider {
  constructor() {
    this._onDidChangeTreeData = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._onDidChangeTreeData.event;
    this.state = 'loggedOut';
    this.snapshot = null;
    this.error = '';
  }

  setLoading() {
    this.state = 'loading';
    this.error = '';
    this.refresh();
  }

  setLoggedOut() {
    this.state = 'loggedOut';
    this.snapshot = null;
    this.error = '';
    this.refresh();
  }

  setError(error) {
    this.state = 'error';
    this.error = String((error && error.message) || error || 'Unknown error');
    this.refresh();
  }

  setSnapshot(snapshot) {
    this.state = 'ready';
    this.snapshot = snapshot;
    this.error = '';
    this.refresh();
  }

  refresh() {
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(item) {
    return item;
  }

  getChildren() {
    if (this.state === 'loading') {
      return [treeItem('Refreshing...', '', 'sync')];
    }

    if (this.state === 'error') {
      return [
        treeItem('Refresh failed', this.error, 'warning', 'codexQuery.refresh'),
        treeItem('Login again', '', 'sign-in', 'codexQuery.login')
      ];
    }

    if (this.state === 'loggedOut' || !this.snapshot) {
      return [
        treeItem('Not logged in', 'click to login', 'account', 'codexQuery.login')
      ];
    }

    const snapshot = this.snapshot;
    const items = [
      treeItem(snapshot.email || 'Account', snapshot.planType || '-', 'account')
    ];

    if (snapshot.fiveHour) {
      items.push(treeItem('5h Window', formatWindowDescription(snapshot.fiveHour), 'pulse'));
    }
    if (snapshot.sevenDay) {
      items.push(treeItem('7d Window', formatWindowDescription(snapshot.sevenDay), 'calendar'));
    }
    if (!snapshot.fiveHour && !snapshot.sevenDay) {
      items.push(treeItem('Quota', 'no quota headers returned', 'info'));
    }

    items.push(treeItem('Updated', snapshot.updatedAt.toLocaleTimeString(), 'clock'));
    return items;
  }
}

function treeItem(label, description, icon, command) {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  item.description = description;
  item.tooltip = description ? `${label}: ${description}` : label;
  item.iconPath = new vscode.ThemeIcon(icon);
  if (command) {
    item.command = { command, title: label };
  }
  return item;
}

function activate(context) {
  output = vscode.window.createOutputChannel('Codex-query');
  treeProvider = new CodexQueryTreeProvider();
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'codexQuery.showDetails';
  statusBar.tooltip = 'Codex-query. Click to show details.';
  statusBar.text = '$(account) Codex-query';
  statusBar.show();

  refreshStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  refreshStatusBar.command = 'codexQuery.refresh';
  refreshStatusBar.tooltip = 'Refresh Codex-query quota.';
  refreshStatusBar.text = '$(refresh) Refresh';
  refreshStatusBar.show();

  context.subscriptions.push(output, statusBar, refreshStatusBar);
  context.subscriptions.push(vscode.window.registerTreeDataProvider('codexQueryView', treeProvider));
  context.subscriptions.push(vscode.commands.registerCommand('codexQuery.login', () => login(context)));
  context.subscriptions.push(vscode.commands.registerCommand('codexQuery.refresh', () => refreshQuota(context, true)));
  context.subscriptions.push(vscode.commands.registerCommand('codexQuery.showDetails', () => showDetails(context)));
  context.subscriptions.push(vscode.commands.registerCommand('codexQuery.logout', () => logout(context)));

  initialize(context).catch((error) => {
    setLoggedOutStatus();
    output.appendLine(`[${new Date().toLocaleString()}] initialize failed: ${error.message || error}`);
  });
  scheduleRefresh(context);

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('codexQuery.refreshIntervalMinutes')) {
      scheduleRefresh(context);
    }
  }));
}

async function initialize(context) {
  const refreshToken = await context.secrets.get(SECRET_KEYS.refreshToken);
  if (refreshToken) {
    const ok = await refreshQuota(context, false);
    if (!ok) {
      await promptLogin(context, 'Codex-query current login is invalid or quota query failed. Login again?', 'Login again');
    }
    return;
  }

  setLoggedOutStatus();
  await promptLogin(context, 'Codex-query has not logged in yet. Login to query credits and quota.', 'Login');
}

async function promptLogin(context, message, action) {
  const choice = await vscode.window.showInformationMessage(message, action);
  if (choice === action) {
    await login(context);
  }
}

function deactivate() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
}

async function login(context) {
  const preferredPort = getConfig().get('callbackPort', DEFAULT_CALLBACK_PORT);
  const state = crypto.randomBytes(24).toString('hex');
  const pkce = generatePKCE();
  const server = await startCallbackServer(preferredPort, state, DEFAULT_REDIRECT_PATH);
  const redirectUri = `http://localhost:${server.port}${DEFAULT_REDIRECT_PATH}`;
  const authUrl = buildAuthUrl(state, redirectUri, pkce.codeChallenge);

  try {
    treeProvider.setLoading();
    statusBar.text = '$(sync~spin) Codex-query';
    await vscode.env.openExternal(vscode.Uri.parse(authUrl));
    vscode.window.showInformationMessage('Browser opened for Codex-query login. Finish OAuth in the browser.');

    const callback = await withTimeout(server.callback, 5 * 60 * 1000, 'OAuth callback timed out');
    const token = await exchangeCodeForTokens(callback.code, redirectUri, pkce.codeVerifier);
    await storeTokenResponse(context, token);

    const accessToken = token.access_token;
    await storeIdentityFromIDToken(context, token.id_token);

    const email = await context.secrets.get(SECRET_KEYS.email);
    vscode.window.showInformationMessage(`Codex-query login successful${email ? `: ${email}` : ''}`);
    await refreshQuota(context, true);
  } finally {
    server.close();
  }
}

async function refreshQuota(context, showErrors) {
  setRefreshButtonBusy(true);
  try {
    const hasToken = await context.secrets.get(SECRET_KEYS.refreshToken);
    if (!hasToken) {
      setLoggedOutStatus();
      if (showErrors) {
        const choice = await vscode.window.showInformationMessage('Codex-query is not logged in.', 'Login');
        if (choice === 'Login') {
          await login(context);
        }
      }
      return false;
    }

    treeProvider.setLoading();
    statusBar.text = '$(sync~spin) Codex-query';
    const accessToken = await getFreshAccessToken(context);
    const accountId = await context.secrets.get(SECRET_KEYS.accountId);
    const quotaHeaders = await probeCodexQuota(accessToken, accountId);

    lastQuota = buildQuotaSnapshot({
      email: await context.secrets.get(SECRET_KEYS.email),
      planType: await context.secrets.get(SECRET_KEYS.planType),
      accountId,
      quotaHeaders
    });

    statusBar.text = formatStatusText(lastQuota);
    statusBar.tooltip = formatTooltip(lastQuota);
    statusBar.command = 'codexQuery.showDetails';
    treeProvider.setSnapshot(lastQuota);
    writeDetails(lastQuota);
    return true;
  } catch (error) {
    statusBar.text = '$(warning) Codex-query Error';
    statusBar.tooltip = String(error.message || error);
    treeProvider.setError(error);
    output.appendLine(`[${new Date().toLocaleString()}] refresh failed: ${error.message || error}`);
    if (showErrors) {
      vscode.window.showErrorMessage(`Codex-query refresh failed: ${error.message || error}`);
    }
    return false;
  } finally {
    setRefreshButtonBusy(false);
  }
}

async function showDetails(context) {
  if (!lastQuota) {
    await refreshQuota(context, true);
  }
  if (lastQuota) {
    writeDetails(lastQuota);
    output.show(true);
  }
}

async function logout(context) {
  await Promise.all([
    SECRET_KEYS.accessToken,
    SECRET_KEYS.refreshToken,
    SECRET_KEYS.expiresAt,
    SECRET_KEYS.idToken,
    SECRET_KEYS.email,
    SECRET_KEYS.accountId,
    SECRET_KEYS.planType
  ].map((key) => context.secrets.delete(key)));
  lastQuota = null;
  setLoggedOutStatus();
  output.appendLine(`[${new Date().toLocaleString()}] logged out`);
  vscode.window.showInformationMessage('Codex-query logged out.');
}

function generatePKCE() {
  const codeVerifier = crypto.randomBytes(64).toString('hex');
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());
  return { codeVerifier, codeChallenge };
}

function base64UrlEncode(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function buildAuthUrl(state, redirectUri, codeChallenge) {
  const clientId = getClientId();
  const url = new URL(AUTH_ENDPOINT);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', OAUTH_SCOPE);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'login');
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  return url.toString();
}

async function startCallbackServer(preferredPort, expectedState, callbackPath) {
  let resolveCallback;
  let rejectCallback;
  const callback = new Promise((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const createServer = () => http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== callbackPath) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const code = (reqUrl.searchParams.get('code') || '').trim();
    const state = (reqUrl.searchParams.get('state') || '').trim();
    const oauthError = (reqUrl.searchParams.get('error') || '').trim();

    if (oauthError) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Login failed</h1><p>You can close this window.</p>');
      rejectCallback(new Error(`OAuth error: ${oauthError}`));
      return;
    }

    if (state !== expectedState) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Login failed</h1><p>Invalid state.</p>');
      rejectCallback(new Error('OAuth state mismatch'));
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>Login failed</h1><p>Missing authorization code.</p>');
      rejectCallback(new Error('OAuth callback missing code'));
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>Login successful</h1><p>You can close this window.</p>');
    resolveCallback({ code });
  });

  let server = createServer();
  try {
    const port = await listen(server, preferredPort || DEFAULT_CALLBACK_PORT);
    return {
      port,
      callback,
      close: () => server.close()
    };
  } catch (error) {
    server.close();
    if (error.code === 'EADDRINUSE') {
      throw new Error(`OAuth callback port ${preferredPort} is already in use. Close the app using it and try again.`);
    }
    throw error;
  }
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const address = server.address();
      resolve(typeof address === 'object' && address ? address.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, 'localhost');
  });
}

async function exchangeCodeForTokens(code, redirectUri, codeVerifier) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: getClientId(),
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier
  }).toString();

  return requestJson('POST', TOKEN_ENDPOINT, {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body
  });
}

async function getFreshAccessToken(context) {
  const accessToken = await context.secrets.get(SECRET_KEYS.accessToken);
  const expiresAtRaw = await context.secrets.get(SECRET_KEYS.expiresAt);
  const expiresAt = Number(expiresAtRaw || 0);
  if (accessToken && expiresAt && Date.now() < expiresAt - 30000) {
    return accessToken;
  }

  const refreshToken = await context.secrets.get(SECRET_KEYS.refreshToken);
  if (!refreshToken) {
    throw new Error('Missing refresh_token. Run "Codex-query: Login" first.');
  }

  const body = new URLSearchParams({
    client_id: getClientId(),
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
    scope: REFRESH_SCOPE
  }).toString();

  const token = await requestJson('POST', TOKEN_ENDPOINT, {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body
  });
  await storeTokenResponse(context, token, refreshToken);
  await storeIdentityFromIDToken(context, token.id_token);
  return token.access_token;
}

async function storeTokenResponse(context, token, previousRefreshToken) {
  if (!token || !token.access_token) {
    throw new Error('Token response missing access_token');
  }
  await context.secrets.store(SECRET_KEYS.accessToken, token.access_token);

  const refreshToken = token.refresh_token || previousRefreshToken;
  if (refreshToken) {
    await context.secrets.store(SECRET_KEYS.refreshToken, refreshToken);
  }

  const expiresIn = Number(token.expires_in || 3600);
  await context.secrets.store(SECRET_KEYS.expiresAt, String(Date.now() + expiresIn * 1000));
  if (token.id_token) {
    await context.secrets.store(SECRET_KEYS.idToken, token.id_token);
  }
}

async function storeIdentityFromIDToken(context, idToken) {
  const claims = decodeJwtPayload(idToken);
  if (!claims) {
    return;
  }
  if (claims.email) {
    await context.secrets.store(SECRET_KEYS.email, String(claims.email));
  }
  const auth = claims['https://api.openai.com/auth'] || {};
  if (auth.chatgpt_account_id) {
    await context.secrets.store(SECRET_KEYS.accountId, String(auth.chatgpt_account_id));
  }
  if (auth.chatgpt_plan_type) {
    await context.secrets.store(SECRET_KEYS.planType, String(auth.chatgpt_plan_type));
  }
}

function decodeJwtPayload(token) {
  if (!token) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length < 2) {
    return null;
  }
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=');
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

async function probeCodexQuota(accessToken, accountId) {
  const model = getConfig().get('probeModel', CODEX_TEST_MODEL) || CODEX_TEST_MODEL;
  const payload = {
    model,
    input: [
      {
        role: 'user',
        content: [
          {
            type: 'input_text',
            text: 'hi'
          }
        ]
      }
    ],
    stream: true,
    store: false,
    instructions: 'You are a helpful assistant.'
  };

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'OpenAI-Beta': 'responses=experimental',
    Originator: 'codex_cli_rs',
    Version: CODEX_VERSION,
    'User-Agent': CODEX_USER_AGENT
  };
  if (accountId) {
    headers['chatgpt-account-id'] = accountId;
  }

  const response = await requestRaw('POST', CODEX_API_URL, {
    headers,
    body: JSON.stringify(payload),
    timeoutMs: 20000
  });
  const parsed = parseCodexRateLimitHeaders(response.headers);
  if (parsed) {
    return parsed;
  }
  if (response.statusCode < 200 || response.statusCode >= 300) {
    throw new Error(`Codex quota probe returned HTTP ${response.statusCode}: ${response.text.slice(0, 500)}`);
  }
  return {};
}

function parseCodexRateLimitHeaders(headers) {
  const primary = parseWindow(headers, 'primary');
  const secondary = parseWindow(headers, 'secondary');
  if (!primary && !secondary) {
    return null;
  }
  return normalizeCodexWindows(primary, secondary);
}

function parseWindow(headers, name) {
  const used = headerNumber(headers, `x-codex-${name}-used-percent`);
  const resetAfter = headerNumber(headers, `x-codex-${name}-reset-after-seconds`);
  const minutes = headerNumber(headers, `x-codex-${name}-window-minutes`);
  if (used === null && resetAfter === null && minutes === null) {
    return null;
  }
  return { used, resetAfter, minutes };
}

function headerNumber(headers, key) {
  const value = headers[key.toLowerCase()];
  if (value === undefined) {
    return null;
  }
  const text = Array.isArray(value) ? value[0] : value;
  const parsed = Number.parseFloat(String(text));
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizeCodexWindows(primary, secondary) {
  let fiveHour = null;
  let sevenDay = null;
  const assign = (win) => {
    if (!win) {
      return;
    }
    if (win.minutes !== null && win.minutes <= 360) {
      fiveHour = win;
    } else if (win.minutes !== null) {
      sevenDay = win;
    } else if (!sevenDay) {
      sevenDay = win;
    } else {
      fiveHour = win;
    }
  };
  assign(primary);
  assign(secondary);
  if (!fiveHour && secondary) {
    fiveHour = secondary;
  }
  if (!sevenDay && primary) {
    sevenDay = primary;
  }
  return { fiveHour, sevenDay };
}

function buildQuotaSnapshot({ email, planType, accountId, quotaHeaders }) {
  const now = new Date();
  return {
    updatedAt: now,
    email: email || '',
    planType: planType || '',
    accountId: accountId || '',
    fiveHour: buildWindowSnapshot(quotaHeaders && quotaHeaders.fiveHour, now),
    sevenDay: buildWindowSnapshot(quotaHeaders && quotaHeaders.sevenDay, now)
  };
}

function buildWindowSnapshot(raw, now) {
  if (!raw) {
    return null;
  }
  const resetAt = raw.resetAfter !== null ? new Date(now.getTime() + raw.resetAfter * 1000) : null;
  return {
    usedPercent: raw.used,
    resetAfterSeconds: raw.resetAfter,
    windowMinutes: raw.minutes,
    resetAt
  };
}

function writeDetails(snapshot) {
  output.clear();
  output.appendLine(`Updated: ${snapshot.updatedAt.toLocaleString()}`);
  output.appendLine(`Email: ${snapshot.email || '-'}`);
  output.appendLine(`Plan: ${snapshot.planType || '-'}`);
  output.appendLine(`Account ID: ${snapshot.accountId || '-'}`);
  output.appendLine('');
  output.appendLine('Codex Quota');
  output.appendLine(`- 5h: ${formatWindowDescription(snapshot.fiveHour)}`);
  output.appendLine(`- 7d: ${formatWindowDescription(snapshot.sevenDay)}`);
}

function formatStatusText(snapshot) {
  const parts = ['$(dashboard) Codex-query'];
  if (snapshot.fiveHour && snapshot.fiveHour.usedPercent !== null) {
    parts.push(`5h ${formatNumber(snapshot.fiveHour.usedPercent)}%`);
  }
  if (snapshot.sevenDay && snapshot.sevenDay.usedPercent !== null) {
    parts.push(`7d ${formatNumber(snapshot.sevenDay.usedPercent)}%`);
  }
  if (parts.length === 1 && snapshot.planType) {
    parts.push(snapshot.planType);
  }
  return parts.join(' ');
}

function formatTooltip(snapshot) {
  return [
    'Codex-query',
    `Email: ${snapshot.email || '-'}`,
    `Plan: ${snapshot.planType || '-'}`,
    `5h: ${formatWindowDescription(snapshot.fiveHour)}`,
    `7d: ${formatWindowDescription(snapshot.sevenDay)}`,
    `Updated: ${snapshot.updatedAt.toLocaleString()}`
  ].join('\n');
}

function formatWindowDescription(window) {
  if (!window) {
    return '-';
  }
  const used = window.usedPercent !== null ? `${formatNumber(window.usedPercent)}% used` : 'unknown';
  const reset = window.resetAt ? `reset ${window.resetAt.toLocaleString()}` : 'reset unknown';
  return `${used}, ${reset}`;
}

function requestRaw(method, urlString, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'http:' ? http : https;
    const body = options.body;
    const headers = Object.assign({}, options.headers || {});
    if (body !== undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const req = transport.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers || {},
          text: Buffer.concat(chunks).toString('utf8')
        });
      });
    });

    req.on('error', reject);
    req.setTimeout(options.timeoutMs || 15000, () => {
      req.destroy(new Error(`Request timed out: ${urlString}`));
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function requestJson(method, urlString, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const transport = url.protocol === 'http:' ? http : https;
    const body = options.body;
    const headers = Object.assign({}, options.headers || {});
    if (body !== undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const req = transport.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const error = new Error(`HTTP ${res.statusCode}: ${text.slice(0, 1000)}`);
          error.statusCode = res.statusCode;
          error.body = text;
          reject(error);
          return;
        }
        if (!text.trim()) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch (error) {
          reject(new Error(`Invalid JSON from ${urlString}: ${error.message}`));
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(options.timeoutMs || 15000, () => {
      req.destroy(new Error(`Request timed out: ${urlString}`));
    });
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function ensureClientSecret(context) {
  const saved = await context.secrets.get(SECRET_KEYS.clientSecret);
  if (saved) {
    return saved;
  }

  const envValue = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  if (envValue && envValue.trim()) {
    const trimmed = envValue.trim();
    await context.secrets.store(SECRET_KEYS.clientSecret, trimmed);
    return trimmed;
  }

  await setClientSecret(context);
  const afterPrompt = await context.secrets.get(SECRET_KEYS.clientSecret);
  if (!afterPrompt) {
    throw new Error('OAuth client_secret is required for token exchange');
  }
  return afterPrompt;
}

function getClientId() {
  return getConfig().get('clientId', DEFAULT_CLIENT_ID) || DEFAULT_CLIENT_ID;
}

function getApiBaseUrls() {
  const urls = getConfig().get('apiBaseUrls', []);
  if (Array.isArray(urls) && urls.length > 0) {
    return urls.map((url) => String(url).trim()).filter(Boolean);
  }
  return [
    'https://cloudcode-pa.googleapis.com',
    'https://daily-cloudcode-pa.sandbox.googleapis.com'
  ];
}

function getConfig() {
  return vscode.workspace.getConfiguration('codexQuery');
}

function getUserAgent() {
  return `antigravity/${process.env.ANTIGRAVITY_USER_AGENT_VERSION || '1.21.9'} windows/amd64`;
}

function scheduleRefresh(context) {
  if (refreshTimer) {
    clearInterval(refreshTimer);
  }
  const minutes = Math.max(1, Number(getConfig().get('refreshIntervalMinutes', 15)) || 15);
  refreshTimer = setInterval(() => {
    refreshQuota(context, false).catch(() => {});
  }, minutes * 60 * 1000);
}

function setLoggedOutStatus() {
  statusBar.text = '$(account) Codex-query';
  statusBar.tooltip = 'Run "Codex-query: Login" to authorize.';
  statusBar.command = 'codexQuery.login';
  if (treeProvider) {
    treeProvider.setLoggedOut();
  }
}

function setRefreshButtonBusy(isBusy) {
  if (!refreshStatusBar) {
    return;
  }
  refreshStatusBar.text = isBusy ? '$(sync~spin) Refresh' : '$(refresh) Refresh';
  refreshStatusBar.tooltip = isBusy ? 'Refreshing Codex-query quota...' : 'Refresh Codex-query quota.';
}

function shortModelName(modelId) {
  if (modelId.includes('gemini-3-pro')) {
    return 'G3 Pro';
  }
  if (modelId.includes('gemini-3-flash')) {
    return 'G3 Flash';
  }
  if (modelId.includes('gemini-2.5-pro')) {
    return 'G2.5 Pro';
  }
  if (modelId.includes('sonnet')) {
    return 'Sonnet';
  }
  return modelId;
}

function formatNumber(value) {
  if (!Number.isFinite(value)) {
    return '0';
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, message) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timeoutId));
}

module.exports = {
  activate,
  deactivate
};
