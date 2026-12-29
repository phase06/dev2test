// End-to-end test of conversations that outgrow their model, against a scripted provider. Run `npm run build:runtime` first.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock } from './mock-provider.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-context-')));
const home = path.join(tmp, 'home');
let mock, child, base, token;

const api = async (method, p, body, type = 'application/json') => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: body && type === 'application/json' ? JSON.stringify(body) : body });
  const j = await r.json();
  if (r.status !== 200) throw new Error(`${r.status} ${j.error}`);
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const idle = async () => {
  for (const end = Date.now() + 30000; Date.now() < end; await sleep(20)) if (!(await api('GET', '/api/status')).threads.length) return;
  throw new Error('Timed out waiting for the runs to end');
};
const msgs = (t) => api('GET', `/api/threads/${t}/messages`);
const settle = async (t, text, files = []) => {
  await api('POST', `/api/threads/${t}/messages`, { text, files });
  await idle();
  return (await msgs(t)).findLast((m) => m.author.type === 'bot');
};
const said = (m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
const play = (...steps) => `do ${JSON.stringify(steps)}`;
const summaryOf = async (t) => (await api('GET', '/api/threads')).find((x) => x.id === t).summary;
let n = 0;
/** A thread with a teammate on a model of its own, so that no test profits from what another has taught Crew. */
const chat = async (model) => {
  const { providers } = await api('GET', '/api/config');
  const id = `mock${++n}`;
  await api('PUT', '/api/config', { providers: [...providers, { id, name: id, kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, models: [model] }] });
  const bot = await api('POST', '/api/bots', { name: `Bot${n}`, providerId: id, model, policy: 'auto', isolation: 'host' });
  return { bot, t: (await api('POST', '/api/threads', { members: [bot.id] })).id };
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const attach = async (t) => (await api('POST', `/api/threads/${t}/files?name=a.png&pasted`, PNG, 'application/octet-stream')).id;
const hasPicture = (r) => JSON.stringify(r).includes(PNG.toString('base64'));

before(async () => {
  mock = await startMock();
  child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...process.env, CREW_HOME: home }, silent: true });
  const ready = await new Promise((resolve) => child.on('message', (m) => m.ready && resolve(m)));
  base = `http://127.0.0.1:${ready.port}`;
  token = ready.token;
});
beforeEach(() => {
  mock.requests.length = mock.refused.length = 0;
  delete mock.refusal;
});
after(async () => {
  const exited = new Promise((r) => child.on('exit', r));
  child.kill();
  await exited;
  mock.closeAllConnections();
  mock.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

for (const model of ['ctx-10000', 'ctx-10000-silent'])
  test(`a conversation goes on when it gets too long for its model (${model})`, async () => {
    const { t } = await chat(model);
    for (let i = 0; i < 12; i++) {
      const reply = await settle(t, `${'words '.repeat(700)} ${play(`answer ${i}`)}`);
      assert.deepEqual([reply.status, said(reply)], ['done', `answer ${i}`], reply.error);
    }
    assert.match((await summaryOf(t)).text, /prefers teal/);
    assert.equal((await msgs(t)).length, 24, 'nothing is lost from what the user sees');
    assert.ok(mock.refused.length >= 1 && mock.refused.length <= 3, `${mock.refused.length} refusals: Crew must remember what the model takes`);
  });

test('a long history that is new to a small model is summarised in pieces that it takes', async () => {
  const { bot, t } = await chat('mock-large');
  for (let i = 0; i < 10; i++) await settle(t, `part ${i} ${'words '.repeat(1200)}`);
  await api('PUT', `/api/bots/${bot.id}`, { model: 'ctx-10000' });
  mock.requests.length = 0;
  const reply = await settle(t, play('still here'));
  assert.equal(said(reply), 'still here', reply.error);
  const pieces = mock.requests.filter((r) => r.messages[0].content.startsWith('You maintain a running summary'));
  assert.ok(pieces.length > 1);
  for (let i = 0; i < 7; i++) assert.ok(pieces.some((r) => r.messages[1].content.includes(`part ${i} `)), `part ${i} is in a summary`);
  assert.equal(mock.refused.filter((r) => pieces.includes(r)).length, 0);
});

test('a tool output that is too long for the model is cut, and the task goes on', async () => {
  const { bot, t } = await chat('ctx-10000');
  fs.writeFileSync(path.join(home, 'workspaces', bot.id, 'big.txt'), `START ${'x'.repeat(50000)} END`);
  const reply = await settle(t, play([['read_file', { path: 'big.txt' }]], 'I read it'));
  assert.equal(said(reply), 'I read it', reply.error);
  assert.match(mock.requests.at(-1).messages.at(-1).content, /^START x+[^]*characters omitted[^]*x+ END$/);
});

test('a long task goes on when its steps get too long for the model', async () => {
  const { bot, t } = await chat('ctx-10000');
  fs.writeFileSync(path.join(home, 'workspaces', bot.id, 'some.txt'), 'y'.repeat(14000));
  const reply = await settle(t, play(...Array(9).fill([['read_file', { path: 'some.txt' }]]), 'all read'));
  assert.equal(said(reply), 'all read', reply.error);
  assert.ok(mock.refused.length);
  assert.match(reply.runSummary.text, /^PROGRESS/);
});

const list = (...items) => ['todo', { todos: items.map(([content, status]) => ({ content, status })) }];

test('a to-do list stays known when the step that wrote it is summarised', async () => {
  const { bot, t } = await chat('ctx-10000');
  fs.writeFileSync(path.join(home, 'workspaces', bot.id, 'some.txt'), 'y'.repeat(14000));
  const reply = await settle(t, play([list(['Read all', 'in_progress'], ['Report', 'pending'])], ...Array(9).fill([['read_file', { path: 'some.txt' }]]), 'all read'));
  assert.equal(said(reply), 'all read', reply.error);
  assert.equal(reply.parts.find((p) => p.name === 'todo').result, 'Saved: 0 of 2 done.');
  const sent = mock.requests.at(-1).messages;
  assert.ok(!JSON.stringify(sent).includes('"todo"'), 'the call itself is no longer sent');
  assert.match(sent.find((x) => /^\[Summary of your earlier steps/.test(x.content)).content, /Your to-do list at that point:\n\[>\] Read all\n\[ \] Report$/);
});

test('a to-do list stays known when its message is summarised, until all of it is done', async () => {
  const { t } = await chat('ctx-10000');
  const system = () => mock.requests.at(-1).messages.filter((x) => x.role === 'system').map((x) => x.content).join('\n');
  const talk = async () => {
    const before = (await summaryOf(t))?.count ?? 0;
    for (let i = 0; i < 12; i++) await settle(t, `${'words '.repeat(700)} ${play(`answer ${i}`)}`);
    assert.ok((await summaryOf(t)).count > before);
  };
  await settle(t, play([list(['Old', 'pending'])], [list(['Book', 'completed'], ['Pay', 'pending'])], 'ok'));
  await talk();
  assert.match(system(), /Your to-do list at that point:\n\[x\] Book\n\[ \] Pay/);
  assert.doesNotMatch(system(), /\] Old/);
  await settle(t, play([list(['Book', 'completed'], ['Pay', 'completed'])], [['todo', { todos: [{ content: 'x', status: 'later' }] }]], [['todo', { items: [] }]], 'ok'));
  const wrong = (await msgs(t)).at(-1).parts.filter((p) => p.type === 'tool').slice(1);
  assert.match(wrong[0].result, /Item 1 needs a "status": pending, in_progress, completed/);
  assert.match(wrong[1].result, /"todos" must be the whole list/);
  await talk();
  assert.doesNotMatch(system(), /to-do list at that point/);
});

test('what cannot be shortened is explained, and the thread is not stuck', async () => {
  const { bot, t } = await chat('ctx-10000');
  const failed = await settle(t, 'z'.repeat(60000));
  assert.equal(failed.status, 'error');
  assert.match(failed.error, /too long for ctx-10000, which takes 10,000 tokens[^]*new thread/);
  assert.doesNotMatch(failed.error, /Model provider returned/);
  assert.equal(said(await settle(t, play('back'))), 'back');
  await api('PUT', `/api/bots/${bot.id}`, { model: 'ctx-500' });
  assert.match((await settle(t, 'hello')).error, /instructions and tools alone take about [\d,]+/);
});

test('a refusal for length does not make Crew think that the model cannot see', async () => {
  const { t } = await chat('ctx-10000');
  for (let i = 0; i < 6; i++) await settle(t, `${'words '.repeat(1500)} ${play('ok')}`, [await attach(t)]);
  assert.ok(mock.refused.length);
  assert.equal((await settle(t, 'Look', [await attach(t)])).status, 'done');
  assert.ok(hasPicture(mock.requests.at(-1)));
  assert.doesNotMatch(JSON.stringify(mock.requests), /does not accept images/);
});

test('a server that takes no large requests gets one without images, and the next one with them', async () => {
  const { t } = await chat('mock-large');
  mock.refusal = (r) => hasPicture(r) && [413, 'Request Entity Too Large'];
  assert.equal((await settle(t, 'Look', [await attach(t)])).status, 'done');
  delete mock.refusal;
  await settle(t, 'Look', [await attach(t)]);
  assert.ok(hasPicture(mock.requests.at(-1)));
});

test('the ways in which providers say that a request is too long', async () => {
  const { t } = await chat('mock-large');
  for (const text of [
    'prompt is too long: 9001 tokens > 8192 maximum',
    'input length and `max_tokens` exceed context limit: 5000 + 4000 > 8192, decrease input length or `max_tokens` and try again',
    "This model's maximum prompt length is 8192 but the request contains 9001 tokens.",
    "This endpoint's maximum context length is 8,192 tokens. However, you requested about 9001 tokens",
    'request (9001 tokens) exceeds the available context size (8192 tokens), try increasing it',
    'The input token count (9001) exceeds the maximum number of tokens allowed (8192).',
    'Prompt contains 9001 tokens and 0 draft tokens, too large for model with 8192 maximum context length',
    'Please reduce the length of the messages or completion. Current length is 9001 while limit is 8192',
    'prompt tokens (9001) exceed model maximum (8192)',
  ]) {
    mock.refusal = () => [400, text];
    assert.match((await settle(t, 'hi')).error, /too long for mock-large, which takes 8,192 tokens/, text);
  }
  for (const text of ['context_length_exceeded', 'Input is too long for requested model.', 'Your input exceeds the context window of this model.']) {
    mock.refusal = () => [400, text];
    assert.match((await settle(t, 'hi')).error, /too long for mock-large, and/, text);
  }
  mock.refusal = () => [200, 'The prompt is too long: 9001 tokens > 8192 maximum'];
  assert.match((await settle(t, 'hi')).error, /which takes 8,192 tokens/, 'said in a stream');
  for (const text of ['Invalid value for max_tokens', "Invalid 'user': string too long. Expected a string with maximum length 64"]) {
    mock.refusal = () => [400, text];
    assert.match((await settle(t, 'hi')).error, /^Model provider returned 400/, text);
  }
});
