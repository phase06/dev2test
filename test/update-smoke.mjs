// A real update: builds an old version of the app, serves the installer in release/ from a stand-in for GitHub Releases,
// and lets the old app update itself, once with "Restart to update" and once by quitting.
//   npm run dist && xvfb-run -a npm run test:update      (xvfb only needed on headless Linux; also needs playwright)
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const stop = (why) => (console.error(why), process.exit(2));
if (process.platform === 'darwin') stop('Not tested on macOS: there the app does not install updates by itself.');
if (windows && !process.env.CI) stop('On Windows this test installs and uninstalls Crew for the current user, so it would remove your own copy. It runs only in CI.');

const { version, repository } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const OLD = '0.0.1';
const file = (v) => (windows ? `Crew-${v}-win-x64.exe` : `Crew-${v}-linux-x86_64.AppImage`);
const release = path.join(root, 'release');
for (const f of [file(version), windows ? 'latest.yml' : 'latest-linux.yml']) if (!fs.existsSync(path.join(release, f))) stop(`No release/${f}. Run \`npm run dist\` first.`);

const { _electron } = createRequire(import.meta.url)('playwright');
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-update-')));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    const r = await fn();
    if (r) return r;
  }
  throw new Error('Timed out waiting for ' + what);
}
const assert = (ok, what) => { if (!ok) throw new Error(what); };
const sha = (f) => crypto.createHash('sha512').update(fs.readFileSync(f)).digest('hex');
const powershell = (script) => execFileSync('powershell', ['-NoProfile', '-Command', `${script}; exit 0`], { encoding: 'utf8' }).trim();

/** The answers of GitHub that the updater asks for, at the paths of a GitHub Enterprise host. */
const downloads = [];
const github = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  const base = new URL(repository).pathname;
  if (pathname === `${base}/releases.atom`) return res.end(`<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>v${version}</title><link rel="alternate" type="text/html" href="${repository}/releases/tag/v${version}"/><content type="html">Notes</content></entry></feed>`);
  if (pathname === `/api/v3/repos${base}/releases/latest`) return res.end(JSON.stringify({ tag_name: `v${version}` }));
  const dir = `${base}/releases/download/v${version}/`;
  const f = path.join(release, path.basename(pathname));
  if (!pathname.startsWith(dir) || !fs.existsSync(f)) return res.writeHead(404).end();
  downloads.push(path.basename(f));
  const size = fs.statSync(f).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const start = range ? Number(range[1]) : 0;
  const end = range?.[2] ? Number(range[2]) : size - 1;
  res.writeHead(range ? 206 : 200, { 'content-length': end - start + 1, ...(range && { 'content-range': `bytes ${start}-${end}/${size}` }) });
  fs.createReadStream(f, { start, end }).pipe(res);
});
await new Promise((r) => github.listen(0, '127.0.0.1', r));
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

function buildOld() {
  // The runtime has its version built in, so the old build gets the old one there too. That tells the two apart.
  const hook = path.join(tmp, 'stamp-old.cjs');
  fs.writeFileSync(hook, `const fs = require('node:fs'), path = require('node:path');
exports.default = ({ appOutDir }) => {
  const f = path.join(appOutDir, 'resources', 'app.asar.unpacked', 'dist', 'crew-runtime.mjs');
  const code = fs.readFileSync(f, 'utf8'), stamped = code.replace(${JSON.stringify(`var version = "${version}"`)}, 'var version = "${OLD}"');
  if (stamped === code) throw new Error('No version found in the runtime');
  fs.writeFileSync(f, stamped);
};`);
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron-builder', 'cli.js'), ...(windows ? ['--win', 'nsis'] : ['--linux', 'AppImage']), '--publish', 'never',
    `-c.extraMetadata.version=${OLD}`, `-c.directories.output=${path.join(tmp, 'old')}`, `-c.afterPack=${hook}`,
    `-c.publish.host=127.0.0.1:${github.address().port}`, '-c.publish.protocol=http'], { cwd: root, stdio: 'inherit' });
  return path.join(tmp, 'old', file(OLD));
}

/** Ids of the processes whose program is in this folder. */
function processes(folder) {
  if (windows) return powershell(`Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '${folder}\\*' } | ForEach-Object { $_.ProcessId }`).split(/\s+/).filter(Boolean).map(Number);
  return fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).filter((p) => {
    try { return fs.readlinkSync(`/proc/${p}/exe`).startsWith(folder + path.sep); } catch { return false; }
  }).map(Number);
}

async function scenario(name, oldInstaller, run) {
  const dir = path.join(tmp, name);
  const app = path.join(dir, 'app'), home = path.join(dir, 'data');
  const env = { CREW_HOME: home, CREW_PORT: String(await freePort()) };
  fs.mkdirSync(app, { recursive: true });
  let exe;
  if (windows) {
    execFileSync(oldInstaller, ['/S', '/currentuser', `/D=${app}`]);
    exe = path.join(app, 'Crew.exe');
    // The installer lets the desktop shell start the new version, which passes on its own environment.
    for (const [k, v] of Object.entries(env)) execFileSync('setx', [k, v]);
  } else {
    exe = path.join(app, file(OLD));
    fs.copyFileSync(oldInstaller, exe);
    fs.chmodSync(exe, 0o755);
    // No FUSE and no sandbox needed: containers, CI and root have neither. The new version is started without arguments.
    // It unpacks itself in TMPDIR, so all its processes run from there.
    Object.assign(env, { TMPDIR: dir, APPIMAGE_EXTRACT_AND_RUN: '1', ELECTRON_DISABLE_SANDBOX: '1', XDG_CACHE_HOME: path.join(dir, 'cache'), XDG_CONFIG_HOME: path.join(dir, 'config') });
  }
  const mine = () => processes(dir);
  const installed = () => {
    if (windows) return powershell(`(Get-Item '${exe}' -ErrorAction SilentlyContinue).VersionInfo.ProductVersion`).startsWith(version.split('-')[0]) && !processes(path.join(process.env.LOCALAPPDATA, 'crew-updater')).length;
    return fs.readdirSync(app).join() === file(version) && sha(path.join(app, file(version))) === sha(path.join(release, file(version)));
  };
  const api = async (method, p, body) => {
    const { token } = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    const r = await fetch(`http://127.0.0.1:${env.CREW_PORT}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`${method} ${p}: ${r.status}`);
    return r.json();
  };
  const running = () => api('GET', '/api/info').then((i) => i.version, () => null);
  let old;
  try {
    old = await _electron.launch({ executablePath: exe, env: { ...process.env, ...env }, timeout: 60000 });
    const child = old.process(); // not to be had from `old` once the app is gone
    const gone = () => until(() => child.exitCode !== null, 'the old app to quit', 60000);
    const win = await old.firstWindow();
    const button = win.getByRole('button', { name: 'Restart to update' });
    await button.waitFor({ timeout: 120000 });
    const before = await old.evaluate(({ app }) => app.getVersion());
    assert(before === OLD && (await running()) === OLD, `The old app is ${before} and its runtime ${await running()}, not ${OLD}`);
    await api('PUT', '/api/team-memory', { text: `Written before the update (${name}).` });
    await run({ old, button, gone, installed, running, mine, api });
  } finally {
    // Quit what still runs. On Linux only the app's main process gets the signal, the others follow it.
    const isMain = (p) => { try { return /\/crew\0*$/.test(fs.readFileSync(`/proc/${p}/cmdline`, 'latin1')); } catch { return false; } };
    const signal = (list, s) => list.forEach((p) => { try { process.kill(p, s); } catch { /* gone */ } });
    signal(windows ? mine() : mine().filter(isMain), 'SIGTERM');
    await until(() => !mine().length, 'the app to end', 15000).catch(() => signal(mine(), 'SIGKILL'));
    if (windows) {
      for (const k of Object.keys(env)) execFileSync('reg', ['delete', 'HKCU\\Environment', '/v', k, '/f']);
      const uninstaller = path.join(app, 'Uninstall Crew.exe');
      if (fs.existsSync(uninstaller)) execFileSync(uninstaller, ['/S', '/currentuser', `_?=${app}`]);
    }
  }
}

try {
  const old = buildOld();
  await scenario('restart', old, async ({ button, gone, installed, running, api }) => {
    await button.click();
    await gone();
    await until(async () => (await running()) === version, `version ${version} to start by itself`, 180000);
    await until(installed, `version ${version} to be what is installed`, 60000);
    const { text } = await api('GET', '/api/team-memory');
    assert(text === 'Written before the update (restart).', 'The team memory did not survive the update: ' + text);
    console.log(`Restart to update OK: ${OLD} installed ${version} and started it with its data. Downloaded: ${[...new Set(downloads)].join(', ')}`);
  });
  await scenario('quit', old, async ({ old: app, gone, installed, running, mine }) => {
    await app.evaluate(({ app }) => app.quit()).catch(() => {}); // the app can be gone before it answers
    await gone();
    await until(installed, `version ${version} to be installed`, 120000);
    await sleep(5000);
    const left = mine();
    assert(!left.length && !(await running()), `Quitting started the app again (${left})`);
    console.log(`Update on quit OK: ${OLD} installed ${version} and nothing was started.`);
  });
} catch (e) {
  console.error('Update FAILED:', e.message);
  process.exitCode = 1;
} finally {
  github.close();
  github.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
