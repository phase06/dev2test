// Projects: folders of the user's computer that teammates work in. End to end against a scripted provider. Run `npm run build:runtime` first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isReview, startMock } from './mock-provider.mjs';

const temp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const home = temp('crew-projects-');
const code = temp('crew-code-');
const WIN = process.platform === 'win32';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let mock, child, base, token;
const get = (p) => fetch(base + p, { headers: { authorization: `Bearer ${token}` } });
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${r.status} ${j.error}`);
  return j;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error('Timed out waiting for ' + what);
}
let n = 0;
/** A new folder with these files. */
function folder(files = {}, name = `project${++n}`) {
  const dir = path.join(code, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
/** Make projects of folders, and give their ids. */
async function inPlace(...dirs) {
  const ids = [];
  for (const dir of dirs) ids.push((await api('POST', '/api/projects', { dir })).id);
  return ids;
}
async function teammate(more = {}) {
  const bot = await api('POST', '/api/bots', { name: `T${Math.random().toString(36).slice(2, 8)}`, providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host', ...more });
  const thread = await api('POST', '/api/threads', { members: [bot.id] });
  return { bot, thread: thread.id, ws: path.join(home, 'workspaces', bot.id) };
}
const send = (t, ...steps) => api('POST', `/api/threads/${t}/messages`, { text: `do ${JSON.stringify([...steps, 'ok'])}` });
const last = async (t) => (await api('GET', `/api/threads/${t}/messages`)).at(-1);
const finished = (t, ms = 40000) => until(async () => {
  const m = await last(t);
  return m.author.type === 'bot' && m.status !== 'streaming' && m;
}, 'the reply', ms);
const toolParts = (m) => m.parts.filter((p) => p.type === 'tool');
/** Make these calls, one a step, and give their finished parts. */
async function calls(t, ...list) {
  await send(t, ...list.map((c) => [c]));
  return toolParts(await finished(t, 120000));
}
const prompt = () => mock.requests.at(-1).messages[0].content;
const projects = async () => (await api('GET', '/api/projects')).projects;

before(async () => {
  mock = await startMock();
  child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...process.env, CREW_HOME: home }, silent: true });
  const ready = await new Promise((resolve) => child.on('message', (m) => m.ready && resolve(m)));
  base = `http://127.0.0.1:${ready.port}`;
  token = ready.token;
  await api('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, apiKey: 'k', models: ['mock-large'] }] });
});
after(async () => {
  await sleep(300);
  const exited = new Promise((r) => child.on('exit', r));
  child.kill();
  await exited;
  mock?.close();
  for (const d of [home, code]) fs.rmSync(d, { recursive: true, force: true });
});

test('the file tools work in several folders by full path, and in the private workspace by relative path', async () => {
  const [app, lib] = [folder({ 'src/a.js': 'let total = 1;\n', 'attachments/plan.txt': 'total plan' }), folder({ 'b.js': 'total(2);\n' })];
  const { thread, ws } = await teammate({ projects: await inPlace(app, lib) });
  const [read, list, found, one, edited, wrote, own, shell] = await calls(
    thread,
    ['read_file', { path: path.join(app, 'src', 'a.js') }],
    ['list_dir', { path: lib }],
    ['search', { pattern: 'total', path: app }],
    ['search', { pattern: 'total', path: path.join(lib, 'b.js') }],
    ['edit_file', { path: path.join(app, 'src', 'a.js'), old_string: 'let', new_string: 'const' }],
    ['write_file', { path: path.join(lib, 'new', 'c.js'), content: 'c' }],
    ['write_file', { path: 'notes.md', content: 'mine' }],
    ['shell', { command: WIN ? '(Get-Location).Path' : 'pwd' }],
  );
  assert.equal(read.result, 'let total = 1;\n');
  assert.equal(list.result, 'b.js');
  assert.equal(found.result, `${app}/attachments/plan.txt:1: total plan\n${app}/src/a.js:1: let total = 1;`, 'full paths, and nothing of a folder left out');
  assert.equal(one.result, `${lib}/b.js:1: total(2);`);
  assert.deepEqual([edited.status, wrote.status, own.status], ['done', 'done', 'done']);
  assert.equal(fs.readFileSync(path.join(app, 'src', 'a.js'), 'utf8'), 'const total = 1;\n');
  assert.equal(fs.readFileSync(path.join(lib, 'new', 'c.js'), 'utf8'), 'c');
  assert.equal(fs.readFileSync(path.join(ws, 'notes.md'), 'utf8'), 'mine');
  assert.ok(shell.result.startsWith(fs.realpathSync(ws)), 'commands still start in the workspace');

  const [again] = await calls(thread, ['read_file', { path: found.result.split('\n')[1].replace(/:1: .*/, '') }]);
  assert.match(again.result, /^const total/, 'a path from a search can be read');
  assert.equal((await api('GET', '/api/threads')).find((t) => t.id === thread).untrustedSince, undefined);
});

test('paths outside the workspace and the folders are refused, also through a link', async () => {
  const app = folder({ 'a.txt': 'a' }, 'app');
  const beside = folder({ 'secret.txt': 'SECRET' }, 'app-2');
  if (!WIN) fs.symlinkSync(beside, path.join(app, 'link'));
  const { bot, thread } = await teammate({ projects: await inPlace(app) });
  const parts = await calls(
    thread,
    ['read_file', { path: path.join(beside, 'secret.txt') }],
    ['read_file', { path: `${app}/../app-2/secret.txt` }],
    ['write_file', { path: path.join(home, 'config.json'), content: '{}' }],
    ['list_dir', { path: code }],
    ...(WIN ? [] : [['read_file', { path: path.join(app, 'link', 'secret.txt') }], ['write_file', { path: path.join(app, 'link', 'x.txt'), content: 'x' }], ['search', { pattern: 'SECRET', path: path.join(app, 'link') }]]),
    ['search', { pattern: 'SECRET', path: app }],
  );
  for (const p of parts.slice(0, -1)) assert.equal(p.result, 'Error: Path is outside the workspace.', p.args);
  assert.equal(parts.at(-1).result, 'Nothing found.');
  assert.deepEqual(fs.readdirSync(beside), ['secret.txt']);
  assert.equal((await get(`/api/bots/${bot.id}/file?path=${encodeURIComponent(path.join(beside, 'secret.txt'))}`)).status, 400);
});

test("a folder's AGENTS.md comes with its first file, from the top of that folder, under a path that can be read", async () => {
  folder({ 'AGENTS.md': 'Not for you.' }, '.');
  const [app, lib] = [folder({ 'AGENTS.md': 'Use tabs.', 'src/a.c': 'int a;', 'src/AGENTS.md': 'No globals.' }), folder({ 'AGENTS.md': 'Use spaces.', 'b.c': 'int b;' })];
  const { thread, ws } = await teammate({ projects: await inPlace(app, lib) });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), 'My own.');
  const [own, a, b, again] = await calls(thread, ['list_dir', {}], ['read_file', { path: path.join(app, 'src', 'a.c') }], ['read_file', { path: path.join(lib, 'b.c') }], ['read_file', { path: path.join(app, 'src', 'a.c') }]);
  assert.equal(own.result, 'AGENTS.md\n\n[Project instructions: AGENTS.md]\nMy own.');
  assert.equal(a.result, `int a;\n\n[Project instructions: ${app}/AGENTS.md]\nUse tabs.\n\n[Project instructions: ${app}/src/AGENTS.md]\nNo globals.`);
  assert.equal(b.result, `int b;\n\n[Project instructions: ${lib}/AGENTS.md]\nUse spaces.`);
  assert.equal(again.result, 'int a;');
  assert.ok((await api('GET', '/api/threads')).find((t) => t.id === thread).untrustedSince, 'it counts as outside content');
  fs.rmSync(path.join(code, 'AGENTS.md'));
});

test('an image in a folder reaches the model and the chat', async () => {
  const app = folder();
  fs.writeFileSync(path.join(app, 'chart.png'), Buffer.from(PNG, 'base64'));
  const { bot, thread } = await teammate({ projects: await inPlace(app) });
  const [part] = await calls(thread, ['read_file', { path: path.join(app, 'chart.png') }]);
  assert.deepEqual(part.images, [path.join(app, 'chart.png')]);
  assert.ok(JSON.stringify(mock.requests.at(-1).messages).includes(PNG));
  const shown = await get(`/api/bots/${bot.id}/file?${new URLSearchParams({ path: part.images[0] })}`);
  assert.equal(shown.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await shown.arrayBuffer()).toString('base64'), PNG);
  assert.deepEqual((await api('GET', `/api/bots/${bot.id}/files?${new URLSearchParams({ path: app })}`)).map((f) => f.name), ['chart.png']);
});

test('a project that is taken from a teammate during a run is refused from the next call on', async () => {
  const [app, lib] = [folder({ 'a.txt': 'a' }), folder({ 'b.txt': 'b' })];
  const [first, second] = await inPlace(app, lib);
  const { bot, thread } = await teammate({ projects: [first, second] });
  const read = ['read_file', { path: path.join(app, 'a.txt') }];
  await send(thread, [read], { gate: 'removed', tools: [read, ['read_file', { path: path.join(lib, 'b.txt') }]] });
  await until(async () => toolParts(await last(thread))[0]?.status === 'done', 'the first call');
  await api('PUT', `/api/bots/${bot.id}`, { projects: [second] });
  mock.gates.add('removed');
  assert.deepEqual(toolParts(await finished(thread)).map((p) => p.result), ['a', 'Error: Path is outside the workspace.', 'b']);
});

test('a folder that is gone, or replaced by a link, is not used, and the prompt says so', { skip: WIN && 'needs links' }, async () => {
  const [app, other] = [folder({ 'a.txt': 'a' }), folder({ 'a.txt': 'OTHER' })];
  const { bot, thread } = await teammate({ projects: await inPlace(app) });
  fs.rmSync(app, { recursive: true });
  fs.symlinkSync(other, app);
  const [part] = await calls(thread, ['read_file', { path: path.join(app, 'a.txt') }]);
  assert.equal(part.result, 'Error: Path is outside the workspace.');
  assert.ok(prompt().includes(`(${app}): The folder is not there now.`), prompt());
  const [id] = bot.projects;
  assert.equal((await api('PUT', `/api/projects/${id}`, { dir: app, name: 'Away' })).name, 'Away', 'other settings can still be saved');
});

test('the prompt and the AI check know the folders, and nothing changes for a teammate without', async () => {
  const [app, lib] = [folder(), folder()];
  const { thread } = await teammate({ projects: await inPlace(app, lib), policy: 'review' });
  await calls(thread, ['write_file', { path: path.join(app, 'x.txt'), content: 'x' }]);
  assert.ok(prompt().includes(`\n- ${path.basename(app)}: ${app}\n- ${path.basename(lib)}: ${lib}\n`));
  const check = mock.requests.findLast(isReview).messages[1].content;
  assert.ok(check.includes(`They count as part of the workspace, for file tools too: ${app}, ${lib}.`));
  await calls((await teammate({ policy: 'review' })).thread, ['write_file', { path: 'x.txt', content: 'x' }]);
  assert.match(prompt(), /; file tools are confined to it and shell commands start there\./);
  assert.doesNotMatch(prompt() + mock.requests.findLast(isReview).messages[1].content, /these folders|these projects/);
});

test('the folder of a project must be a full path to a folder that is there, away from the data of Crew', async () => {
  const app = folder({ 'a.txt': 'a' }, 'My app');
  const project = await api('POST', '/api/projects', { dir: ` ${app}${path.sep} ` });
  assert.deepEqual([project.name, project.dir, project.everyone], ['My app', app, undefined]);
  const refused = async (p, why) => {
    for (const [method, at] of [['PUT', `/api/projects/${project.id}`], ['POST', '/api/projects']])
      await assert.rejects(api(method, at, { dir: p }), (e) => e.message.startsWith('400 ') && e.message.includes(p) && why.test(e.message), `${method} ${p}`);
  };
  await refused('code/app', /not a full path/);
  await refused(path.join(code, 'nowhere'), /was not found/);
  await refused(path.join(app, 'a.txt'), /is a file/);
  for (const p of [home, path.join(home, 'workspaces'), path.dirname(home), path.parse(home).root]) await refused(p, /Crew keeps its own data/);
  if (!WIN) {
    fs.symlinkSync(home, path.join(code, 'to-home'));
    await refused(path.join(code, 'to-home'), /Crew keeps its own data/);
  }
  await assert.rejects(api('POST', '/api/projects', { dir: app }), /^Error: 400 My app is already the project for/);
  assert.deepEqual((await projects()).find((p) => p.id === project.id).dir, app, 'nothing of that was saved');
});

test('a container teammate gets the folders of its projects mounted, and its shell and file tools agree on the paths', async (t) => {
  if (!(await api('GET', '/api/info')).sandbox.available) return t.skip('no container engine on this machine');
  await api('PUT', '/api/config', { sandbox: { image: 'debian:bookworm-slim', network: false, asRoot: true } });
  const [one, two, odd] = [folder({ 'a.txt': 'one\n', 'AGENTS.md': 'Use tabs.' }, 'one/app'), folder({ 'a.txt': 'two\n' }, 'two/app'), folder({ 'a.txt': 'odd\n' }, WIN ? 'My, app' : 'My, "app": 1')];
  const { bot, thread } = await teammate({ isolation: 'container', guard: false });
  const box = async () => (await calls(thread, ['shell', { command: 'ls -d /folders/*; cat /etc/hostname' }]))[0].result;
  try {
    const before = await box();
    assert.match(before, /cannot access '\/folders\/\*'/);
    assert.equal(await box(), before);
    const ids = await inPlace(one, two, odd);
    await api('PUT', `/api/bots/${bot.id}`, { projects: ids });
    const [shell, first, second, wrote, edited, host] = await calls(
      thread,
      ['shell', { command: 'cat /folders/app/a.txt /folders/app-2/a.txt /folders/My*/a.txt; echo from-shell > /folders/app-2/made.txt; pwd' }],
      ['read_file', { path: '/folders/app/a.txt' }],
      ['search', { path: '/folders/app-2', pattern: '' }],
      ['write_file', { path: '/folders/app/new.txt', content: 'new' }],
      ['edit_file', { path: '/folders/app-2/a.txt', old_string: 'two', new_string: 'TWO' }],
      ['read_file', { path: path.join(two, 'a.txt') }],
    );
    assert.match(shell.result, /^one\ntwo\nodd\n\/workspace\n/);
    assert.equal(first.result, 'one\n\n\n[Project instructions: /folders/app/AGENTS.md]\nUse tabs.');
    assert.equal(second.result, '/folders/app-2/a.txt\n/folders/app-2/made.txt');
    assert.deepEqual([wrote.status, edited.status, host.status], ['done', 'done', 'error']);
    assert.equal(fs.readFileSync(path.join(one, 'new.txt'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(two, 'a.txt'), 'utf8'), 'TWO\n');
    assert.ok(prompt().includes(`- app: /folders/app (on `) && prompt().includes(`it is ${two})`));

    await api('PUT', `/api/bots/${bot.id}`, { projects: ids.slice(0, 1) });
    const [listed, refused] = await calls(thread, ['shell', { command: 'ls /folders; cat /folders/app/new.txt' }], ['read_file', { path: '/folders/app-2/a.txt' }]);
    assert.match(listed.result, /^app\nnew\n/);
    assert.equal(refused.status, 'error');
  } finally {
    await api('DELETE', `/api/bots/${bot.id}`);
  }
});
