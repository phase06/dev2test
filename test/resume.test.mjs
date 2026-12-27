// Work that a restart of the runtime cuts off, and how it goes on. Run `npm run build:runtime` first.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMock } from './mock-provider.mjs';

const WIN = process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-resume-'));
const kids = new Set();
const mock = await startMock();
const baseUrl = `http://127.0.0.1:${mock.address().port}/v1`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('Timed out waiting for ' + what);
}
after(async () => {
  for (const k of kids) k.kill();
  mock.close();
  await sleep(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Quitting can take a while, when a connector is slow to end. Nothing may be written or recorded in that time. */
const SLOW_EXIT = 'const exit = process.exit; process.exit = (code) => void setTimeout(exit, 600, code);';
const LATER = "const now = Date.now; process.on('message', (m) => m === 'later' && (Date.now = () => now() + 60000));";
let n = 0;
/** A runtime with its own data and two teammates: Ada acts on her own, Rex asks first. */
async function crew() {
  const rt = { home: path.join(tmp, String(++n)) };
  rt.start = async () => {
    rt.child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...process.env, CREW_HOME: rt.home }, execArgv: ['--import', `data:text/javascript,${encodeURIComponent(SLOW_EXIT + LATER)}`], silent: true });
    rt.child.stdout.resume(), rt.child.stderr.resume();
    kids.add(rt.child);
    const ready = await new Promise((resolve) => rt.child.on('message', (m) => m.ready && resolve(m)));
    rt.api = async (method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${ready.port}${p}`, { method, headers: { authorization: `Bearer ${ready.token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const j = await r.json();
      if (!r.ok) throw new Error(`${r.status} ${j.error}`);
      return j;
    };
  };
  const end = async (how) => {
    const exited = new Promise((r) => rt.child.on('exit', r));
    how();
    await exited;
    kids.delete(rt.child);
  };
  /** End it as the desktop app does, with time to save. */
  rt.quit = () => end(() => rt.child.disconnect());
  /** End it as a crash does, with everything older than a moment on disk. */
  rt.crash = async () => (await sleep(300), end(() => rt.child.kill('SIGKILL')));
  /** Let a minute pass on its clock, so that it looks again at what it had cached. */
  rt.later = async () => (rt.child.send('later'), await sleep(100));
  rt.msgs = (t) => rt.api('GET', `/api/threads/${t}/messages`);
  rt.runs = async (t) => (await rt.msgs(t)).filter((m) => m.author.type === 'bot');
  rt.send = (t, text) => rt.api('POST', `/api/threads/${t}/messages`, { text });
  rt.chat = async (...bots) => (await rt.api('POST', '/api/threads', { members: bots.map((b) => b.id) })).id;
  /** Wait until every teammate is idle, and return the runs of a conversation. */
  rt.settled = async (t, count = 1) => {
    await until(async () => { const r = await rt.runs(t); return r.length >= count && r.every((m) => m.status !== 'streaming' && !m.cut); }, `${count} finished run(s)`);
    await until(async () => !(await rt.api('GET', '/api/status')).threads.length, 'every run to end');
    await sleep(200);
    return rt.runs(t);
  };
  rt.file = (bot, name) => path.join(rt.home, 'workspaces', bot.id, name);
  await rt.start();
  await rt.api('PUT', '/api/config', {
    providers: [
      { id: 'mock', name: 'Mock', kind: 'openai', baseUrl, models: ['mock-large'], prices: { 'mock-large': { input: 1000, output: 0, cacheRead: 1000 } } },
      { id: 'ant', name: 'Ant', kind: 'anthropic', stream: false, baseUrl, models: ['mock-large'] },
    ],
  });
  const bot = (name, more) => rt.api('POST', '/api/bots', { name, providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host', ...more });
  [rt.ada, rt.rex, rt.claude] = [await bot('Ada'), await bot('Rex', { policy: 'ask' }), await bot('Claude', { providerId: 'ant' })];
  return rt;
}

const play = (...steps) => `do ${JSON.stringify(steps)}`;
const text = (m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
const tools = (m) => m.parts.filter((p) => p.type === 'tool');
const contentOf = (m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((c) => c.text ?? '').join('\n'));
const read = (f) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return ''; // not there yet, or Windows has it locked while a command writes to it
  }
};
/** A command that notes in log.txt that it began and, seconds later, that it ended. On Windows a program it started does the latter: the shell itself always ends with the runtime. */
const slow = (s) => ['shell', { command: WIN ? `Add-Content log.txt began; powershell -NoProfile -Command "Start-Sleep ${s}; Add-Content log.txt ended"` : `echo began >> log.txt; sleep ${s}; echo ended >> log.txt` }];
const quick = ['write_file', { path: 'first.txt', content: 'x' }];
const UNKNOWN = /Crew restarted while this ran\. .*Check before you run it again/;
const NOTE = '[Crew restarted here.';

test('a routine cut off by quitting goes on after its last finished step, as the same run', async () => {
  const rt = await crew();
  const { id } = await rt.api('POST', '/api/routines', { name: 'Nightly', botId: rt.ada.id, cron: '', enabled: true, prompt: play([quick], [slow(6), ['write_file', { path: 'later.txt', content: 'x' }]], [quick], 'all done') });
  await rt.api('POST', `/api/routines/${id}/run`);
  const log = rt.file(rt.ada, 'log.txt');
  await until(() => /began/.test(read(log)), 'the command to begin');
  const t = (await rt.api('GET', '/api/routines'))[0].threadId;
  const [before] = await rt.runs(t);
  const quitAt = Date.now();
  await rt.quit();
  assert.ok(Date.now() - quitAt < 4000, 'quitting does not wait for the command');
  mock.requests.length = 0;
  await rt.start();
  const [run, ...others] = await rt.settled(t);
  assert.equal(others.length, 0);
  assert.equal(run.id, before.id);
  assert.deepEqual([run.status, text(run), run.restarts], ['done', 'all done', [3]]);
  const [a, b, c, d] = tools(run);
  assert.deepEqual([a, b, c, d].map((p) => p.status), ['done', 'error', 'error', 'done']);
  assert.match(b.result, UNKNOWN);
  assert.match(c.result, /^Not run: /);
  assert.equal(fs.existsSync(rt.file(rt.ada, 'later.txt')), false);

  const { messages } = mock.requests[0];
  assert.equal(contentOf(messages.find((m) => m.role === 'tool')), a.result, 'the model still has what it did before');
  assert.ok(contentOf(messages.at(-1)).startsWith(NOTE));
  assert.equal(run.usage.calls, 4, 'usage covers the time before the restart');
  assert.ok(run.cost > before.cost);
  const history = (await rt.api('GET', '/api/history?type=run')).filter((r) => r.threadId === t);
  assert.deepEqual(history.map((r) => [r.id, r.trigger, r.status, r.tools.length]), [[run.id, 'routine', 'done', 4]]);
  assert.equal((await rt.api('GET', '/api/threads')).find((x) => x.id === t).due, undefined);

  await sleep(Math.max(0, quitAt + 7500 - Date.now()));
  assert.equal(read(log).trim(), 'began', 'quitting ended the command, and nothing ran it again');
  await rt.quit();
});

test('after a crash the model learns that a command may have run, and its thinking is still replayed', async () => {
  const rt = await crew();
  const t = await rt.chat(rt.claude);
  await rt.send(t, play([quick], [slow(3)], 'checked'));
  await until(() => /began/.test(read(rt.file(rt.claude, 'log.txt'))), 'the command to begin');
  await rt.crash();
  mock.requests.length = 0;
  await rt.start();
  const [run] = await rt.settled(t);
  assert.deepEqual([run.status, text(run)], ['done', 'checked']);
  assert.match(tools(run)[1].result, UNKNOWN);
  assert.equal((await rt.api('GET', '/api/history?type=run'))[0].trigger, 'user');
  const { messages } = mock.requests[0];
  const turns = messages.filter((m) => m.role === 'assistant');
  assert.deepEqual(turns.map((m) => m.content.map((c) => c.type)), [['thinking', 'tool_use'], ['thinking', 'tool_use']]);
  const results = messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === 'tool_result');
  assert.deepEqual(results.map((r) => r.tool_use_id), turns.map((m) => m.content[1].id));
  await rt.quit();
});

test('a tool that ran milliseconds before a crash is known to the model afterwards', async () => {
  const rt = await crew();
  const t = await rt.chat(rt.ada);
  await rt.send(t, play([quick], 'ok'));
  for (const end = Date.now() + 8000; !fs.existsSync(rt.file(rt.ada, 'first.txt')) && Date.now() < end; ) await new Promise(setImmediate);
  const exited = new Promise((r) => rt.child.on('exit', r));
  rt.child.kill('SIGKILL');
  await exited;
  mock.requests.length = 0;
  await rt.start();
  const [run] = await rt.settled(t);
  assert.deepEqual([tools(run).length, text(run)], [1, 'ok'], 'it did not run again');
  assert.ok(mock.requests[0].messages.some((m) => m.tool_calls?.[0].function.name === 'write_file'));
  await rt.quit();
});

test('cut-off work waits until the connectors are ready', async () => {
  const rt = await crew();
  const cfg = path.join(rt.home, 'calc.json');
  fs.writeFileSync(cfg, JSON.stringify({ greet: 1500 }));
  await rt.api('PUT', '/api/config', { mcpServers: [{ name: 'calc', command: `node "${fileURLToPath(new URL('./fake-mcp.mjs', import.meta.url))}" "${cfg}"`, enabled: true }] });
  const t = await rt.chat(rt.ada);
  await rt.send(t, play({ gate: 'connected', text: 'ok' }));
  await until(async () => (await rt.runs(t))[0]?.stepStarts, 'the run');
  await rt.crash();
  mock.requests.length = 0;
  mock.gates.add('connected');
  await rt.start();
  await rt.settled(t);
  assert.ok(mock.requests[0].tools.some((x) => x.function.name === 'mcp__calc__add'));
  await rt.quit();
});

test('a reply cut off halfway is written again, not twice', async () => {
  const rt = await crew();
  const t = await rt.chat(rt.ada);
  const long = Array.from({ length: 150 }, (_, i) => `word${i}`).join(' ');
  await rt.send(t, play([quick], long));
  await until(async () => /word20\b/.test(text((await rt.runs(t))[0] ?? { parts: [] })), 'part of the reply');
  await rt.quit();
  assert.match(read(path.join(rt.home, 'messages', `${t}.json`)), /word20\b/, 'the part was saved');
  await rt.start();
  const [run] = await rt.settled(t);
  assert.equal(text(run), long);
  assert.equal(tools(run).length, 1);
  await rt.quit();
});

test('a call that waited for approval is asked for again after a restart, and has not run', async () => {
  const rt = await crew();
  const t = await rt.chat(rt.rex);
  const waiting = () => until(async () => (await rt.api('GET', '/api/status')).approvals[0], 'the approval');
  await rt.send(t, play([quick], [quick], 'written'));
  const old = await waiting();
  await rt.quit();
  await rt.start();
  const now = await waiting();
  assert.notEqual(now.id, old.id);
  assert.equal(fs.existsSync(rt.file(rt.rex, 'first.txt')), false);
  assert.equal((await rt.api('POST', `/api/approvals/${old.id}`, { decision: 'approve' })).ok, false, 'the old question is void');
  await rt.api('POST', `/api/approvals/${now.id}`, { decision: 'approve' });
  const [run] = await rt.settled(t);
  assert.deepEqual([tools(run).map((p) => p.status), text(run)], [['error', 'done'], 'written']);
  assert.match(tools(run)[0].result, /^Not run: /);
  assert.deepEqual([tools(run)[0].decision, tools(run)[0].approvalId], [undefined, undefined], 'nobody denied it');
  assert.equal(fs.existsSync(rt.file(rt.rex, 'first.txt')), true);
  await rt.quit();
});

test('a container teammate goes on after quitting and after a crash, and its old command is ended first', async (ctx) => {
  const rt = await crew();
  const { available, engine } = (await rt.api('GET', '/api/info')).sandbox;
  if (!available) return ctx.skip('no container engine on this machine');
  await rt.api('PUT', '/api/config', { sandbox: { image: 'debian:bookworm-slim', network: false, asRoot: true } });
  const bot = (name) => rt.api('POST', '/api/bots', { name, providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'container' });
  const [ivy, max] = [await bot('Ivy'), await bot('Max')];
  const other = `crew-other-${path.basename(tmp)}`; // as if it were another runtime's
  const docker = (...args) => execFileSync(engine, args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const running = (name) => docker('inspect', '-f', '{{.State.Running}}', name) === 'true';
  const log = (name) => read(rt.file(ivy, name)).trim().split('\n');
  const begin = async (name) => {
    const t = await rt.chat(ivy);
    const look = "cat /tmp/mark; cat /proc/[0-9]*/cmdline | tr '\\0' ' ' | grep -c '[s]leep 300'; true";
    await rt.send(t, play([['shell', { command: 'echo here > /tmp/mark' }]], [['shell', { command: `echo began >> ${name}; sleep 300; echo ended >> ${name}` }]], [['shell', { command: look }]], 'ok'));
    const did = async () => JSON.stringify((await rt.runs(t)).map((r) => [r.status, ...r.parts.map((p) => p.result ?? p.text ?? p.status)]));
    const began = () => log(name)[0] === 'began';
    // It can mean pulling the image. When that fails the run ends without the command, and only the run says why.
    await until(async () => began() || (await rt.runs(t)).some((r) => r.status !== 'streaming'), 'the command to begin', 120000).catch(async (e) => assert.fail(`${e.message}: ${await did()}`));
    assert.ok(began(), `the command never began: ${await did()}`);
    return t;
  };
  const check = async (t) => {
    const [run, ...others] = await rt.settled(t);
    assert.deepEqual([run.status, text(run), others.length], ['done', 'ok', 0]);
    assert.match(tools(run)[1].result, UNKNOWN);
    assert.match(tools(run)[2].result, /^here\n0\n/, 'it is the same container, without the old command');
  };
  try {
    const quit = await begin('quit.txt');
    await rt.quit();
    assert.equal(running(`crew-${ivy.id}`), false);
    await rt.start();
    await check(quit);
    assert.deepEqual(log('quit.txt'), ['began']);

    const idle = await rt.chat(max);
    await rt.send(idle, play([['shell', { command: 'nohup sleep 300 > /dev/null 2>&1 &' }]], 'ok'));
    await rt.settled(idle);
    docker('run', '-d', '--name', other, '--label', 'crew.rt=other', 'debian:bookworm-slim', 'sleep', '300');
    const crash = await begin('crash.txt');
    await rt.crash();
    assert.deepEqual([ivy.id, max.id].map((id) => running(`crew-${id}`)), [true, true], 'a crash ends nothing');
    await rt.start();
    await check(crash);
    assert.deepEqual(log('crash.txt'), ['began']);
    assert.equal(running(`crew-${max.id}`), false, 'also for a teammate with nothing to go on with');
    assert.equal(running(other), true);

    const live = await rt.chat(ivy);
    await rt.send(live, play([['shell', { command: 'echo began > live.txt; sleep 3; echo ended' }]], 'ok'));
    await until(() => log('live.txt')[0] === 'began', 'the command to begin');
    await rt.later();
    await rt.api('GET', '/api/info');
    assert.match(tools((await rt.settled(live))[0])[0].result, /^ended\n+\[exit code: 0\]$/, 'looking for the engine again ends nothing');
    await rt.quit();
  } finally {
    docker('rm', '-f', `crew-${ivy.id}`, `crew-${max.id}`, other); // also when the runtime is down
  }
});

test('a runtime does not start on data that another one uses, by any path to it', async () => {
  const rt = await crew();
  const link = path.join(tmp, 'link');
  fs.symlinkSync(rt.home, link, 'junction');
  const start = (home, ...args) => {
    const child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), args, { env: { ...process.env, CREW_HOME: home }, silent: true });
    kids.add(child);
    return child;
  };
  const run = (...args) => {
    const child = start(...args);
    const got = { out: '', messages: [] };
    child.stdout.on('data', (d) => (got.out += d));
    child.stderr.on('data', (d) => (got.out += d));
    child.on('message', (m) => got.messages.push(m));
    return new Promise((r) => child.on('close', (code) => (kids.delete(child), r({ ...got, code }))));
  };
  const config = () => JSON.parse(read(path.join(rt.home, 'config.json')));
  const long = path.join(tmp, 'long'.repeat(25)); // too long for the path of a socket
  const first = start(long, '--port', '0');
  await new Promise((r) => first.on('message', r));
  const [token, ...refused] = await Promise.all([run(link, '--token'), run(link, '--port', '0', '--name', 'Second'), run(long, '--port', '0')]);
  for (const r of refused) {
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Could not start: another Crew runtime uses the data in /);
    assert.equal(r.messages.length, 1);
    assert.match(r.messages[0].failed, /another Crew runtime/);
  }
  assert.equal(token.code, 0);
  assert.equal(token.out.trim(), config().token, 'the token can be read meanwhile');
  assert.notEqual(config().name, 'Second');
  await rt.api('GET', '/api/info');
  first.disconnect();
  await new Promise((r) => first.on('exit', r));
  await rt.quit();
});

test('a runtime that starts while the last one is still quitting waits for it', async () => {
  const rt = await crew();
  const last = rt.child;
  let ended = false;
  last.on('exit', () => (ended = true));
  const quit = rt.quit();
  await rt.start();
  assert.ok(ended);
  await quit;
  await rt.api('GET', '/api/info');
  await rt.quit();
});

test('messages that waited their turn are still answered, once each', async () => {
  const rt = await crew();
  const group = await rt.chat(rt.ada, rt.rex);
  const direct = await rt.chat(rt.ada);
  await rt.send(group, `@Ada @Rex ${play({ gate: 'never', text: 'x' })}`);
  await rt.send(direct, play([quick], { gate: 'open', text: 'saw it' }));
  await until(async () => (await rt.runs(direct))[0]?.parts.length, 'the first step');
  await rt.send(direct, 'one more thing');
  await rt.crash();
  mock.requests.length = 0;
  mock.gates.add('never').add('open');
  await rt.start();
  assert.deepEqual((await rt.settled(group, 2)).map((m) => [m.author.name, m.status]), [['Ada', 'done'], ['Rex', 'done']]);
  const [run, ...others] = await rt.settled(direct);
  assert.deepEqual([others.length, run.joined.length], [0, 1], 'the run took the later message in');
  assert.ok(mock.requests.some((r) => r.messages.some((m) => contentOf(m) === 'one more thing')));
  await rt.quit();
});

test('what the user stopped stays stopped after a restart', async () => {
  const rt = await crew();
  const t = await rt.chat(rt.ada);
  await rt.send(t, play([slow(20)], 'never said'));
  await until(() => /began/.test(read(rt.file(rt.ada, 'log.txt'))), 'the command to begin');
  await rt.api('POST', `/api/threads/${t}/stop`);
  await rt.settled(t);
  await rt.crash();
  await rt.start();
  await sleep(500);
  const [run, ...others] = await rt.runs(t);
  assert.deepEqual([run.status, run.cut, others.length], ['stopped', undefined, 0]);
  await rt.quit();
});

test('work goes on after at most three restarts, and not when the runtime was off for more than a day', async () => {
  const rt = await crew();
  const notices = async (t) => (await rt.msgs(t)).filter((m) => m.author.name === 'Crew').map(text);
  const t = await rt.chat(rt.ada);
  await rt.send(t, play([quick], { gate: 'shut', text: 'x' }));
  for (let i = 0; i < 4; i++) {
    await until(async () => { const [m] = await rt.runs(t); return m?.status === 'streaming' && m.stepStarts?.length === 2; }, `the second step, start ${i}`);
    assert.deepEqual((await rt.runs(t))[0].restarts?.length ?? 0, i);
    await rt.crash();
    await rt.start();
  }
  const [run, ...others] = await rt.runs(t);
  assert.deepEqual([run.status, run.cut, run.restarts.length, others.length], ['stopped', true, 3, 0]);
  assert.deepEqual(await notices(t), ['Ada did not go on with this after a restart: Crew has restarted 4 times during it. Write "continue" if it should.']);

  const late = await rt.chat(rt.ada);
  await rt.send(late, play({ gate: 'shut', text: 'x' }));
  await until(async () => (await rt.runs(late))[0], 'the run');
  await rt.crash();
  const old = Date.now() / 1000 - 25 * 3600;
  for (const f of ['threads.json', `messages/${late}.json`]) fs.utimesSync(path.join(rt.home, f), old, old);
  await rt.start();
  await sleep(300);
  assert.deepEqual((await rt.runs(late)).map((m) => [m.status, m.cut]), [['stopped', true]]);
  assert.match((await notices(late))[0], /Crew was off for more than a day/);
  mock.gates.add('shut');
  await rt.send(late, 'continue');
  await until(async () => (await rt.runs(late))[1]?.status === 'done', 'an answer to "continue"');
  await rt.crash();
  await rt.start();
  await sleep(300);
  assert.deepEqual([(await rt.runs(late)).length, (await notices(late)).length, (await notices(t)).length], [2, 1, 1], 'it is said once, and nothing goes on later');
  await rt.quit();
});
