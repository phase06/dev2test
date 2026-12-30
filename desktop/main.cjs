// Electron shell: starts the bundled runtime as a child process (the "local" runtime), shows its UI,
// and stays in the tray so teammates and routines keep running when the window is closed.
const { app, BrowserWindow, ipcMain, Menu, Tray, shell, dialog, safeStorage } = require('electron');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const path = require('node:path');
const { autoUpdater } = require('electron-updater');
const { createUpdater } = require('./updater.cjs');

const RELEASES = `${require('../package.json').repository}/releases/latest`;
const RUNTIME = path.join(__dirname, '..', 'dist', 'crew-runtime.mjs').replace('app.asar', 'app.asar.unpacked');
const ICONS = path.join(__dirname, 'icons');
let runtime, win, tray, home, quitting = false;

const updater = createUpdater({
  autoUpdater,
  manual: process.platform === 'darwin', // macOS replaces only apps signed with a Developer ID certificate
  onChange: (state) => {
    win?.webContents.send('updates:state', state);
    setTrayMenu();
  },
});

/**
 * A key for encrypting provider API keys in the runtime's config.json, itself kept encrypted by the
 * OS keychain (macOS Keychain, Windows DPAPI, libsecret/kwallet on Linux). Returns null where no real
 * keychain is available (Linux falls back to a hard-coded password, which would protect nothing).
 */
function secretKey() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend?.() === 'basic_text') return null;
    const f = path.join(app.getPath('userData'), 'runtime-key.bin');
    if (fs.existsSync(f)) return safeStorage.decryptString(fs.readFileSync(f));
    const key = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(f, safeStorage.encryptString(key), { mode: 0o600 });
    return key;
  } catch (e) {
    console.warn('Not encrypting API keys at rest:', e.message);
    return null;
  }
}

/**
 * Add an extra CA bundle to the runtime's process env (NODE_EXTRA_CA_CERTS must be set before the
 * Node process starts). Corporate networks often terminate HTTPS with internal CAs that are in the
 * OS store but not in Node's bundled store; on those, provider calls fail with a TLS trust error.
 * Honors an explicit CREW_CA_CERTS path, else a cas.pem next to the runtime data.
 */
function withExtraCas(env) {
  const file = process.env.CREW_CA_CERTS || path.join(env.CREW_HOME, 'cas.pem');
  if (file && fs.existsSync(file)) env.NODE_EXTRA_CA_CERTS = file;
  return env;
}

function startRuntime() {
  return new Promise((resolve, reject) => {
    const key = secretKey();
    let why;
    runtime = fork(RUNTIME, ['--name', require('node:os').hostname()], {
      // Electron's own binary runs the runtime as plain Node, so users need no Node install.
      env: withExtraCas({
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        CREW_HOME: process.env.CREW_HOME || path.join(app.getPath('userData'), 'runtime'),
        ...(key ? { CREW_SECRET_KEY: key } : {}),
      }),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    runtime.on('message', (m) => {
      if (m.ready) return resolve(m);
      if (m.failed) why = m.failed;
      // The token was rotated: later window loads and "Open in browser" need the new one, and so
      // does the window's saved copy, which a reload reads.
      if (m.token && home) {
        home.token = m.token;
        win?.webContents.executeJavaScript(`localStorage.setItem('crew.token', ${JSON.stringify(m.token)})`).catch(() => {});
      }
    });
    runtime.once('error', reject);
    runtime.once('exit', (code) => {
      reject(new Error(why || `Runtime exited with code ${code}`));
      if (home && !quitting) {
        dialog.showErrorBox('Crew', 'The local runtime stopped unexpectedly. Crew will quit.');
        app.quit();
      }
    });
  });
}

function showWindow() {
  if (win) {
    if (win.isMinimized()) win.restore();
    return win.show(), win.focus();
  }
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 720, minHeight: 520, title: 'Crew',
    // Windows and macOS take the icon of the app itself.
    ...(process.platform === 'linux' ? { icon: path.join(ICONS, 'linux', '256x256.png') } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, 'preload.cjs') },
  });
  win.setMenuBarVisibility(false);
  win.loadURL(`http://127.0.0.1:${home.port}/#token=${home.token}`);
  // The window only ever shows the local runtime's UI; everything else opens in the real browser.
  const external = (url) => !url.startsWith(`http://127.0.0.1:${home.port}/`);
  win.webContents.setWindowOpenHandler(({ url }) => (shell.openExternal(url), { action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => external(url) && (e.preventDefault(), shell.openExternal(url)));
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault(); // keep teammates running in the background
    win.hide();
  });
  win.on('closed', () => (win = null));
}

const runtimeRuns = () => !!runtime && runtime.exitCode === null && runtime.signalCode === null;

/** It ends what it started and saves, then exits. On Windows kill() would leave it no time for that. */
function stopRuntime() {
  if (!runtimeRuns()) return Promise.resolve();
  if (runtime.connected) runtime.disconnect();
  setTimeout(() => runtime.kill('SIGKILL'), 30000); // stuck: stopping containers takes at most 25 s
  return new Promise((resolve) => runtime.once('exit', resolve));
}

function applyUpdate() {
  if (updater.state.kind === 'available') shell.openExternal(RELEASES);
  if (updater.state.kind === 'ready' && !quitting) void restartToUpdate();
}

async function restartToUpdate() {
  quitting = true;
  win?.hide();
  // The Windows installer ends every Crew.exe after about 2.6 s. The runtime is one and may need longer to save.
  await stopRuntime();
  autoUpdater.once('error', (e) => {
    autoUpdater.autoInstallOnAppQuit = false;
    dialog.showErrorBox('Crew could not install the update', `${e.message}\n\nCrew starts again as it was. You can download the new version from ${RELEASES}`);
    app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : {});
    app.quit();
  });
  app.releaseSingleInstanceLock(); // the new version may start before this one is gone
  autoUpdater.quitAndInstall(true, true);
}

function setTrayMenu() {
  if (!tray) return;
  const { kind, version } = updater.state;
  const update = { ready: `Restart to update to ${version}`, available: `Download Crew ${version}` }[kind];
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Crew', click: showWindow },
    { label: 'Open in browser', click: () => shell.openExternal(`http://127.0.0.1:${home.port}/#token=${home.token}`) },
    { type: 'separator' },
    update ? { label: update, click: applyUpdate } : { label: 'Check for updates', visible: kind !== 'off', click: updater.check },
    { label: 'Quit (stops local teammates)', click: () => app.quit() },
  ]));
}

// Windows shows notifications only for an app it knows by this id. The installer's shortcut carries the first one.
app.setAppUserModelId(app.isPackaged ? 'dev.crew.app' : process.execPath);

if (!app.requestSingleInstanceLock()) app.quit();
else {
  ipcMain.on('show', showWindow); // a click on a notification, which may come while the window is hidden
  ipcMain.handle('updates:get', () => updater.state);
  ipcMain.on('updates:check', () => updater.check());
  ipcMain.on('updates:apply', applyUpdate);
  app.on('second-instance', showWindow);
  app.whenReady().then(async () => {
    try {
      home = await startRuntime();
    } catch (e) {
      dialog.showErrorBox('Crew could not start', String(e.message || e));
      return app.quit();
    }
    tray = new Tray(path.join(ICONS, process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png'));
    tray.setToolTip('Crew — teammates are running');
    setTrayMenu();
    tray.on('click', showWindow);
    showWindow();
    updater.check();
    setInterval(updater.check, 4 * 3600e3);
  });
  app.on('activate', () => home && showWindow());
  app.on('window-all-closed', () => {}); // stay alive in the tray
  app.on('before-quit', (e) => {
    quitting = true;
    const stopped = stopRuntime();
    // The updater installs a downloaded version as the app quits, so the runtime has to be done by then. Only then
    // wait for it: on macOS a quit that is put off cancels logging out.
    if (updater.state.kind !== 'ready' || !runtimeRuns()) return;
    e.preventDefault();
    win?.hide();
    void stopped.then(() => app.quit());
  });
}
