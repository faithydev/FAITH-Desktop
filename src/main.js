'use strict';

const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const {
  app, BrowserWindow, Menu, Notification, Tray, dialog, nativeImage, nativeTheme, net, screen, session, shell, clipboard, desktopCapturer, ipcMain,
} = require('electron');
const { resolveConfig } = require('./config');

/**
 * Two editions come from this code: FAITH, for everyone, and FAITH Admin, for the founder, staff and
 * campuses. Admin opens on /console, which sends each person to what their login runs.
 */
const ADMIN = require('../package.json').edition === 'admin' || (!app.isPackaged && process.env.FAITH_EDITION === 'admin');
const NAME = ADMIN ? 'FAITH Admin' : 'FAITH';
const APP_ID = ADMIN ? 'uz.faith.admin' : 'uz.faith.desktop';
const ICON = path.join(__dirname, '..', 'assets', 'icon.png');
const OFFLINE_PAGE = path.join(__dirname, 'offline.html');
const SPLASH_PAGE = path.join(__dirname, 'splash.html');
const PRELOAD = path.join(__dirname, 'preload.js');
const RELEASES = 'https://github.com/fayzziyoxabib-alt/FAITH-Desktop/releases';
/** Started by Windows at sign-in: wait in the tray until the person opens FAITH. */
const START_HIDDEN = process.argv.includes('--hidden');
/** The portable build runs from a temporary copy; this is the .exe the person actually has. */
const EXE_PATH = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const PORTABLE = !!process.env.PORTABLE_EXECUTABLE_DIR;
const SHOW_DEADLINE_MS = 25_000; // a cold server start can take a while; never leave the user staring at the splash longer
const SPLASH_MIN_MS = 450;
/** faith://open?path=/app/... (from the website's "Open the FAITH app" button) opens that page here. */
const PROTOCOL = 'faith';

app.setName(NAME);
app.setAppUserModelId(APP_ID);
// Development runs and tests can use a profile of their own, apart from the installed app's sign-in.
if (!app.isPackaged && process.env.FAITH_PROFILE_DIR) app.setPath('userData', process.env.FAITH_PROFILE_DIR);

// Only one FAITH window set per computer; a second launch focuses the first.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// A plain Chrome user agent: sign-in providers refuse agents that announce an embedded browser.
app.userAgentFallback = app.userAgentFallback
  .replace(/\sElectron\/\S+/i, '')
  .replace(/\sfaith-desktop\/\S+/i, '')
  .replace(/\sFAITH(\s?Admin)?\/\S+/i, '');

const config = resolveConfig(process.argv, process.env, app.getPath('userData'));
/** FAITH opens like an app: on the person's account, or on sign-in when nobody is signed in yet. */
const START_URL = new URL(ADMIN ? '/console' : '/app', config.url).toString();

/** The FAITH page a faith:// link asks for, or null. Only paths on FAITH itself. */
function pageFromLink(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== `${PROTOCOL}:` || u.hostname !== 'open') return null;
    const p = u.searchParams.get('path') || '/app';
    if (!p.startsWith('/') || p.startsWith('//') || p.includes('\\')) return null;
    return new URL(p, config.origin).toString();
  } catch {
    return null;
  }
}
const linkIn = (argv) => argv.map(pageFromLink).find(Boolean) || null;
/** Started from a faith:// link: open that page first. */
const FIRST_URL = linkIn(process.argv) || START_URL;

// Windows opens FAITH for faith:// links (the installer registers it too; this covers the portable .exe).
// The links belong to FAITH itself, not to the admin edition.
if (app.isPackaged && !ADMIN) app.setAsDefaultProtocolClient(PROTOCOL, EXE_PATH, []);
let mainWindow = null;
let splashWindow = null;
let tray = null;
let quitting = false;
let updateReady = null; // the version downloaded and waiting to be installed

/* ---------------------------------------------------------------- URL rules */

function hostAllowedInApp(host) {
  return config.inAppHosts.some((h) => host === h || host.endsWith(`.${h}`));
}

/** May this address load inside a FAITH window? */
function isInApp(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'file:') return path.normalize(decodeURIComponent(u.pathname).replace(/^\/(\w:)/, '$1')) === path.normalize(OFFLINE_PAGE);
    if (u.origin === config.origin) return true;
    return u.protocol === 'https:' && hostAllowedInApp(u.hostname);
  } catch {
    return false;
  }
}

function isSameApp(rawUrl) {
  try { return new URL(rawUrl).origin === config.origin; } catch { return false; }
}

function openExternal(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (['https:', 'http:', 'mailto:', 'tel:'].includes(u.protocol)) shell.openExternal(u.toString());
  } catch { /* ignore malformed links */ }
}

/* ------------------------------------------------------------ window state */

const statePath = () => path.join(app.getPath('userData'), 'window-state.json');

function loadWindowState() {
  const fallback = { width: 1360, height: 860, maximized: false };
  try {
    const s = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    if (![s.width, s.height].every(Number.isFinite)) return fallback;
    if (Number.isFinite(s.x) && Number.isFinite(s.y)) {
      // Drop the saved position if that monitor is gone.
      const area = screen.getDisplayMatching({ x: s.x, y: s.y, width: s.width, height: s.height }).workArea;
      const visible = s.x < area.x + area.width - 80 && s.x + s.width > area.x + 80 && s.y >= area.y - 10 && s.y < area.y + area.height - 80;
      if (!visible) { delete s.x; delete s.y; }
    }
    return { ...fallback, ...s };
  } catch {
    return fallback;
  }
}

function saveWindowState(win) {
  try {
    if (win.isDestroyed() || win.isMinimized()) return;
    const maximized = win.isMaximized() || win.isFullScreen();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    fs.writeFileSync(statePath(), JSON.stringify({ ...bounds, maximized }));
  } catch { /* the next run uses defaults */ }
}

const prefsPath = () => path.join(app.getPath('userData'), 'prefs.json');

function readPrefs() {
  try {
    const p = JSON.parse(fs.readFileSync(prefsPath(), 'utf8'));
    return p && typeof p === 'object' ? p : {};
  } catch {
    return {};
  }
}

function writePrefs(patch) {
  try { fs.writeFileSync(prefsPath(), JSON.stringify({ ...readPrefs(), ...patch })); } catch { /* not worth failing over */ }
}

/** Notifications from the app itself. Kept referenced until closed, or Windows may drop their click. */
const liveNotes = new Set();
function notify(title, body, onClick) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: ICON, silent: true });
  liveNotes.add(n);
  n.on('close', () => liveNotes.delete(n));
  n.on('click', () => { liveNotes.delete(n); if (onClick) onClick(); });
  n.show();
}

/* ------------------------------------------------------------------ windows */

const webPreferences = {
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webviewTag: false,
  spellcheck: false,
  backgroundThrottling: true,
  // Keep compiled page scripts from the first run on, so every later start parses less JavaScript.
  v8CacheOptions: 'bypassHeatCheck',
  // Developer tools could pull lesson video addresses out of the page; only development runs get them.
  devTools: !app.isPackaged,
};

// Screen protection: every FAITH window is excluded from screenshots, screen recording and screen sharing
// (Windows shows it as an empty area to OBS, Game Bar, Snipping Tool, Zoom, Telegram and the like).
// Only a founder's account may capture FAITH, and FAITH's server says whose that is (see checkCapture).
let captureAllowed = false;
app.on('browser-window-created', (_event, win) => win.setContentProtection(!captureAllowed));

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 380,
    height: 380,
    frame: false,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    center: true,
    backgroundColor: '#000000',
    icon: ICON,
    title: NAME,
    webPreferences,
  });
  splashWindow.once('ready-to-show', () => splashWindow && splashWindow.show());
  splashWindow.on('closed', () => { splashWindow = null; });
  splashWindow.loadFile(SPLASH_PAGE);
}

function createMainWindow() {
  const state = loadWindowState();
  const startedAt = Date.now();

  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 380,
    minHeight: 560,
    show: false,
    title: NAME,
    icon: ICON,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    webPreferences: { ...webPreferences, preload: PRELOAD },
  });
  firstShowMaximized = !!state.maximized;

  let shown = false;
  const reveal = () => {
    if (shown || !mainWindow) return;
    shown = true;
    // Started with Windows: load quietly and wait in the tray.
    if (START_HIDDEN && !mainWindow.isVisible()) return;
    const wait = Math.max(0, SPLASH_MIN_MS - (Date.now() - startedAt));
    setTimeout(() => {
      if (!mainWindow) return;
      showMain();
      if (splashWindow) splashWindow.close();
    }, wait);
  };

  const wc = mainWindow.webContents;
  // Show at the first paint of the page rather than after every image and script has loaded.
  mainWindow.once('ready-to-show', reveal);
  wc.once('did-finish-load', reveal);
  wc.on('did-fail-load', (_e, code, description, validatedURL, isMainFrame) => {
    // -3 is an aborted load (a newer navigation replaced it), not a failure.
    if (!isMainFrame || code === -3) return;
    showOffline(validatedURL, `${description} (${code})`);
    reveal();
  });
  wc.on('render-process-gone', (_e, details) => {
    if (details.reason !== 'clean-exit') showOffline(wc.getURL(), `renderer: ${details.reason}`);
  });
  setTimeout(reveal, SHOW_DEADLINE_MS);

  // Mouse back/forward buttons.
  mainWindow.on('app-command', (_e, cmd) => {
    const h = wc.navigationHistory;
    if (cmd === 'browser-backward' && h.canGoBack()) h.goBack();
    if (cmd === 'browser-forward' && h.canGoForward()) h.goForward();
  });

  let saveTimer = null;
  const queueSave = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => mainWindow && saveWindowState(mainWindow), 400); };
  mainWindow.on('resize', queueSave);
  mainWindow.on('move', queueSave);
  mainWindow.on('focus', () => mainWindow && mainWindow.flashFrame(false));
  // The page asks the window, not the browser, whether FAITH is in front: hidden in the tray,
  // minimised or behind other windows means a new message deserves a notification.
  const tellForeground = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('app:foreground', mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused());
  };
  for (const e of ['show', 'hide', 'focus', 'blur', 'minimize', 'restore']) mainWindow.on(e, tellForeground);
  wc.on('did-finish-load', tellForeground);
  wc.on('did-finish-load', checkCapture);
  // Shutting Windows down or signing out must never wait on FAITH.
  mainWindow.on('query-session-end', () => { quitting = true; });
  mainWindow.on('session-end', () => { quitting = true; });
  mainWindow.on('close', (event) => {
    saveWindowState(mainWindow);
    // Closing hides FAITH to the tray, the way messengers do, so new messages and calls still reach you.
    if (quitting || !tray) return;
    event.preventDefault();
    mainWindow.hide();
    if (!readPrefs().trayHintShown) {
      writePrefs({ trayHintShown: true });
      notify('FAITH fonda ishlashda davom etadi', 'Yangi xabarlar kelsa shu yerdan bildiramiz. Butunlay yopish: soat yonidagi FAITH belgisi → Chiqish.', showMain);
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  // A head start on the connection while the window is still being built.
  session.defaultSession.preconnect({ url: config.origin, numSockets: 2 });
  // The app mark must be in place before the first request, or the site would offer FAITH's apps to FAITH itself.
  appMarked.finally(() => { if (mainWindow) mainWindow.loadURL(FIRST_URL); });
}

let firstShowMaximized = false;

/** Brings FAITH forward: from the tray, from behind other windows, or minimised. */
function showMain() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) {
    if (firstShowMaximized) mainWindow.maximize();
    firstShowMaximized = false;
    mainWindow.show();
  }
  mainWindow.focus();
}

function showOffline(failedUrl, reason) {
  if (!mainWindow) return;
  const target = isSameApp(failedUrl) ? failedUrl : START_URL;
  mainWindow.loadFile(OFFLINE_PAGE, { query: { url: target, reason: reason || '' } });
}

/* ------------------------------------------------- sign-in in the browser */

/** Providers that refuse to sign people in inside an app's own window ("Couldn't sign you in"). */
const BROWSER_SIGN_IN = /^\/api\/v1\/auth\/oauth\/(google|apple)\/start$/;

function browserSignInProvider(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const m = u.origin === config.origin ? BROWSER_SIGN_IN.exec(u.pathname) : null;
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

const SIGNED_IN_PAGE = `<!doctype html><html lang="uz"><head><meta charset="utf-8"><title>FAITH</title>
<style>html,body{margin:0;height:100%;background:#000;color:#fff;font:16px/1.5 'Segoe UI',system-ui,sans-serif}
body{display:grid;place-items:center;text-align:center}b{color:#00ff66}p{color:#aaa;margin:.4em 0 0}</style></head>
<body><div><b>FAITH</b><h1 style="font-size:22px;margin:.4em 0 0">Kirish bajarildi</h1><p>Bu oynani yopib, FAITH ilovasiga qayting.</p></div></body></html>`;

let browserSignIn = null; // the sign-in waiting for the browser's answer

/**
 * Sign-in with Google (or Apple) runs in the person's own browser. FAITH listens on a free port of
 * this computer only; the site sends the browser back there with a one-time code, and FAITH trades
 * that code, plus a secret that never left this app, for a session in its own window.
 */
function signInWithBrowser(provider) {
  if (browserSignIn) browserSignIn.close();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname !== '/faith-auth') {
      res.writeHead(404);
      res.end();
      return;
    }
    const code = u.searchParams.get('code') || '';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(SIGNED_IN_PAGE);
    handle.close();
    if (/^[\w-]{20,100}$/.test(code)) void redeemSignIn(code, verifier);
  });
  const timer = setTimeout(() => handle.close(), 10 * 60_000);
  const handle = {
    close: () => {
      clearTimeout(timer);
      server.close();
      if (browserSignIn === handle) browserSignIn = null;
    },
  };
  browserSignIn = handle;
  server.on('error', () => handle.close());
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    openExternal(`${config.origin}/api/v1/auth/oauth/${provider}/start?desktop=${port}&challenge=${challenge}`);
    notify('Brauzerda davom eting', 'Kirishni brauzerda yakunlang: keyin FAITH o‘zi ochiladi.');
  });
}

async function redeemSignIn(code, verifier) {
  if (!mainWindow) return;
  showMain();
  const wc = mainWindow.webContents;
  try {
    // The trade happens inside FAITH's own page, so the session lands in this window like any sign-in.
    if (!isSameApp(wc.getURL())) await mainWindow.loadURL(new URL('/login', config.origin).toString());
    const body = JSON.stringify(JSON.stringify({ code, verifier }));
    const result = await wc.executeJavaScript(`fetch('/api/v1/auth/desktop/redeem', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: ${body} })
      .then((r) => r.ok ? 'ok' : r.json().then((b) => (b && b.error && b.error.code) || 'failed', () => 'failed'), () => 'offline')`, true);
    if (result === 'ok') await mainWindow.loadURL(START_URL);
    else await mainWindow.loadURL(new URL(result === 'ACCOUNT_TEMP_BLOCKED' ? '/login?reason=blocked' : '/login', config.origin).toString());
  } catch {
    showOffline(START_URL, 'sign-in');
  }
}

/* ----------------------------------------------- rules for every web page */

app.on('web-contents-created', (_e, contents) => {
  const guard = (event, url, isMainFrame) => {
    if (isMainFrame === false) return; // frames inside a page follow the page's own CSP
    const provider = browserSignInProvider(url);
    if (provider) {
      event.preventDefault();
      signInWithBrowser(provider);
      return;
    }
    if (isInApp(url)) return;
    event.preventDefault();
    openExternal(url);
  };
  contents.on('will-navigate', (event) => guard(event, event.url, event.isMainFrame));
  contents.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame));
  contents.on('will-attach-webview', (event) => event.preventDefault());

  contents.setWindowOpenHandler(({ url }) => {
    if (isSameApp(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1100, height: 760, minWidth: 380, minHeight: 480,
          backgroundColor: '#000000', icon: ICON, autoHideMenuBar: true, webPreferences,
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });

  contents.on('context-menu', (_event, params) => buildContextMenu(contents, params).popup());
});

function buildContextMenu(contents, params) {
  const items = [];
  const h = contents.navigationHistory;
  if (params.linkURL && /^https?:/i.test(params.linkURL)) {
    items.push(
      { label: 'Havolani brauzerda ochish', click: () => openExternal(params.linkURL) },
      { label: 'Havolani nusxalash', click: () => clipboard.writeText(params.linkURL) },
      { type: 'separator' },
    );
  }
  if (params.mediaType === 'image' && params.srcURL) {
    items.push({ label: 'Rasmni nusxalash', click: () => contents.copyImageAt(params.x, params.y) }, { type: 'separator' });
  }
  if (params.isEditable) {
    items.push(
      { label: 'Bekor qilish', role: 'undo', enabled: params.editFlags.canUndo },
      { label: 'Qaytarish', role: 'redo', enabled: params.editFlags.canRedo },
      { type: 'separator' },
      { label: 'Kesish', role: 'cut', enabled: params.editFlags.canCut },
      { label: 'Nusxalash', role: 'copy', enabled: params.editFlags.canCopy },
      { label: 'Qo‘yish', role: 'paste', enabled: params.editFlags.canPaste },
      { label: 'Hammasini belgilash', role: 'selectAll' },
      { type: 'separator' },
    );
  } else if (params.selectionText && params.selectionText.trim()) {
    items.push({ label: 'Nusxalash', role: 'copy' }, { type: 'separator' });
  }
  items.push(
    { label: 'Orqaga', enabled: h.canGoBack(), click: () => h.goBack() },
    { label: 'Oldinga', enabled: h.canGoForward(), click: () => h.goForward() },
    { label: 'Yangilash', click: () => contents.reload() },
  );
  return Menu.buildFromTemplate(items);
}

/* -------------------------------------------------------------- app menu */

function focused() {
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  return win && !win.isDestroyed() ? win : null;
}

function buildAppMenu() {
  const withContents = (fn) => () => { const w = focused(); if (w) fn(w.webContents, w); };
  const template = [
    {
      label: 'Fayl',
      submenu: [
        { label: 'Bosh sahifa', accelerator: 'Alt+Home', click: withContents((wc) => wc.loadURL(START_URL)) },
        { label: 'Joriy sahifani brauzerda ochish', click: withContents((wc) => isSameApp(wc.getURL()) && openExternal(wc.getURL())) },
        { label: 'Havolani nusxalash', accelerator: 'CmdOrCtrl+Shift+C', click: withContents((wc) => isSameApp(wc.getURL()) && clipboard.writeText(wc.getURL())) },
        { type: 'separator' },
        { label: 'Oynani yopish', accelerator: 'CmdOrCtrl+W', click: withContents((_wc, w) => w.close()) },
        { label: 'Chiqish', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
      ],
    },
    {
      label: 'Tahrirlash',
      submenu: [
        { label: 'Bekor qilish', role: 'undo' },
        { label: 'Qaytarish', role: 'redo' },
        { type: 'separator' },
        { label: 'Kesish', role: 'cut' },
        { label: 'Nusxalash', role: 'copy' },
        { label: 'Qo‘yish', role: 'paste' },
        { label: 'Hammasini belgilash', role: 'selectAll' },
      ],
    },
    {
      label: 'Ko‘rinish',
      submenu: [
        { label: 'Yangilash', accelerator: 'CmdOrCtrl+R', click: withContents((wc) => wc.reload()) },
        { label: 'Yangilash', accelerator: 'F5', visible: false, acceleratorWorksWhenHidden: true, click: withContents((wc) => wc.reload()) },
        { label: 'Keshsiz yangilash', accelerator: 'CmdOrCtrl+Shift+R', click: withContents((wc) => wc.reloadIgnoringCache()) },
        { type: 'separator' },
        { label: 'Kattalashtirish', accelerator: 'CmdOrCtrl+=', click: withContents((wc) => wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 4))) },
        { label: 'Kattalashtirish', accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true, click: withContents((wc) => wc.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 4))) },
        { label: 'Kichiklashtirish', accelerator: 'CmdOrCtrl+-', click: withContents((wc) => wc.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3))) },
        { label: 'Asl o‘lcham', accelerator: 'CmdOrCtrl+0', click: withContents((wc) => wc.setZoomLevel(0)) },
        { type: 'separator' },
        { label: 'To‘liq ekran', accelerator: 'F11', click: withContents((_wc, w) => w.setFullScreen(!w.isFullScreen())) },
        { label: 'Dasturchi vositalari', accelerator: 'CmdOrCtrl+Shift+I', visible: !app.isPackaged, enabled: !app.isPackaged, click: withContents((wc) => wc.toggleDevTools()) },
      ],
    },
    {
      label: 'O‘tish',
      submenu: [
        { label: 'Orqaga', accelerator: 'Alt+Left', click: withContents((wc) => wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack()) },
        { label: 'Oldinga', accelerator: 'Alt+Right', click: withContents((wc) => wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward()) },
      ],
    },
    {
      label: 'Yordam',
      submenu: [
        { label: 'Yangilanishni tekshirish', visible: app.isPackaged, click: () => checkForUpdates(true) },
        {
          label: `${NAME} haqida`,
          click: () => dialog.showMessageBox(focused() || undefined, {
            type: 'info',
            title: `${NAME} haqida`,
            message: `${NAME} ${app.getVersion()}`,
            detail: `Manzil: ${config.url}\nElectron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
            icon: ICON,
          }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* --------------------------------------------------------------- session */

/**
 * The website is for signing up and getting to know FAITH; the account itself opens in FAITH's apps.
 * This cookie tells FAITH's site that it is talking to the Windows app. It lives in this app's own
 * profile only, is out of reach of page scripts, and is put back if anything removes it.
 */
const APP_COOKIE = 'faith_app';
let appMarked = Promise.resolve();

function markAsApp(ses) {
  return ses.cookies.set({
    url: config.origin,
    name: APP_COOKIE,
    value: 'desktop',
    path: '/',
    httpOnly: true,
    secure: config.origin.startsWith('https:'),
    sameSite: 'lax',
    expirationDate: Math.floor(Date.now() / 1000) + 400 * 86_400,
  }).catch(() => { /* the site's /open page marks the app from its side as well */ });
}

function setUpSession() {
  const ses = session.defaultSession;
  ses.setUserAgent(app.userAgentFallback);
  ses.setSpellCheckerEnabled(false);
  appMarked = markAsApp(ses);

  // Camera, microphone and screen are for calls, voice rooms and broadcasts, and only for FAITH itself.
  const allowed = new Set(['clipboard-sanitized-write', 'fullscreen', 'notifications', 'pointerLock', 'media', 'display-capture', 'speaker-selection']);
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details.requestingUrl || wc.getURL();
    callback(isSameApp(origin) && allowed.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => isSameApp(requestingOrigin) && allowed.has(permission));
  setUpScreenShare(ses);
  ses.cookies.on('changed', (_event, cookie, cause, removed) => {
    // Signing in or out changes who may capture.
    if (cookie.name === SESSION_COOKIE) checkCapture();
    // Overwrites come from markAsApp itself; answering them would loop.
    if (cookie.name === APP_COOKIE && removed && !String(cause).includes('overwrite')) markAsApp(ses);
  });

  // Downloads (Excel exports, receipts, backups, purchased files): offer the Downloads folder, report when done.
  ses.on('will-download', (_event, item) => {
    item.setSaveDialogOptions({ defaultPath: path.join(app.getPath('downloads'), item.getFilename()) });
    item.once('done', (_e, state) => {
      if (state !== 'completed' || !Notification.isSupported()) return;
      const file = item.getSavePath();
      const n = new Notification({ title: 'Yuklab olindi', body: path.basename(file), icon: ICON, silent: true });
      n.on('click', () => shell.showItemInFolder(file));
      n.show();
    });
  });
}

/* ------------------------------------------------------- who may capture */

const SESSION_COOKIE = 'faith_session';
/** A JavaScript world of its own inside FAITH's page: page scripts cannot reach into it. */
const CAPTURE_WORLD = 1001;
let captureTimer = null;

/**
 * Screenshots, screen recordings and shares of FAITH are for its founders alone. FAITH's server
 * answers whether the signed-in account is one; the request runs from FAITH's own page, so it
 * carries the session like any of the page's requests, but in a separate world, so no script on
 * the page can answer in its place. Offline, signed out, on another site or on any error, every
 * window stays protected.
 */
function checkCapture() {
  clearTimeout(captureTimer);
  captureTimer = setTimeout(async () => {
    let allowed = false;
    const wc = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
    if (wc && isSameApp(wc.getURL())) {
      try {
        allowed = (await wc.executeJavaScriptInIsolatedWorld(CAPTURE_WORLD, [{
          code: "fetch('/api/v1/protection/capture', { credentials: 'include', cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).then((b) => !!(b && b.allowed === true), () => false)",
        }])) === true;
      } catch {
        allowed = false;
      }
    }
    if (allowed === captureAllowed) return;
    captureAllowed = allowed;
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.setContentProtection(!allowed);
  }, 300);
}

/* ------------------------------------------------------------ screen share */

/**
 * Screen sharing in calls: Electron has no picker of its own on Windows, so FAITH shows one with a
 * thumbnail of every screen and window, as Zoom does. Sharing a whole screen can carry its sound.
 * FAITH's own windows stay excluded from capture, so protected lessons never leak through a share,
 * except for a founder, who may share and record anything.
 */
function setUpScreenShare(ses) {
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const origin = request.securityOrigin || (request.frame && request.frame.url) || '';
    if (!isSameApp(origin)) return callback({});
    desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false })
      .then((sources) => pickSource(sources.filter((s) => captureAllowed || !s.name.startsWith('FAITH'))))
      .then((chosen) => {
        if (!chosen) return callback({});
        const screenWide = chosen.id.startsWith('screen:');
        callback({ video: chosen, ...(request.audioRequested && screenWide ? { audio: 'loopback' } : {}) });
      })
      .catch(() => callback({}));
  });
}

function pickSource(sources) {
  return new Promise((resolve) => {
    if (sources.length === 0) return resolve(null);
    const picker = new BrowserWindow({
      width: 820,
      height: 560,
      parent: mainWindow || undefined,
      modal: !!mainWindow,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: 'Ekranni ulashish',
      icon: ICON,
      backgroundColor: '#000000',
      webPreferences: { ...webPreferences, preload: path.join(__dirname, 'picker-preload.js') },
    });
    picker.setMenu(null);
    let done = false;
    const finish = (id) => {
      if (done) return;
      done = true;
      ipcMain.removeListener('picker:choose', onChoose);
      resolve(sources.find((s) => s.id === id) || null);
      if (!picker.isDestroyed()) picker.close();
    };
    const onChoose = (event, id) => { if (event.sender === picker.webContents) finish(typeof id === 'string' ? id : null); };
    ipcMain.on('picker:choose', onChoose);
    picker.on('closed', () => finish(null));
    picker.webContents.once('did-finish-load', () => {
      picker.webContents.send('picker:sources', sources.map((s) => ({
        id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.toDataURL(),
      })));
    });
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    picker.webContents.on('will-navigate', (e) => e.preventDefault());
    picker.loadFile(path.join(__dirname, 'picker.html'));
  });
}

/* -------------------------------------------------------------------- tray */

function trayIcon() {
  const base = nativeImage.createFromPath(ICON);
  const icon = base.resize({ width: 16, height: 16, quality: 'best' });
  icon.addRepresentation({ scaleFactor: 2, buffer: base.resize({ width: 32, height: 32, quality: 'best' }).toPNG() });
  return icon;
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip(NAME);
  tray.on('click', showMain);
  refreshTray();
}

const startsWithWindows = () => app.getLoginItemSettings({ path: EXE_PATH, args: ['--hidden'] }).openAtLogin;

function refreshTray() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `${NAME}: ochish`, click: showMain },
    updateReady
      ? { label: `Yangilash (${updateReady}) va qayta ochish`, click: installUpdate }
      : { label: 'Yangilanishni tekshirish', enabled: app.isPackaged, click: () => checkForUpdates(true) },
    { type: 'separator' },
    {
      label: 'Windows bilan birga ishga tushirish',
      type: 'checkbox',
      enabled: app.isPackaged,
      checked: app.isPackaged && startsWithWindows(),
      click: (item) => {
        app.setLoginItemSettings({ openAtLogin: item.checked, path: EXE_PATH, args: ['--hidden'] });
        refreshTray();
      },
    },
    { type: 'separator' },
    { label: 'Chiqish', click: () => app.quit() },
  ]));
}

/* ----------------------------------------------------------------- updates */

let updater = null;

/**
 * The installed app updates itself from GitHub Releases: it downloads a new version in the
 * background and installs it the next time FAITH starts (or at once, from the notification).
 * The portable .exe cannot replace itself, so it only says that a new version is out.
 */
function loadUpdater() {
  if (updater || PORTABLE || !app.isPackaged) return;
  try {
    ({ autoUpdater: updater } = require('electron-updater'));
  } catch {
    return;
  }
  // Each edition follows its own update feed in the shared releases: latest.yml or admin.yml.
  if (ADMIN) { updater.channel = 'admin'; updater.allowDowngrade = false; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('update-downloaded', (info) => {
    updateReady = info.version;
    refreshTray();
    notify(`${NAME} yangilandi`, `${info.version} versiyasi tayyor: keyingi ochilishda o‘rnatiladi. Hozir o‘rnatish uchun bosing.`, installUpdate);
  });
  updater.on('error', () => { /* offline or GitHub busy: the next check tries again */ });
}

function setUpUpdates() {
  if (!app.isPackaged) return;
  // The updater and its libraries load after start-up, not during it: the window comes first.
  setTimeout(() => { loadUpdater(); checkForUpdates(false); }, 15_000);
  setInterval(() => checkForUpdates(false), 6 * 3_600_000).unref();
}

function newer(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

function tell(message) {
  dialog.showMessageBox(mainWindow && mainWindow.isVisible() ? mainWindow : undefined, { type: 'info', title: NAME, message, icon: ICON });
}

async function checkForUpdates(manual) {
  if (updateReady) {
    if (manual) installUpdate();
    return;
  }
  loadUpdater(); // a manual check in the first seconds comes before the scheduled load
  try {
    if (updater) {
      const found = await updater.checkForUpdates();
      const version = found && found.updateInfo && found.updateInfo.version;
      if (!manual) return;
      if (version && newer(version, app.getVersion())) tell(`FAITH ${version} yuklanmoqda. Tayyor bo‘lgach xabar beramiz.`);
      else tell(`Sizda eng so‘nggi versiya: ${app.getVersion()}`);
      return;
    }
    const res = await net.fetch(`${RELEASES}/latest/download/latest.yml`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const m = /^version:\s*['"]?([\d.]+)/m.exec(await res.text());
    if (m && newer(m[1], app.getVersion())) {
      notify('Yangi versiya chiqdi', `FAITH ${m[1]} tayyor. Yuklab olish uchun bosing.`, () => openExternal(`${config.origin}/download`));
    } else if (manual) {
      tell(`Sizda eng so‘nggi versiya: ${app.getVersion()}`);
    }
  } catch {
    if (manual) tell('Yangilanishni tekshirib bo‘lmadi. Internet aloqasini tekshirib, keyinroq urinib ko‘ring.');
  }
}

function installUpdate() {
  if (!updater || !updateReady) return;
  quitting = true;
  setImmediate(() => updater.quitAndInstall(true, true));
}

/* ------------------------------------------------- bridge to the FAITH page */

// A new message while FAITH is in the background: flash the taskbar button until it is looked at.
ipcMain.on('app:attention', (event) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) return;
  if (!mainWindow.isFocused()) mainWindow.flashFrame(true);
});
// A click on that message's notification brings FAITH back, from the tray if need be.
ipcMain.on('app:show', (event) => {
  if (mainWindow && event.sender === mainWindow.webContents) showMain();
});

/* --------------------------------------------------------------- start up */

app.on('before-quit', () => { quitting = true; });

// A second launch (from a shortcut or a faith:// link) comes to the FAITH already running.
app.on('second-instance', (_event, argv) => {
  const page = linkIn(argv);
  if (page && mainWindow) mainWindow.loadURL(page);
  showMain();
});

app.whenReady().then(() => {
  nativeTheme.themeSource = 'dark'; // dark title bar to match FAITH's black
  setUpSession();
  buildAppMenu();
  if (!START_HIDDEN) createSplash();
  createMainWindow();
  createTray();
  setUpUpdates();
});

app.on('window-all-closed', () => app.quit());
