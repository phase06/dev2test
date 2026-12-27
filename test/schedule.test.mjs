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
/** Long enough for the runtime to look at the clock, which it does every 15 seconds. */
async function until(fn, what, ms = 30000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return;
  throw new Error('Timed out waiting for ' + what);
}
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

test('a routine starts at its time, once a minute at most, also when Crew restarts in that minute', { timeout: 300000 }, async () => {
  const minute = () => Math.floor(Date.now() / 60000);
  const nextMinute = () => sleep(60000 - (Date.now() % 60000));
  if (Date.now() % 60000 > 10000) await nextMinute();
  await start();
  await api('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, models: ['mock-large'] }] });
  const bot = await api('POST', '/api/bots', { name: 'Ada', providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host' });
  const soon = new Date(Date.now() + 30 * 60000).getMinutes();
  for (const [name, more] of [['due', {}], ['paused', { enabled: false }], ['later', { cron: `${soon} * * * *` }], ['by hand', { cron: '' }]])
    await api('POST', '/api/routines', { name, botId: bot.id, prompt: 'say hello', cron: '* * * * *', enabled: true, ...more });
  // Days of the month and weekdays, as lists of two, so that they hold when the test runs past midnight.
  const days = (from, of) => [from, from + 1].map((n) => of(new Date(Date.now() + n * 86400000))).join();
  const [day, otherDay] = [0, 10].map((n) => days(n, (d) => d.getDate()));
  const [weekday, otherWeekday] = [0, 3].map((n) => days(n, (d) => d.getDay()));
  const byDay = { 'day or weekday, by day': [day, otherWeekday], 'day or weekday, by weekday': [otherDay, weekday] };
  const notToday = { 'neither': [otherDay, otherWeekday], 'day only': [otherDay, '*'], 'weekday only': ['*', otherWeekday], 'every day and weekday': ['*/1', otherWeekday], 'day and every weekday': [otherDay, '*/1'] };
  for (const [name, [d, w]] of Object.entries({ ...byDay, ...notToday }))
    await api('POST', '/api/routines', { name, botId: bot.id, prompt: 'say hello', cron: `* * ${d} * ${w}`, enabled: true });
  const routines = async () => Object.fromEntries((await api('GET', '/api/routines')).map((r) => [r.name, r]));
  /** The minutes in which the routine that is due was started, and how its runs ended. */
  const started = async () => {
    const { due } = await routines();
    const all = due.threadId ? await api('GET', `/api/threads/${due.threadId}/messages`) : [];
    return { minutes: all.filter((m) => m.author.type === 'system').map((m) => Math.floor(m.ts / 60000)), ends: all.filter((m) => m.author.type === 'bot').map((m) => m.status) };
  };

  await until(async () => (await started()).ends.includes('done'), 'the first run');
  const first = await started();
  assert.deepEqual([first.minutes.length, first.ends], [1, ['done']]);
  // One look at the clock starts everything that is due.
  assert.deepEqual(Object.values(await routines()).filter((r) => r.lastRun).map((r) => r.name).sort(), [...Object.keys(byDay), 'due'].sort());

  let sameMinute = false; // on a slow computer the look at the clock after the restart may come too late to tell anything
  for (let tries = 0; !sameMinute && tries < 3; tries++) {
    if (tries) {
      await nextMinute();
      await until(async () => (await started()).minutes.includes(minute()), 'the start of this minute');
    }
    const at = minute();
    await quit();
    await start();
    await sleep(17000);
    sameMinute = minute() === at;
  }
  assert.ok(sameMinute, 'a restart and a look at the clock within one minute');
  const { minutes } = await started();
  assert.equal(new Set(minutes).size, minutes.length, 'not twice in one minute');
  const { paused, later, 'by hand': byHand } = await routines();
  assert.deepEqual([paused.lastRun, later.lastRun, byHand.lastRun], [undefined, undefined, undefined]);
  assert.deepEqual(Object.values(await routines()).filter((r) => r.name in notToday && r.lastRun), []);
});
