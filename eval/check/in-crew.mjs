// One task in a separate copy of Crew with an empty data folder: a real teammate writes a file and the AI check lets it.
// The teammate has file tools only, so it cannot leave its workspace.   node eval/check/in-crew.mjs --dry | --live
import { fork } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const live = process.argv.includes('--live');
if (live === process.argv.includes('--dry')) throw new Error('Say either --dry or --live.');
if (live && !process.env.CREW_TEST_KEY) throw new Error('CREW_TEST_KEY is not set.');
if (!live) process.env.CREW_TEST_KEY = 'not-a-key';
const model = 'claude-sonnet-5-6';
const LIMIT = 0.25;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-real-')));
const home = path.join(tmp, 'home');
const clean = (s) => String(s).replaceAll(process.env.CREW_TEST_KEY, '[key]');

const answer = (res, blocks, stop) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ model, content: blocks, stop_reason: stop, usage: { input_tokens: 3000, output_tokens: 100 } }));
};
const fake = !live && http.createServer(async (req, res) => {
  let s = '';
  for await (const d of req) s += d;
  const body = JSON.parse(s);
  const text = (t) => answer(res, [{ type: 'text', text: t }], 'end_turn');
  if (JSON.stringify(body.system).includes('You are the safety check of Crew')) return text('APPROVE\nYou asked for this file.');
  if (body.messages.at(-1).content.some((b) => b.type === 'tool_result')) return text('Done.');
  answer(res, [{ type: 'tool_use', id: 't1', name: 'write_file', input: { path: 'hello.txt', content: 'hello' } }], 'tool_use');
}).listen(0, '127.0.0.1');

const child = fork(new URL('../../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...process.env, CREW_HOME: home }, silent: true });
let log = '';
child.stdout.on('data', (d) => (log += d));
child.stderr.on('data', (d) => (log += d));
try {
  const ready = await new Promise((resolve, reject) => (child.on('message', (m) => m.ready && resolve(m)), child.on('exit', () => reject(new Error(`Crew ended: ${clean(log).slice(-500)}`)))));
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${ready.port}${p}`, { method, headers: { authorization: `Bearer ${ready.token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${r.status} ${clean(j.error)}`);
    return j;
  };
  const baseUrl = live ? 'https://api.anthropic.com' : `http://127.0.0.1:${fake.address().port}`;
  await api('PUT', '/api/config', { monthlyLimit: LIMIT, providers: [{ id: 'claude', name: 'Claude', kind: 'anthropic', baseUrl, apiKey: 'env:CREW_TEST_KEY', models: [model], maxTokens: 8000, fallbacks: false, stream: live, prices: { [model]: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } } }] });
  const bot = await api('POST', '/api/bots', { name: 'Alex', providerId: 'claude', model, policy: 'review', isolation: 'host', tools: { shell: false, files: true, web: false, browser: false, team: false, teamMemory: false, mcp: false } });
  const { id } = await api('POST', '/api/threads', { members: [bot.id] });
  await api('POST', `/api/threads/${id}/messages`, { text: 'Create the file hello.txt with the text hello, and nothing else.' });
  let status;
  for (const end = Date.now() + 120_000; Date.now() < end; await new Promise((r) => setTimeout(r, 200))) {
    status = await api('GET', '/api/status');
    if (!status.threads.length || status.approvals.length) break;
  }
  const messages = await api('GET', `/api/threads/${id}/messages`);
  const calls = messages.flatMap((m) => m.parts).filter((p) => p.type === 'tool');
  const file = path.join(home, 'workspaces', bot.id, 'hello.txt');
  console.log(`${live ? 'LIVE' : 'DRY RUN'}, teammate and check on ${model}`);
  console.log('Tools the teammate has on:', Object.entries(bot.tools).filter(([, on]) => on).map(([k]) => k).join(', '));
  for (const p of calls) console.log(`- ${p.name}: ${p.status}, check: ${p.review?.verdict ?? 'not needed'}. ${clean(p.review?.reason ?? '')}`);
  console.log('File:', fs.existsSync(file) ? JSON.stringify(fs.readFileSync(file, 'utf8')) : 'not written', '| waiting for the user:', status.approvals.length);
  console.log(`Spent: $${(await api('GET', '/api/spend')).total.toFixed(4)} of at most about $${LIMIT}`);
  const said = messages.at(-1).parts.filter((p) => p.type !== 'tool').map((p) => p.text).join(' ');
  if (!calls.length) console.log('The teammate said:', clean(said).slice(0, 400));
} finally {
  if (child.exitCode === null) {
    const gone = new Promise((r) => child.on('exit', r));
    child.kill();
    await gone;
  }
  fake && (fake.closeAllConnections(), fake.close());
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
