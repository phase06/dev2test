// Web search, end to end against stand-ins for the search services. Run `npm run build:runtime` first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startMock } from './mock-provider.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-search-'));
let mock, service, child, base, token;
const asked = [];
let answer = () => [200, {}];
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${j.error}`);
  return j;
};
const setUp = (search) => api('PUT', '/api/config', { search });
/** Have a new teammate make this call, and give what the model was offered, the finished part and the thread. */
async function call(args, more = {}) {
  const bot = await api('POST', '/api/bots', { name: `T${Math.random().toString(36).slice(2, 8)}`, providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host', ...more });
  const thread = await api('POST', '/api/threads', { members: [bot.id] });
  await api('POST', `/api/threads/${thread.id}/messages`, { text: `do ${JSON.stringify([[['web_search', args]], 'ok'])}` });
  for (const end = Date.now() + 20000; Date.now() < end; await new Promise((r) => setTimeout(r, 40))) {
    const m = (await api('GET', `/api/threads/${thread.id}/messages`)).at(-1);
    if (m.author.type !== 'bot' || m.status === 'streaming') continue;
    return { part: m.parts.find((p) => p.type === 'tool'), thread: (await api('GET', '/api/threads')).find((t) => t.id === thread.id) };
  }
  throw new Error('no reply');
}

before(async () => {
  mock = await startMock();
  service = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      asked.push({ method: req.method, url: new URL(req.url, 'http://x'), headers: req.headers, body: body && JSON.parse(body) });
      const [status, data, headers] = answer();
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(typeof data === 'string' ? data : JSON.stringify(data));
    });
  });
  await new Promise((r) => service.listen(0, '127.0.0.1', r));
  // The addresses of the services are fixed, so requests to them are led here.
  const lead = path.join(home, 'lead.mjs');
  fs.writeFileSync(lead, `const real = fetch;
globalThis.fetch = (url, init) => real(String(url).replace(/^https:\\/\\/(api\\.tavily\\.com|api\\.search\\.brave\\.com)/, 'http://127.0.0.1:${service.address().port}/$1'), init);`);
  child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], {
    env: { ...process.env, CREW_HOME: home, CREW_SECRET_KEY: Buffer.alloc(32, 7).toString('base64'), MY_SEARCH_KEY: 'key-from-env' },
    execArgv: ['--import', pathToFileURL(lead).href],
    silent: true,
  });
  const ready = await new Promise((resolve) => child.on('message', (m) => m.ready && resolve(m)));
  base = `http://127.0.0.1:${ready.port}`;
  token = ready.token;
  await api('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, apiKey: 'k', models: ['mock-large'] }] });
});
after(async () => {
  child.kill();
  await new Promise((r) => child.on('exit', r));
  mock.close();
  service.close();
  service.closeAllConnections();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('without a service there is no search tool', async () => {
  const { part } = await call({ query: 'x' });
  assert.match(part.result, /Unknown tool "web_search"/);
});

test('Tavily: the results reach the teammate as outside content, and the key stays with the runtime', async () => {
  await setUp({ service: 'tavily', apiKey: 'tvly-secret' });
  answer = () => [200, { results: [
    { title: 'Crew  docs', url: 'https://a.example/1', content: 'First\n text' },
    { title: 'Bad', url: 'javascript:alert(1)', content: 'no' },
    { title: '', url: 'https://a.example/2', content: '' },
  ] }];
  const { part, thread } = await call({ query: ' crew app ', count: 99 });
  assert.equal(part.result, '1. Crew docs\nhttps://a.example/1\nFirst text\n\n2. https://a.example/2\nhttps://a.example/2');
  assert.ok(part.untrusted && thread.untrustedSince);
  const q = asked.at(-1);
  assert.deepEqual([q.method, q.url.pathname, q.headers.authorization, q.body], ['POST', '/api.tavily.com/search', 'Bearer tvly-secret', { query: 'crew app', max_results: 10 }]);
  const { search } = await api('GET', '/api/config');
  assert.deepEqual(search, { service: 'tavily', apiKey: '', hasKey: true });
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'config.json'), 'utf8'), /tvly-secret/, 'encrypted like the other keys');
  assert.doesNotMatch(JSON.stringify(await api('GET', '/api/history')), /tvly-secret/);
});

test('Tavily works without a key, and says what to do when that is used up', async () => {
  await setUp(null); // turning it off forgets the key
  await setUp({ service: 'tavily', apiKey: '' });
  answer = () => [200, { results: [{ title: 'T', url: 'https://a.example/', content: 'c' }] }];
  assert.match((await call({ query: 'x' })).part.result, /^1\. T/);
  assert.equal(asked.at(-1).headers['x-tavily-access-mode'], 'keyless');
  assert.equal(asked.at(-1).headers.authorization, undefined);
  answer = () => [429, { error: { code: 'ip_rate_limit_exceeded', message: 'Too many keyless requests. Pay via x402.' } }];
  const { result } = (await call({ query: 'x' })).part;
  assert.match(result, /only a few searches without a key[^]*free key/);
  assert.doesNotMatch(result, /x402/);
  const n = asked.length;
  await setUp({ service: 'tavily', apiKey: 'env:NOT_SET_ANYWHERE' });
  assert.match((await call({ query: 'x' })).part.result, /Tavily needs an API key/, 'a key that is missing is not passed over');
  assert.equal(asked.length, n);
});

test('a key stays when the settings are saved without it, but never goes to another service', async () => {
  await setUp({ service: 'tavily', apiKey: 'tvly-secret' });
  await setUp({ service: 'tavily', apiKey: '' });
  await call({ query: 'x' });
  assert.equal(asked.at(-1).headers.authorization, 'Bearer tvly-secret');
  const n = asked.length;
  await assert.rejects(api('POST', '/api/search/test', { search: { service: 'brave', apiKey: '' } }), /Brave Search needs an API key/);
  assert.equal(asked.length, n);
});

test('Brave: a key from the environment, which the teammate\'s commands do not get', async () => {
  await setUp({ service: 'brave', apiKey: 'env:MY_SEARCH_KEY' });
  answer = () => [200, { web: { results: [{ title: 'T', url: 'https://b.example', description: 'D' }] } }];
  assert.equal((await call({ query: 'a&b' })).part.result, '1. T\nhttps://b.example\nD');
  const q = asked.at(-1);
  assert.deepEqual([q.method, q.url.pathname, q.headers['x-subscription-token']], ['GET', '/api.search.brave.com/res/v1/web/search', 'key-from-env']);
  assert.deepEqual(Object.fromEntries(q.url.searchParams), { q: 'a&b', count: '5', text_decorations: 'false' });
  assert.equal((await api('GET', '/api/config')).search.apiKey, 'env:MY_SEARCH_KEY');
  answer = () => [200, { query: {} }];
  assert.equal((await call({ query: 'zzz' })).part.result, 'Nothing found.');
  const bot = await api('POST', '/api/bots', { name: 'Env', providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host' });
  const thread = await api('POST', '/api/threads', { members: [bot.id] });
  await api('POST', `/api/threads/${thread.id}/messages`, { text: `do ${JSON.stringify([[['shell', { command: `node -e "console.log('key:' + process.env.MY_SEARCH_KEY)"` }]], 'ok'])}` });
  for (let m; ; await new Promise((r) => setTimeout(r, 40))) {
    m = (await api('GET', `/api/threads/${thread.id}/messages`)).at(-1);
    if (m.author.type !== 'bot' || m.status === 'streaming') continue;
    assert.match(m.parts.find((p) => p.type === 'tool').result, /key:undefined/);
    break;
  }
});

test('SearXNG: the user\'s own server, without a key', async () => {
  await assert.rejects(setUp({ service: 'searxng', url: 'localhost:8080' }), /address of your SearXNG server/);
  await setUp({ service: 'searxng', url: `http://127.0.0.1:${service.address().port}/sx/` });
  answer = () => [200, { results: Array.from({ length: 30 }, (_, i) => ({ title: `R${i}`, url: `https://c.example/${i}`, content: 'c' })) }];
  assert.equal((await call({ query: 'x', count: 2 })).part.result.match(/^\d+\. /gm).length, 2);
  assert.equal(asked.at(-1).url.href, 'http://x/sx/search?q=x&format=json');
  answer = () => [403, '<html>Forbidden</html>'];
  assert.match((await call({ query: 'x' })).part.result, /SearXNG returned 403: .*Add "json" to search\.formats/);
});

test('what goes wrong is said plainly', async () => {
  await setUp({ service: 'tavily', apiKey: 'tvly-secret' });
  answer = () => [401, { detail: { error: 'Unauthorized: missing or invalid API key.' } }];
  assert.match((await call({ query: 'x' })).part.result, /^Error: Tavily returned 401: Unauthorized: missing or invalid API key\./);
  await assert.rejects(api('POST', '/api/search/test', { search: { service: 'tavily' } }), /Tavily returned 401/);
  answer = () => [302, '', { location: 'https://elsewhere.example/' }];
  const n = asked.length;
  assert.match((await call({ query: 'x' })).part.result, /Tavily could not be reached: .*redirect/i);
  assert.equal(asked.length, n + 1);
  answer = () => [200, 'not json'];
  assert.match((await call({ query: 'x' })).part.result, /not a list of results/);
  await assert.rejects(setUp({ service: 'google' }), /Unknown search service/);
});

test('it goes with the teammate\'s Web switch, and can be turned off for all', async () => {
  await setUp({ service: 'tavily', apiKey: 'k' });
  answer = () => [200, { results: [] }];
  assert.match((await call({ query: 'x' }, { tools: { web: false } })).part.result, /Unknown tool/);
  assert.equal((await call({ query: 'x' }, { policy: 'readonly' })).part.result, 'Nothing found.');
  await setUp(null);
  assert.equal((await api('GET', '/api/config')).search, undefined);
  assert.match((await call({ query: 'x' })).part.result, /Unknown tool/);
});
