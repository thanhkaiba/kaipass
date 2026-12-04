/**
 * KaiPass for macOS, Windows and Linux: a window around the same web app, served from the app's own
 * files at kaipass://app, plus what a web page cannot do on a computer: Google sign-in through the
 * system browser (staying signed in), locking when the computer locks, Touch ID, a clipboard that
 * clears itself, reading a QR code off the screen, and a keyboard shortcut that brings up a quick
 * search from any app.
 */
const { app, BrowserWindow, Menu, clipboard, desktopCapturer, globalShortcut, ipcMain, net, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const claude = require('./claude.cjs');
const oauth = require('./oauth.cjs');

const ORIGIN = 'kaipass://app';
const WEB_ROOT = path.join(__dirname, 'app');
const isMac = process.platform === 'darwin';
// Tests point sign-in at a local stand-in for Google and "open the browser" at a plain request.
const TEST = process.env.KAIPASS_TEST === '1';
const ENDPOINTS = TEST && process.env.KAIPASS_OAUTH_AUTH ? { auth: process.env.KAIPASS_OAUTH_AUTH, token: process.env.KAIPASS_OAUTH_TOKEN } : oauth.GOOGLE;

if (TEST && process.env.KAIPASS_USER_DATA) app.setPath('userData', process.env.KAIPASS_USER_DATA);

protocol.registerSchemesAsPrivileged([
  { scheme: 'kaipass', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);

/** @type {BrowserWindow | null} */
let win = null;

// ---- small encrypted files in the app's data folder ----

const dataFile = (name) => path.join(app.getPath('userData'), name);

/** Encrypted with a key the operating system keeps (Keychain, DPAPI, libsecret). */
function saveSecret(name, value) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Máy này không có kho khoá của hệ điều hành để lưu an toàn');
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(dataFile(name), safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600 });
}

function readSecret(name) {
  try {
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(dataFile(name))));
  } catch {
    return null;
  }
}

function dropSecret(name) {
  fs.rmSync(dataFile(name), { force: true });
}

// ---- Google sign-in ----

function builtInClient() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'oauth.json'), 'utf8'));
    return c.clientId ? c : null;
  } catch {
    return null;
  }
}

const googleClient = () => readSecret('google-client.bin') || builtInClient();

async function openInBrowser(url) {
  if (TEST) {
    // Stands in for the user approving in their browser: follow the redirect back to the app.
    const res = await fetch(url, { redirect: 'manual' });
    const next = res.headers.get('location');
    if (next) await fetch(next);
    return;
  }
  await shell.openExternal(url);
}

async function googleToken({ interactive }) {
  const client = googleClient();
  if (!client) throw new Error('need-client');
  const saved = readSecret('google.bin');
  if (saved?.refreshToken) {
    try {
      const t = await oauth.refresh({ ...client, refreshToken: saved.refreshToken, endpoints: ENDPOINTS });
      return { token: t.accessToken, expiresIn: t.expiresIn - 120 };
    } catch (e) {
      // A revoked or expired grant needs a fresh sign-in; anything else (no network) is just an error.
      if (e.code !== 'invalid_grant') throw e;
      dropSecret('google.bin');
    }
  }
  if (!interactive) throw new Error('consent-needed');
  const t = await oauth.signIn({ ...client, open: openInBrowser, endpoints: ENDPOINTS });
  if (t.refreshToken) saveSecret('google.bin', { refreshToken: t.refreshToken });
  win?.show();
  win?.focus();
  return { token: t.accessToken, expiresIn: t.expiresIn - 120 };
}

// ---- unlock with Touch ID (macOS) ----

const bioAvailable = () => isMac && safeStorage.isEncryptionAvailable() && systemPreferences.canPromptTouchID();

async function touchId(reason) {
  try {
    await systemPreferences.promptTouchID(reason);
  } catch {
    throw new Error('Đã huỷ');
  }
}

// ---- clipboard that clears itself ----

let clearTimer;
function copy(text, sensitive) {
  clipboard.writeText(text);
  clearTimeout(clearTimer);
  if (sensitive) {
    clearTimer = setTimeout(() => {
      // Only what KaiPass put there.
      if (clipboard.readText() === text) clipboard.clear();
    }, 30_000);
  }
}

// ---- QR codes shown on screen ----

async function captureScreens() {
  // Step aside so the code behind KaiPass's own window is visible.
  const wasVisible = win?.isVisible();
  win?.hide();
  await new Promise((r) => setTimeout(r, 350));
  try {
    const displays = screen.getAllDisplays();
    const biggest = displays.reduce((m, d) => Math.max(m, d.size.width * d.scaleFactor, d.size.height * d.scaleFactor), 0);
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(biggest), height: Math.round(biggest) } });
    return sources.filter((s) => !s.thumbnail.isEmpty()).map((s) => s.thumbnail.toDataURL());
  } finally {
    if (wasVisible) {
      win?.show();
      win?.focus();
    }
  }
}

// ---- Claude Code for the browser extension ----

// Lets the KaiPass extension reach Claude Code on this computer (native messaging). The browser
// starts the host itself; this only tells it where the host is and which extension may use it.
const HOST_NAME = 'io.github.thanhkaiba.kaipass';
const EXTENSION_ORIGINS = ['chrome-extension://eokdpgifmehmgjoelmomohkajehodpeg/'];

/**
 * Where KaiPass runs from only for now: straight from the mounted .dmg, or a randomised copy macOS
 * makes for apps that were never moved out of Downloads (App Translocation). A launcher pointing
 * there stops working once the disk is ejected or the app moves, so the host is not installed.
 */
function transientLocation(exe) {
  return isMac && (exe.startsWith('/Volumes/') || exe.includes('/AppTranslocation/'));
}

function installNativeHost() {
  // An AppImage is mounted somewhere new each run; the .AppImage file itself stays put.
  const exe = process.env.APPIMAGE || process.execPath;
  if (transientLocation(exe)) return;
  const dir = path.join(app.getPath('userData'), 'native-host');
  fs.mkdirSync(dir, { recursive: true });
  // Copied out of the app archive so they run with Electron in plain Node mode.
  for (const f of ['claude.cjs', 'host.cjs']) fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(__dirname, f)));
  const script = path.join(dir, 'host.cjs');
  let launcher;
  if (process.platform === 'win32') {
    launcher = path.join(dir, 'kaipass-host.bat');
    // In a batch file % starts a variable even inside quotes (a user folder named "a%b" would break).
    const bat = (s) => `"${s.replace(/%/g, '%%')}"`;
    fs.writeFileSync(launcher, `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n${bat(exe)} ${bat(script)} %*\r\n`);
  } else {
    const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
    launcher = path.join(dir, 'kaipass-host');
    fs.writeFileSync(launcher, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(exe)} ${q(script)} "$@"\n`);
    fs.chmodSync(launcher, 0o755);
  }
  const manifest = JSON.stringify(
    { name: HOST_NAME, description: 'KaiPass: Claude Code trên máy này', path: launcher, type: 'stdio', allowed_origins: EXTENSION_ORIGINS },
    null,
    2,
  );
  if (process.platform === 'win32') {
    const file = path.join(dir, `${HOST_NAME}.json`);
    fs.writeFileSync(file, manifest);
    for (const browser of ['Google\\Chrome', 'Microsoft\\Edge', 'Chromium', 'BraveSoftware\\Brave-Browser']) {
      execFile('reg', ['add', `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`, '/ve', '/t', 'REG_SZ', '/d', file, '/f'], { windowsHide: true }, () => {});
    }
    return;
  }
  const home = os.homedir();
  const base = isMac ? path.join(home, 'Library', 'Application Support') : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  const profiles = isMac
    ? ['Google/Chrome', 'Google/Chrome Beta', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser', 'Vivaldi', 'Arc/User Data'].map((b) => path.join(base, b))
    : [
        ...['google-chrome', 'google-chrome-beta', 'chromium', 'microsoft-edge', 'BraveSoftware/Brave-Browser', 'vivaldi'].map((b) => path.join(base, b)),
        // Snap and Flatpak browsers keep their profile elsewhere. Their sandbox may still refuse to
        // start a program outside it; the README says so.
        path.join(home, 'snap', 'chromium', 'common', 'chromium'),
        path.join(home, 'snap', 'brave', 'current', '.config', 'BraveSoftware', 'Brave-Browser'),
        path.join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome'),
        path.join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium'),
        path.join(home, '.var', 'app', 'com.brave.Browser', 'config', 'BraveSoftware', 'Brave-Browser'),
        path.join(home, '.var', 'app', 'com.microsoft.Edge', 'config', 'microsoft-edge'),
      ];
  // Only browsers that are installed (have a profile folder); nothing is created for the others.
  for (const profile of profiles) {
    if (!fs.existsSync(profile)) continue;
    fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
    fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', `${HOST_NAME}.json`), manifest);
  }
}

// ---- what the page may ask for ----

const handlers = {
  info: () => ({
    platform: process.platform,
    version: app.getVersion(),
    google: { configured: !!googleClient(), builtIn: !!builtInClient(), signedIn: !!readSecret('google.bin')?.refreshToken },
    bio: { available: bioAvailable(), enrolled: fs.existsSync(dataFile('bio.bin')) },
  }),
  googleToken,
  googleConfigure: ({ file }) => {
    const client = oauth.parseClientFile(String(file));
    saveSecret('google-client.bin', client);
    dropSecret('google.bin');
    return { clientId: client.clientId };
  },
  googleSignOut: () => dropSecret('google.bin'),
  bioEnroll: async ({ password }) => {
    if (!bioAvailable()) throw new Error('Máy này không có Touch ID');
    await touchId('bật mở khoá KaiPass bằng Touch ID');
    saveSecret('bio.bin', { password: String(password) });
  },
  bioUnlock: async () => {
    const saved = readSecret('bio.bin');
    if (!saved?.password) throw new Error('Chưa bật mở khoá bằng Touch ID trên máy này');
    await touchId('mở khoá KaiPass');
    return { password: saved.password };
  },
  bioDisable: () => dropSecret('bio.bin'),
  copy: ({ text, sensitive }) => copy(String(text), !!sensitive),
  openUrl: ({ url }) => (/^https?:\/\//i.test(String(url)) ? shell.openExternal(String(url)) : undefined),
  captureScreens,
  claudeStatus: ({ token, verify }) => claude.status({ token: token ? String(token) : '', verify: !!verify }),
  claudeRun: (args) => claude.run(args),
};

// ---- quick search from anywhere: a global keyboard shortcut ----

const QUICK_KEY = 'CommandOrControl+Shift+Space';
const prefsFile = () => dataFile('prefs.json');
function readPrefs() {
  try {
    return JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
  } catch {
    return {};
  }
}
function writePrefs(p) {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(prefsFile(), JSON.stringify(p));
}

/** Brings KaiPass to the front with the quick search open (after unlocking, if it is locked). */
function quickSearch() {
  if (!win) createWindow();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => emit('quick'));
  else emit('quick');
}

/** Registers or drops the shortcut; false when another app already holds it. */
function applyQuickKey(on) {
  if (globalShortcut.isRegistered(QUICK_KEY)) globalShortcut.unregister(QUICK_KEY);
  if (!on) return false;
  try {
    return globalShortcut.register(QUICK_KEY, quickSearch);
  } catch {
    return false;
  }
}

const quickKeyState = () => ({
  accelerator: isMac ? 'Cmd+Shift+Space' : 'Ctrl+Shift+Space',
  on: readPrefs().quickKey !== false,
  registered: globalShortcut.isRegistered(QUICK_KEY),
});

Object.assign(handlers, {
  quickKey: () => quickKeyState(),
  setQuickKey: ({ on }) => {
    writePrefs({ ...readPrefs(), quickKey: !!on });
    applyQuickKey(!!on);
    return quickKeyState();
  },
  /** After copying from the quick search: step aside so the user is back in the app they came from. */
  hideWindow: () => {
    // Test machines have no window manager: minimizing there leaves the window in a state where
    // later resizes are lost. Count the call instead.
    if (TEST) {
      global.__kaipassHidden = (global.__kaipassHidden || 0) + 1;
      return;
    }
    if (!win) return;
    if (isMac) app.hide();
    else win.minimize();
  },
});
// Tests press the shortcut through this, since a real key press cannot reach a global shortcut there.
if (TEST) global.__kaipassQuick = quickSearch;

ipcMain.handle('kaipass', async (event, method, args) => {
  // Only KaiPass's own page, in its main frame.
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || !frame.url.startsWith(`${ORIGIN}/`)) throw new Error('Không được phép');
  const fn = handlers[method];
  if (!fn) throw new Error(`Không hỗ trợ: ${method}`);
  return (await fn(args || {})) ?? null;
});

const emit = (name) => win?.webContents.send('kaipass-event', name);

// ---- the window ----

function serveApp() {
  protocol.handle('kaipass', (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app') return new Response('', { status: 404 });
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.normalize(path.join(WEB_ROOT, rel));
    if (file !== WEB_ROOT && !file.startsWith(WEB_ROOT + path.sep)) return new Response('', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function guardSession() {
  const s = session.defaultSession;
  // The camera for QR codes; nothing else (no notifications, location, …).
  s.setPermissionRequestHandler((wc, permission, done) => done(wc.getURL().startsWith(`${ORIGIN}/`) && ['media', 'clipboard-sanitized-write'].includes(permission)));
  // Google's and Anthropic's APIs answer cross-origin calls for web origins; make sure the app's own
  // origin gets the same answer.
  s.webRequest.onHeadersReceived({ urls: ['https://www.googleapis.com/*', 'https://api.anthropic.com/*'] }, (details, done) => {
    const headers = { ...details.responseHeaders };
    for (const k of Object.keys(headers)) if (/^access-control-allow-(origin|headers|methods)$/i.test(k)) delete headers[k];
    headers['Access-Control-Allow-Origin'] = [ORIGIN];
    headers['Access-Control-Allow-Headers'] = ['*, Authorization, Content-Type'];
    headers['Access-Control-Allow-Methods'] = ['GET, POST, PATCH, PUT, DELETE, OPTIONS'];
    done({ responseHeaders: headers, statusLine: details.method === 'OPTIONS' ? 'HTTP/1.1 204 No Content' : details.statusLine });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 380,
    minHeight: 520,
    title: 'KaiPass',
    backgroundColor: '#f4f6fb',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => (win = null));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`${ORIGIN}/`)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    // The recovery kit opens in its own window to print; web links go to the browser.
    if (url.startsWith(`blob:${ORIGIN}/`)) return { action: 'allow', overrideBrowserWindowOptions: { width: 820, height: 900, autoHideMenuBar: true, webPreferences: { sandbox: true } } };
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  void win.loadURL(`${ORIGIN}/index.html`);
}

function buildMenu() {
  const lock = { label: 'Khoá KaiPass', accelerator: 'CmdOrCtrl+L', click: () => emit('lock') };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      ...(isMac ? [{ role: 'appMenu' }] : []),
      { label: 'KaiPass', submenu: [lock, { type: 'separator' }, isMac ? { role: 'close' } : { role: 'quit' }] },
      { role: 'editMenu' },
      { label: 'Hiển thị', submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }] },
      { role: 'windowMenu' },
    ]),
  );
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(() => {
    // A Linux session without a keyring (GNOME Keyring, KWallet) has no OS key store. Fall back to
    // Chromium's built-in key so sign-in still works; the files stay readable only by this user.
    // What is kept this way is the Google token for the app's own (encrypted) vault file.
    if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true);
    serveApp();
    guardSession();
    buildMenu();
    createWindow();
    if (!TEST) {
      try {
        installNativeHost();
      } catch (e) {
        console.error('KaiPass: could not set up the browser extension bridge', e);
      }
    }
    applyQuickKey(readPrefs().quickKey !== false);
    // Lock the vault whenever the computer locks or sleeps.
    powerMonitor.on('lock-screen', () => emit('lock'));
    powerMonitor.on('suspend', () => emit('lock'));
    app.on('activate', () => (win ? win.show() : createWindow()));
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());
  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });
  // No page may open other windows or web views.
  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });
}
