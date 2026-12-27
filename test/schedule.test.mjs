// Routines that start by themselves, on the real clock: this file takes one to two minutes. Run `npm run build:runtime` first.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock } from './mock-provider.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-schedule-'));
const mock = await startMock();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child, api;

async function start() {
  child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...process.env, CREW_HOME: home }, silent: true });
  child.stdout.resume(), child.stderr.resume();
  const { port, token } = await new Promise((resolve) => child.on('message', (m) => m.ready && resolve(m)));
  api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${r.status} ${j.error}`);
    return j;
  };
}
async function quit() {
  const exited = new Promise((r) => child.on('exit', r));
  child.disconnect();
  await exited;
}
after(async () => {
  child?.kill();
  mock.close();
  await sleep(300);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test('a routine starts at its time, once a minute at most, also when Crew restarts in that minute', async () => {
  const early = 10;
  if (new Date().getSeconds() > early) await sleep(60000 - (Date.now() % 60000));
  await start();
  await api('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, models: ['mock-large'] }] });
  const bot = await api('POST', '/api/bots', { name: 'Ada', providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host' });
  const soon = new Date(Date.now() + 30 * 60000).getMinutes();
  for (const [name, more] of [['due', {}], ['paused', { enabled: false }], ['later', { cron: `${soon} * * * *` }], ['by hand', { cron: '' }]])
    await api('POST', '/api/routines', { name, botId: bot.id, prompt: 'say hello', cron: '* * * * *', enabled: true, ...more });
  const routines = async () => Object.fromEntries((await api('GET', '/api/routines')).map((r) => [r.name, r]));
  /** The minutes in which the routine that is due was started, and how its runs ended. */
  const started = async () => {
    const { due } = await routines();
    const all = due.threadId ? await api('GET', `/api/threads/${due.threadId}/messages`) : [];
    return { minutes: all.filter((m) => m.author.type === 'system').map((m) => Math.floor(m.ts / 60000)), ends: all.filter((m) => m.author.type === 'bot').map((m) => m.status) };
  };

  const by = Date.now() + 25000; // it looks at the clock every 15 seconds
  while (Date.now() < by && !(await started()).ends.includes('done')) await sleep(100);
  const first = await started();
  assert.deepEqual([first.minutes.length, first.ends], [1, ['done']]);

  await quit();
  await start();
  await sleep(17000);
  const { minutes } = await started();
  assert.equal(new Set(minutes).size, minutes.length, 'not twice in one minute');
  const { paused, later, 'by hand': byHand } = await routines();
  assert.deepEqual([paused.lastRun, later.lastRun, byHand.lastRun], [undefined, undefined, undefined]);
});
