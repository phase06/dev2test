// Launches the Electron shell and checks the window shows the local runtime's UI.
//   xvfb-run -a node test/desktop-smoke.cjs      (xvfb only needed on headless Linux)
const { _electron } = require('playwright');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
(async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-desktop-'));
  const app = await _electron.launch({ executablePath: require(path.join(__dirname, '..', 'node_modules', 'electron')), args: ['.', '--no-sandbox'], cwd: path.join(__dirname, '..'), env: { ...process.env, CREW_HOME: home } });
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
    console.log('Desktop smoke test passed:', url);
  } finally {
    await app.close().catch(() => {});
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
