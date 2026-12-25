// Launches the Electron shell and checks the window shows the local runtime's UI.
//   xvfb-run -a node test/desktop-smoke.cjs      (xvfb only needed on headless Linux)
const { _electron } = require('playwright');
const { fork } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-desktop-'));
  const launch = () => _electron.launch({ executablePath: require(path.join(__dirname, '..', 'node_modules', 'electron')), args: ['.', '--no-sandbox'], cwd: path.join(__dirname, '..'), env: { ...process.env, CREW_HOME: home } });
  const app = await launch();
  let mock;
  try {
    const win = await app.firstWindow();
    await win.getByText('Connect a model').waitFor({ timeout: 20000 });
    const url = win.url();
    if (!/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url)) throw new Error('Unexpected window URL ' + url);
    if (!fs.existsSync(path.join(home, 'config.json'))) throw new Error('Runtime did not use CREW_HOME');
    // A token rotated from elsewhere (another browser, the API) reaches the window's saved copy, so a reload still works.
    const old = await win.evaluate(() => localStorage.getItem('crew.token'));
    const r = await fetch(new URL('/api/token/rotate', url), { method: 'POST', headers: { authorization: `Bearer ${old}` } });
    const { token } = await r.json();
    if (!token || token === old) throw new Error(`Rotate failed: ${r.status}`);
    for (let i = 0; (await win.evaluate(() => localStorage.getItem('crew.token'))) !== token; i++) {
      if (i > 50) throw new Error('The window did not receive the rotated token');
      await new Promise((res) => setTimeout(res, 100));
    }
    await win.reload();
    await win.getByText('Connect a model').waitFor({ timeout: 20000 });
    // A teammate waits for approval while the window is hidden: a click on the notification brings the window back.
    const { startMock } = await import('./mock-provider.mjs');
    mock = await startMock();
    const api = async (method, p, body) => (await fetch(new URL(p, url), { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json();
    await api('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, models: ['mock-large'] }] });
    const bot = await api('POST', '/api/bots', { name: 'Ada', providerId: 'mock', model: 'mock-large', policy: 'ask', isolation: 'host' });
    const thread = await api('POST', '/api/threads', { members: [bot.id] });
    await win.evaluate(() => {
      const Real = Notification;
      window.Notification = class extends Real { constructor(...a) { super(...a); window.__note = this; } };
    });
    const shown = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible());
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    if (await shown()) throw new Error('The window did not hide');
    await api('POST', `/api/threads/${thread.id}/messages`, { text: 'run the build' });
    for (let i = 0; !(await win.evaluate(() => window.__note?.title)); i++) {
      if (i > 100) throw new Error('No notification for a waiting approval');
      await new Promise((res) => setTimeout(res, 100));
    }
    await win.evaluate(() => window.__note.onclick());
    await win.getByRole('button', { name: 'Approve' }).waitFor({ timeout: 10000 });
    if (!(await shown())) throw new Error('A click on the notification did not show the window');
    console.log('Desktop smoke test passed:', url);
  } finally {
    await app.close().catch(() => {});
    mock?.close();
  }
  // Another runtime uses the data: the app says so, once, and quits.
  const other = fork(path.join(__dirname, '..', 'dist', 'crew-runtime.mjs'), ['--port', '0'], { env: { ...process.env, CREW_HOME: home }, silent: true });
  try {
    await new Promise((res) => other.on('message', (m) => m.ready && res()));
    const second = await launch();
    const closed = new Promise((res) => second.process().on('exit', res));
    let out = '';
    second.process().stdout.on('data', (d) => (out += d));
    await second.evaluate(({ dialog }) => { dialog.showErrorBox = (title, text) => console.log(`BOX ${title}: ${text}`); });
    await Promise.race([closed, new Promise((_, rej) => setTimeout(rej, 40000, new Error('The app did not quit')))]);
    const boxes = out.split('\n').filter((l) => l.startsWith('BOX'));
    if (boxes.length !== 1 || !/^BOX Crew could not start: .*another Crew runtime uses the data in /.test(boxes[0])) throw new Error('Expected one message about the other runtime, got ' + JSON.stringify(boxes));
    console.log('Desktop start on data in use: refused');
  } finally {
    other.kill();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
