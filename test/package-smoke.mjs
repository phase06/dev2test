// Smoke test for a packaged build: launches the installed app (not the source tree), checks the
// window shows the UI, then drives a teammate conversation through the bundled runtime.
//   node test/package-smoke.mjs <path to the app executable>      (xvfb-run -a on headless Linux)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock } from './mock-provider.mjs';

const exe = process.argv[2];
if (!exe || !fs.existsSync(exe)) {
  console.error('usage: node test/package-smoke.mjs <app executable>');
  process.exit(2);
}
const { _electron } = createRequire(import.meta.url)('playwright');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pkg-'));
const mock = await startMock();
let app;
try {
  app = await _electron.launch({ executablePath: exe, args: ['--no-sandbox'], env: { ...process.env, CREW_HOME: home } });
  const win = await app.firstWindow();
  await win.getByText('Connect a model').waitFor({ timeout: 30000 });
  const origin = new URL(win.url()).origin;

  // The runtime inside the package works end to end: configure it and hold a conversation.
  const { token } = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  const api = async (m, p, b) => {
    const r = await fetch(origin + p, { method: m, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: b && JSON.stringify(b) });
    if (!r.ok) throw new Error(`${m} ${p}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  const info = await api('GET', '/api/info');
  await api('PUT', '/api/config', { providers: [{ id: 'm', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, models: ['mock-large'] }] });
  const bot = await api('POST', '/api/bots', { name: 'Ada', providerId: 'm', model: 'mock-large', policy: 'auto', isolation: 'host' });
  const t = await api('POST', '/api/threads', { members: [bot.id] });
  await api('POST', `/api/threads/${t.id}/messages`, { text: 'run the build' });
  let reply;
  for (let i = 0; i < 100 && !reply; i++) {
    await new Promise((r) => setTimeout(r, 100));
    reply = (await api('GET', `/api/threads/${t.id}/messages`)).find((m) => m.author.type === 'bot' && m.status === 'done');
  }
  if (!reply) throw new Error('no reply from the teammate');
  const shell = reply.parts.find((p) => p.type === 'tool');
  // Windows runs shell commands in PowerShell, where $CREW_BOT is not the environment variable.
  const want = process.platform === 'win32' ? /hello-from-/ : /hello-from-Ada/;
  if (!want.test(shell?.result ?? '')) throw new Error(`shell tool did not run: ${JSON.stringify(shell)}`);

  // And the UI shows it.
  await win.reload();
  await win.getByRole('button', { name: /^Ada\b/ }).click();
  await win.getByText(/hello-from-/).first().waitFor({ timeout: 10000 });
  console.log(`Packaged app OK: runtime ${info.version} on ${info.platform}, UI at ${origin}, teammate ran a shell command.`);
} catch (e) {
  console.error('Packaged app FAILED:', e.message);
  process.exitCode = 1;
} finally {
  await app?.close().catch(() => {});
  mock.close();
  fs.rmSync(home, { recursive: true, force: true });
}
