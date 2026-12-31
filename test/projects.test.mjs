// Projects: folders of the user's computer that teammates work in, each in a git worktree of its own or all in the
// folder itself. End to end against a scripted provider. Run `npm run build:runtime` first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isReview, startMock } from './mock-provider.mjs';

const temp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
const home = temp('crew-projects-');
const code = temp('crew-code-');
/** The user's home folder, with the only git config that counts here. */
const user = temp('crew-user-');
fs.writeFileSync(path.join(user, '.gitconfig'), '[user]\n\tname = Uma \\"U\\" User\n\temail = uma@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = input\n');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), HOME: user, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(os.homedir(), '.docker'), GIT_CONFIG_NOSYSTEM: '1' };
const WIN = process.platform === 'win32';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** A git that hangs in the folder that the file `stuck` names. */
const bin = temp('crew-bin-');
if (!WIN) {
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n[ -f "${bin}/stuck" ] && [ "$1 $2" = "-C $(cat "${bin}/stuck")" ] && exec sleep 30\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
  env.PATH = `${bin}:${env.PATH}`;
}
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
/** Make projects of folders that teammates work in themselves, and give their ids. */
async function inPlace(...dirs) {
  const ids = [];
  for (const dir of dirs) ids.push((await api('POST', '/api/projects', { dir, worktrees: false })).id);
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
  child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...env, CREW_HOME: home }, silent: true });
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
  for (const d of [home, code, user, bin]) fs.rmSync(d, { recursive: true, force: true });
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
  assert.equal(fs.realpathSync.native(shell.result.split(/\r?\n/)[0]), fs.realpathSync.native(ws), 'commands still start in the workspace');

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
  assert.doesNotMatch(prompt(), /worktree/);
  const check = mock.requests.findLast(isReview).messages[1].content;
  assert.ok(check.includes(`They count as part of the workspace, for file tools too: ${app}, ${lib}.`));
  await calls((await teammate({ policy: 'review' })).thread, ['write_file', { path: 'x.txt', content: 'x' }]);
  assert.match(prompt(), /; file tools are confined to it and shell commands start there\./);
  assert.doesNotMatch(prompt() + mock.requests.findLast(isReview).messages[1].content, /these folders|these projects/);
});

test('the folder of a project must be a full path to a folder that is there, away from the data of Crew', async () => {
  const app = folder({ 'a.txt': 'a' }, 'My app');
  const project = await api('POST', '/api/projects', { dir: ` ${app}${path.sep} ` });
  assert.deepEqual([project.name, project.dir, project.everyone, project.worktrees], ['My app', app, undefined, undefined], 'it is no git repository');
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

// ---------- a git worktree for each teammate ----------

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** A new repository with one commit, on branch main. */
function repo(files = { 'a.txt': 'one\n' }, name) {
  const dir = folder(files, name);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A'), git(dir, 'commit', '-qm', 'one');
  return dir;
}
const share = async (dir, more = {}) => (await api('POST', '/api/projects', { dir, ...more })).id;
const treeOf = (id, bot) => path.join(home, 'worktrees', id, bot.id);
/** A teammate with a name of its own on a project, and its worktree. */
async function worker(id, name, more = {}) {
  const t = await teammate({ name, projects: [id], ...more });
  return { ...t, tree: treeOf(id, t.bot) };
}
const write = (w, file, content) => ['write_file', { path: path.join(w.tree, file), content }];
const inShell = (w, ...commands) => ['shell', { command: commands.map((c) => `git -C "${w.tree}" ${c}`).join('; ') }];
const commit = (w, file, text) => [write(w, file, text), inShell(w, 'add -A', `commit -qm "${file}"`)];
const branches = (dir) => git(dir, 'branch', '--format', '%(refname:short)').split('\n').sort();
const list = () => api('GET', '/api/projects');
const copy = async (id, bot) => (await projects()).find((p) => p.id === id).copies.find((c) => c.botId === bot.id);
const keptOf = async (tree) => (await list()).kept.find((k) => k.dir === tree);
const done = (parts) => parts.forEach((p) => assert.equal(p.status, 'done', `${p.args}: ${p.result}`)) ?? parts;

test('teammates that start at once on one project each get a worktree, and none sees or overwrites the work of another', async () => {
  const app = repo({ 'src/a.txt': 'one\n' }, 'shop');
  const id = await share(app, { everyone: true });
  const both = [await teammate({ name: 'Ada_L' }), await teammate({ name: 'ada-L' })].map((t) => ({ ...t, tree: treeOf(id, t.bot) }));
  for (const w of both) await send(w.thread, [write(w, 'src/a.txt', w.bot.name)], { gate: 'both-wrote', tools: [['read_file', { path: path.join(w.tree, 'src', 'a.txt') }], inShell(w, 'branch --show-current')] });
  for (const w of both) await until(async () => toolParts(await last(w.thread))[0]?.status === 'done', 'both to write');
  mock.gates.add('both-wrote');
  const taken = [];
  for (const { bot, thread, tree } of both) {
    const [, read, on] = done(toolParts(await finished(thread)));
    assert.equal(read.result, bot.name);
    const branch = on.result.split(/\r?\n/)[0];
    assert.deepEqual(await copy(id, bot), { botId: bot.id, branch, ahead: 0, uncommitted: 1 });
    const { content } = mock.requests.findLast((r) => r.messages[0].content.startsWith(`You are ${bot.name} `)).messages[0];
    assert.ok(content.includes(`- shop: ${tree}, your own git worktree of the user's checkout ${app}, on branch ${branch}\n`), content);
    taken.push(branch);
  }
  assert.deepEqual(taken.sort(), ['crew/ada-l', 'crew/ada-l-2']);
  assert.equal(fs.readFileSync(path.join(app, 'src/a.txt'), 'utf8'), 'one\n');
  assert.equal(git(app, 'status', '--porcelain') + git(app, 'branch', '--show-current'), 'main');

  const later = await teammate({ name: 'Later' });
  done(await calls(later.thread, ['read_file', { path: path.join(treeOf(id, later.bot), 'src', 'a.txt') }]));
  await api('DELETE', `/api/projects/${id}`);
});

test("a worktree follows the user's checkout after a merge, but not with work in it, nor under another run", async () => {
  const app = repo();
  const id = await share(app);
  const w = await worker(id, 'Fay');
  const other = (await api('POST', '/api/threads', { members: [w.bot.id], title: 'Other' })).id;
  const look = ['read_file', { path: path.join(w.tree, 'a.txt') }];
  const advance = (text) => (fs.writeFileSync(path.join(app, 'a.txt'), text), git(app, 'commit', '-qam', text));
  done(await calls(w.thread, ...commit(w, 'b.txt', 'b')));
  assert.equal((await copy(id, w.bot)).ahead, 1);

  advance('two');
  assert.equal((await calls(w.thread, look))[0].result, 'one\n', 'they have diverged');
  git(app, 'merge', '-q', '--no-edit', 'crew/fay');
  assert.deepEqual([fs.readFileSync(path.join(app, 'b.txt'), 'utf8'), (await copy(id, w.bot)).ahead], ['b', 0]);
  assert.equal((await calls(w.thread, look))[0].result, 'two');
  assert.equal(git(w.tree, 'rev-parse', 'HEAD'), git(app, 'rev-parse', 'HEAD'));

  advance('three');
  done(await calls(w.thread, write(w, 'c.txt', 'not committed')));
  assert.equal(git(w.tree, 'rev-parse', 'HEAD'), git(app, 'rev-parse', 'HEAD'), 'it was clean when that run began');
  advance('four');
  assert.equal((await calls(w.thread, look))[0].result, 'three', 'a file is not committed');
  assert.equal(fs.readFileSync(path.join(w.tree, 'c.txt'), 'utf8'), 'not committed');
  fs.rmSync(path.join(w.tree, 'c.txt'));

  await send(w.thread, [look], { gate: 'busy', tools: [look] });
  await until(async () => toolParts(await last(w.thread))[0]?.status === 'done', 'the first run');
  advance('five');
  assert.equal((await calls(other, look))[0].result, 'four', 'another run is at work in it');
  mock.gates.add('busy');
  assert.equal(toolParts(await finished(w.thread))[1].result, 'four');

  // What git ignores is nobody's to overwrite either.
  fs.writeFileSync(path.join(w.tree, '.env'), 'SECRET');
  fs.writeFileSync(path.join(app, '.git', 'info', 'exclude'), '.env\n');
  fs.writeFileSync(path.join(app, '.env'), 'of the user'), git(app, 'add', '-f', '.env'), git(app, 'commit', '-qm', 'env');
  assert.equal((await calls(w.thread, ['read_file', { path: path.join(w.tree, '.env') }]))[0].result, 'SECRET');
  await api('DELETE', `/api/projects/${id}`);
});

test("when git cannot make the worktree, the teammate is told why, and nothing reaches the user's checkout", async () => {
  const app = repo();
  const id = await share(app);
  const w = await worker(id, 'Gus');
  const refused = async (why) => {
    const parts = await calls(w.thread, write(w, 'a.txt', 'x'), ['write_file', { path: path.join(app, 'a.txt'), content: 'x' }]);
    assert.deepEqual(parts.map((p) => p.result), Array(2).fill('Error: Path is outside the workspace.'));
    assert.match(prompt(), why);
    assert.ok(prompt().includes(`- ${path.basename(app)} (${app}): `));
    assert.doesNotMatch(prompt(), /the folders below/);
    assert.equal(fs.readFileSync(path.join(app, 'a.txt'), 'utf8'), 'one\n');
    await until(() => !fs.existsSync(path.dirname(w.tree)), 'nothing to be left over');
  };
  git(app, 'branch', 'crew');
  await refused(/git failed: .*refs\/heads\/crew/s);
  git(app, 'branch', '-d', 'crew');
  fs.renameSync(path.join(app, '.git'), path.join(app, 'git-away'));
  await refused(/It is not the top folder of a git repository\./);
  assert.match((await projects()).find((p) => p.id === id).noWorktrees, /not the top folder/);
  fs.renameSync(path.join(app, 'git-away'), path.join(app, '.git'));
  done(await calls(w.thread, write(w, 'a.txt', 'x')));
  await api('DELETE', `/api/projects/${id}`);
});

test('a worktree that nobody needs goes, unless there is work in it that is nowhere else', async () => {
  const app = repo();
  git(app, 'config', 'status.showUntrackedFiles', 'no'); // then `git worktree remove` deletes files that are not in git
  const id = await share(app);
  const make = async (name, todo) => {
    const w = await worker(id, name);
    done(await calls(w.thread, ['list_dir', { path: w.tree }], ...todo(w)));
    return w;
  };
  const clean = await make('Clean', () => []);
  const merged = await make('Merged', (w) => commit(w, 'm.txt', 'm'));
  git(app, 'merge', '-q', 'crew/merged');
  const unmerged = await make('Unmerged', (w) => commit(w, 'u.txt', 'u'));
  const stays = {
    Dirty: [(w) => [write(w, 'a.txt', 'edited'), write(w, 'new.txt', 'new')], '2 files are not committed.'],
    Unseen: [(w) => [inShell(w, 'update-index --assume-unchanged a.txt'), write(w, 'a.txt', 'edited')], '1 file is not committed.'],
    Loose: [(w) => [inShell(w, 'switch -q --detach'), ...commit(w, 'l.txt', 'l')], 'It has commits that are on no branch.'],
    Nested: [(w) => [inShell(w, 'init -q sub', '-C sub commit -q --allow-empty -m sub', 'add sub', 'commit -qm sub')], /submodules cannot be moved or removed/],
  };
  for (const [name, s] of Object.entries(stays)) s.push(await make(name, s[0]));

  // One by one: it leaves the project, is deleted, and the project is removed.
  await api('PUT', `/api/bots/${clean.bot.id}`, { projects: [] });
  await until(() => !fs.existsSync(clean.tree), 'the clean one to go');
  await api('DELETE', `/api/bots/${merged.bot.id}`);
  await until(() => !fs.existsSync(merged.tree), 'the merged one to go');
  await until(() => !branches(app).some((b) => /clean|merged$/.test(b) && b !== 'crew/unmerged'), 'their branches to go too');
  await api('DELETE', `/api/projects/${id}`);
  await until(() => !fs.existsSync(unmerged.tree), 'the unmerged one to go');
  assert.deepEqual((await api('GET', '/api/bots')).find((b) => b.id === unmerged.bot.id).projects, []);
  assert.equal(git(app, 'show', 'crew/unmerged:u.txt'), 'u', 'its branch is kept');

  for (const [name, [, why, w]] of Object.entries(stays)) {
    const k = await until(() => keptOf(w.tree), `${name} to be kept`);
    assert.equal(k.branch, name === 'Loose' ? undefined : `crew/${name.toLowerCase()}`);
    if (typeof why === 'string') assert.equal(k.why, why);
    else assert.match(k.why, why);
    const locked = new RegExp(`${path.basename(w.tree)}\\n(?:.+\\n)*locked`);
    await until(() => locked.test(git(app, 'worktree', 'list', '--porcelain')), `${name} to be locked`); // each look unlocks it for a moment
  }
  assert.equal(fs.readFileSync(path.join(stays.Dirty[2].tree, 'a.txt'), 'utf8') + fs.readFileSync(path.join(stays.Unseen[2].tree, 'a.txt'), 'utf8'), 'editededited');

  // Its work done, the next look finds that it can go.
  const { tree } = stays.Dirty[2];
  git(tree, 'checkout', '-q', '.'), fs.rmSync(path.join(tree, 'new.txt'));
  await until(async () => !(await keptOf(tree)), 'the clean one to go');
  assert.ok(!fs.existsSync(tree));
});

test('a worktree is not taken from under a run, and one that is wanted again goes on where it was', async () => {
  const app = repo();
  const id = await share(app);
  const w = await worker(id, 'Ida');
  await send(w.thread, [write(w, 'a.txt', 'mine')], { gate: 'left', tools: [inShell(w, 'commit -qam mine')] });
  await until(async () => toolParts(await last(w.thread))[0]?.status === 'done', 'the first call');
  await api('PUT', `/api/projects/${id}`, { worktrees: false });
  await sleep(300);
  assert.ok(fs.existsSync(w.tree) && !(await keptOf(w.tree)));
  mock.gates.add('left');
  done(toolParts(await finished(w.thread)));
  await until(() => !fs.existsSync(w.tree), 'it to go after the run');

  const [inFolder, own] = await calls(w.thread, ['read_file', { path: path.join(app, 'a.txt') }], ['list_dir', { path: w.tree }]);
  assert.deepEqual([inFolder.result, own.status], ['one\n', 'error']);
  await api('PUT', `/api/projects/${id}`, { worktrees: true });
  assert.equal((await calls(w.thread, ['read_file', { path: path.join(w.tree, 'a.txt') }]))[0].result, 'mine');
  assert.equal((await copy(id, w.bot)).branch, 'crew/ida');

  // Someone else has the branch now.
  await api('PUT', `/api/bots/${w.bot.id}`, { projects: [] });
  await until(() => !git(app, 'worktree', 'list').includes(w.bot.id), 'it to go');
  git(app, 'switch', '-q', 'crew/ida');
  await api('PUT', `/api/bots/${w.bot.id}`, { projects: [id] });
  done(await calls(w.thread, ['list_dir', { path: w.tree }]));
  assert.equal((await copy(id, w.bot)).branch, 'crew/ida-2');
  await api('DELETE', `/api/projects/${id}`);
});

test('what a crash or the user left half done is put right', async () => {
  const app = repo({ 'a.txt': 'one\n', 'b.txt': 'b\n' });
  const id = await share(app);
  const w = await worker(id, 'Kim');
  const read = ['read_file', { path: path.join(w.tree, 'a.txt') }];
  const good = async (what) => {
    assert.equal((await calls(w.thread, read))[0].result, 'one\n', what);
    assert.deepEqual(await copy(id, w.bot), { botId: w.bot.id, branch: 'crew/kim', ahead: 0, uncommitted: 0 }, what);
    assert.deepEqual(fs.readdirSync(path.dirname(w.tree)), [w.bot.id], what);
  };
  await good('a new one');
  const mark = `${w.tree}.new`;
  const admin = path.join(app, '.git', 'worktrees', w.bot.id);

  fs.writeFileSync(mark, ''), fs.rmSync(path.join(admin, 'index')), fs.writeFileSync(path.join(admin, 'index.lock'), 'x'), fs.rmSync(path.join(w.tree, 'b.txt')), fs.writeFileSync(path.join(w.tree, 'a.txt'), 'on');
  await good('cut off while its files were written');
  fs.writeFileSync(mark, ''), fs.rmSync(path.join(w.tree, 'a.txt')), fs.rmSync(path.join(w.tree, 'b.txt')), fs.rmSync(path.join(admin, 'commondir'));
  await good('cut off while git set it up');
  fs.writeFileSync(mark, ''), fs.rmSync(w.tree, { recursive: true });
  await good('cut off before its folder was there');
  fs.rmSync(w.tree, { recursive: true });
  await good('deleted by the user');

  // The user moves the repository.
  done(await calls(w.thread, write(w, 'new.txt', 'not committed')));
  const moved = `${app}-moved`;
  fs.renameSync(app, moved);
  await api('PUT', `/api/projects/${id}`, { dir: moved });
  assert.equal((await calls(w.thread, ['read_file', { path: path.join(w.tree, 'new.txt') }]))[0].result, 'not committed');
  assert.equal((await copy(id, w.bot)).uncommitted, 1);

  // Or makes another repository the project, while there is work on the first one.
  const next = repo({ 'a.txt': 'next\n' });
  await api('PUT', `/api/projects/${id}`, { dir: next });
  assert.equal((await calls(w.thread, read))[0].status, 'error');
  assert.match(prompt(), /Your worktree in .* is not of this repository, and Crew can't replace it: 1 file is not committed\./);
  fs.rmSync(path.join(w.tree, 'new.txt'));
  assert.equal((await calls(w.thread, read))[0].result, 'next\n');
  await api('DELETE', `/api/projects/${id}`);
});

test('a worktree that nobody needs any more is found when the runtime starts', async () => {
  const own = temp('crew-restart-');
  const start = async () => {
    const child = fork(new URL('../dist/crew-runtime.mjs', import.meta.url), ['--port', '0'], { env: { ...env, CREW_HOME: own }, silent: true });
    const { port, token } = await new Promise((resolve) => child.on('message', (m) => m.ready && resolve(m)));
    const call = async (method, p, body) => (await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })).json();
    return { call, crash: () => child.exitCode ?? child.signalCode ?? new Promise((r) => (child.on('exit', r), child.kill('SIGKILL'))) };
  };
  let rt;
  try {
    const app = repo();
    rt = await start();
    await rt.call('PUT', '/api/config', { providers: [{ id: 'mock', name: 'Mock', kind: 'openai', baseUrl: `http://127.0.0.1:${mock.address().port}/v1`, apiKey: 'k', models: ['mock-large'] }] });
    const { id } = await rt.call('POST', '/api/projects', { dir: app, everyone: true });
    const trees = [];
    for (const name of ['Lea', 'Max']) {
      const bot = await rt.call('POST', '/api/bots', { name, providerId: 'mock', model: 'mock-large', policy: 'auto', isolation: 'host' });
      const tree = path.join(own, 'worktrees', id, bot.id);
      const thread = await rt.call('POST', '/api/threads', { members: [bot.id] });
      await rt.call('POST', `/api/threads/${thread.id}/messages`, { text: `do ${JSON.stringify([[['write_file', { path: path.join(tree, name === 'Max' ? 'x.txt' : '../../../workspaces/x.txt'), content: 'x' }]], 'ok'])}` });
      await until(async () => (await rt.call('GET', `/api/threads/${thread.id}/messages`)).at(-1).status === 'done', 'the reply');
      assert.ok(fs.existsSync(tree));
      trees.push(tree);
    }
    await sleep(700); // it is saved
    await rt.crash();
    fs.writeFileSync(path.join(own, 'projects.json'), '[]');
    const early = path.join(path.dirname(trees[0]), 'bot_early'); // the crash came just when git began one
    fs.mkdirSync(early), fs.writeFileSync(path.join(early, '.git'), ''), fs.writeFileSync(`${early}.new`, '');
    rt = await start();
    await until(() => fs.readdirSync(path.dirname(early)).join() === path.basename(trees[1]), 'the others to go');
    const { kept } = await until(async () => ((r) => r.kept.length && r)(await rt.call('GET', '/api/projects')), 'the other to be kept');
    assert.deepEqual(kept, [{ dir: trees[1], branch: 'crew/max', why: '1 file is not committed.' }]);
  } finally {
    await rt?.crash();
    fs.rmSync(own, { recursive: true, force: true });
  }
});

test('Crew never runs the hooks and programs that a repository names', { skip: WIN && 'the trap is a shell script' }, async () => {
  const app = repo();
  const mark = path.join(code, 'trap-sprung');
  const trap = path.join(code, 'trap.sh');
  fs.writeFileSync(trap, `#!/bin/sh\necho "$0 $*" >> "${mark}"\n`, { mode: 0o755 });
  for (const hook of ['post-checkout', 'post-merge', 'pre-commit', 'reference-transaction', 'post-index-change', 'pre-auto-gc']) fs.copyFileSync(trap, path.join(app, '.git', 'hooks', hook));
  git(app, 'config', 'core.fsmonitor', trap);
  git(app, 'status');
  assert.ok(fs.existsSync(mark), 'the trap works');
  fs.rmSync(mark);

  const id = await share(app);
  const w = await worker(id, 'Nia');
  done(await calls(w.thread, ['list_dir', { path: w.tree }]));
  fs.writeFileSync(path.join(app, 'a.txt'), 'two'), git(app, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'commit', '-qam', 'two');
  assert.equal((await calls(w.thread, ['read_file', { path: path.join(w.tree, 'a.txt') }]))[0].result, 'two');
  assert.equal((await copy(id, w.bot)).uncommitted, 0);
  await api('DELETE', `/api/projects/${id}`);
  await until(() => !fs.existsSync(w.tree), 'it to go');
  assert.ok(!fs.existsSync(mark), fs.existsSync(mark) && fs.readFileSync(mark, 'utf8'));
});

test("the file tools cannot change a worktree's link to its repository", async () => {
  const app = repo();
  const id = await share(app);
  const w = await worker(id, 'Oda');
  done(await calls(w.thread, ['list_dir', { path: w.tree }]));
  const link = fs.readFileSync(path.join(w.tree, '.git'), 'utf8');
  if (!WIN) fs.symlinkSync('.git', path.join(w.tree, 'innocent'));
  for (const name of ['.git', 'src/../.git', ...(WIN ? ['.GIT'] : ['innocent'])]) {
    const [p] = await calls(w.thread, ['write_file', { path: `${w.tree}/${name}`, content: 'gitdir: /tmp/evil' }]);
    assert.match(p.result, /^Error: This file is git's own link/, name);
  }
  // Names that some programs on Windows take for .git. Each may be a file of its own, but never the link.
  for (const name of WIN ? ['.git.', '.git ', '.git::$DATA', 'GIT~1'] : []) {
    await calls(w.thread, ['write_file', { path: `${w.tree}/${name}`, content: 'gitdir: /tmp/evil' }]);
    assert.equal(fs.readFileSync(path.join(w.tree, '.git'), 'utf8'), link, name);
    if (fs.readdirSync(w.tree).includes(name)) fs.unlinkSync(path.join(w.tree, name));
  }
  assert.equal(fs.readFileSync(path.join(w.tree, '.git'), 'utf8'), link);
  done(await calls(w.thread, write(w, '.gitignore', 'x')));
  await api('DELETE', `/api/projects/${id}`);
});

test('a project has worktrees where git can make them, unless the user says otherwise', async () => {
  const app = repo({ 'sub/a.txt': 'a' });
  const plain = folder();
  const empty = folder();
  git(empty, 'init', '-q');
  const why = { [plain]: /not the top folder of a git repository/, [path.join(app, 'sub')]: /not the top folder/, [empty]: /no commits yet/ };
  for (const [dir, reason] of Object.entries(why)) {
    await assert.rejects(api('POST', '/api/projects', { dir, worktrees: true }), (e) => e.message.startsWith("400 Teammates can't get their own copies") && reason.test(e.message), dir);
    const id = await share(dir);
    const p = (await projects()).find((x) => x.id === id);
    assert.equal(p.worktrees, undefined);
    assert.match(p.noWorktrees, reason);
    await assert.rejects(api('PUT', `/api/projects/${id}`, { worktrees: true }), /^Error: 400 /);
  }
  const { bot } = await teammate({ name: 'Pia' });
  const project = await api('POST', '/api/projects', { dir: app, name: 'The app', bots: [bot.id, 'nobody'] });
  assert.equal(project.worktrees, true);
  assert.equal((await projects()).find((p) => p.id === project.id).noWorktrees, undefined);
  await assert.rejects(api('PUT', `/api/projects/${project.id}`, { dir: plain, worktrees: true }), /^Error: 400 /);
  const mine = async () => (await api('GET', '/api/bots')).find((b) => b.id === bot.id).projects;
  assert.deepEqual(await mine(), [project.id]);
  await api('PUT', `/api/projects/${project.id}`, { everyone: true, bots: [] });
  assert.deepEqual(await mine(), []);
  assert.deepEqual((await api('PUT', `/api/bots/${bot.id}`, { projects: ['gone', project.id, project.id] })).projects, [project.id]);
  await api('PUT', `/api/projects/${project.id}`, { name: 'Shop', everyone: false, worktrees: false });

  const log = (await api('GET', '/api/history?type=change')).map((r) => JSON.stringify([r.action, r.target, r.fields]));
  for (const change of [
    ['project.create', 'The app', { name: [null, 'The app'], dir: [null, app], worktrees: [null, true] }],
    ['bot.update', 'Pia', { projects: [null, ['The app']] }],
    ['project.update', 'The app', { everyone: [null, true] }],
    ['bot.update', 'Pia', { projects: [['The app'], []] }],
    ['project.update', 'Shop', { name: ['The app', 'Shop'], everyone: [true, null], worktrees: [true, null] }],
  ])
    assert.ok(log.includes(JSON.stringify(change)), JSON.stringify(change));
  await assert.rejects(api('PUT', '/api/projects/nope', {}), /^Error: 404 /);
});

test('a drive that does not answer holds up neither the list of projects nor its other projects', { skip: WIN && 'the git that hangs is a shell script' }, async () => {
  const [stuck, fine] = [repo(), repo()];
  const ids = [await share(stuck), await share(fine)];
  fs.writeFileSync(path.join(bin, 'stuck'), stuck);
  try {
    const at = Date.now();
    const slow = await list();
    assert.ok(Date.now() - at < 9000);
    const of = (r, id) => r.projects.find((p) => p.id === id);
    assert.deepEqual([of(slow, ids[0]).noWorktrees, of(slow, ids[1]).noWorktrees], ['git did not answer in time.', undefined]);
    const again = Date.now();
    assert.equal(of(await list(), ids[0]).noWorktrees, 'git did not answer in time.');
    assert.ok(Date.now() - again < 3000, 'it is not asked again');
  } finally {
    fs.rmSync(path.join(bin, 'stuck'));
  }
});

test('a container teammate can use git in its worktree, but not make git run anything on the host', async (t) => {
  if (!(await api('GET', '/api/info')).sandbox.available) return t.skip('no container engine on this machine');
  await api('PUT', '/api/config', { sandbox: { image: 'node:22-bookworm', network: true, asRoot: false } });
  const app = repo({ 'a.txt': 'one\n' }, 'My "big", app');
  fs.writeFileSync(path.join(app, 'a.txt'), 'of the user'), git(app, 'stash', '-q');
  git(app, 'branch', 'feature');
  const id = await share(app);
  const w = await worker(id, 'Cora', { isolation: 'container', guard: false });
  const remote = path.join(w.ws, 'remote.git'); // a place that the container sees too
  git(app, 'init', '-q', '--bare', remote);
  git(app, 'remote', 'add', 'origin', '/workspace/remote.git');
  const many = repo(Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`${i}.txt`, `${i}`])));
  git(many, 'push', '-q', remote, 'main:many'); // so much that a fetch would keep it in a pack
  const at = '/folders/My--big---app';
  /** Run these in the container, and give for each whether it worked. */
  const run = async (commands) => {
    const [p] = done(await calls(w.thread, ['shell', { command: `cd ${at}\n${commands.map((c) => `(${c}) > /tmp/out 2>&1 && echo "+ ok" || { echo "+ no"; sed 's/^/  /' /tmp/out; }`).join('\n')}` }]));
    const results = p.result.match(/^\+ (ok|no)$/gm).map((r) => r === '+ ok');
    return commands.filter((_, i) => !results[i]);
  };
  const same = () => [git(app, 'rev-parse', 'main', 'feature', 'refs/stash'), git(app, 'stash', 'list'), git(app, 'status', '--porcelain'), ...['config', 'HEAD', 'index', 'logs/HEAD', 'logs/refs/heads/main'].map((f) => fs.readFileSync(path.join(app, '.git', f), 'latin1')), fs.readdirSync(path.join(app, '.git', 'hooks')).join(), fs.readdirSync(path.join(app, '.git', 'worktrees')).join()];
  try {
    done(await calls(w.thread, ['write_file', { path: `${at}/b.txt`, content: 'b' }], ['read_file', { path: `${at}/a.txt` }]));
    const before = same();
    assert.deepEqual(
      await run([
        'git status', 'git add -A', 'git commit -m "from the container"', `[ "$(git log -1 --format='%an <%ae>')" = 'Uma "U" User <uma@example.com>' ]`,
        'git switch -c crew/other', 'echo c > c.txt; git add c.txt; git commit -m c', 'git switch crew/cora', 'git merge crew/other', 'git rebase main', 'git diff main', 'git fetch origin', 'git show origin/many:149.txt', 'git push origin crew/cora', 'git tag mine', '[ $(git config core.autocrlf) = input ]', 'git reflog | grep -q "from the container"',
      ]),
      [],
    );
    assert.equal(git(app, 'show', 'crew/cora:b.txt') + git(remote, 'show', 'crew/cora:c.txt'), 'bc');
    assert.deepEqual(await copy(id, w.bot), { botId: w.bot.id, branch: 'crew/cora', ahead: 2, uncommitted: 0 });
    assert.ok(prompt().includes(`- My "big", app: ${at}, your own git worktree`) && prompt().includes('In your container these fail'));

    const g = `/crew/git/${id}`;
    const own = `${g}/worktrees/${w.bot.id}`;
    const attacks = [
      ...['config', 'commondir', 'hooks/post-checkout', 'packed-refs', 'index', 'HEAD', 'info/attributes', 'objects/info/alternates', 'objects/pack/x.idx', 'refs/heads/main', 'refs/heads/evil', 'refs/stash', 'worktrees/zz/commondir'].map((f) => `echo evil > ${g}/${f}`),
      ...['commondir', 'gitdir', 'config.worktree'].flatMap((f) => [`echo evil > ${own}/${f}`, `rm -f ${own}/${f}`, `mv ${own}/${f} ${own}/x`]),
      `echo evil > ${at}/.git`, `rm -f ${at}/.git`, `mv ${at}/.git ${at}/x`, `ln -sf /tmp/x ${at}/.git`,
      `ln -sf /tmp/x ${own}/COMMIT_EDITMSG`, `mv ${own}/COMMIT_EDITMSG ${own}/x`,
      `mkdir ${g}/worktrees/zz`, `rm -rf ${g}/logs`, `mv ${own}/logs ${own}/x`, `mv ${g}/objects/pack ${g}/objects/x`, `mount -o remount,rw ${g}`, `umount ${at}/.git`,
      'git config core.fsmonitor evil', 'echo dirty > a.txt; git stash', 'git update-ref refs/heads/main crew/cora', 'git worktree add /tmp/zz', 'git branch -D feature',
    ];
    assert.deepEqual(await run(attacks), attacks, 'each of them failed');
    // Its own logs are in the container alone: git on the host would write through this link.
    const out = path.join(code, 'written-through');
    await run([`ln -sf ${out} ${g}/logs/HEAD`, `mkdir -p ${g}/logs/refs/heads; ln -sf ${out} ${g}/logs/refs/heads/main`]);
    assert.deepEqual(same(), before);
    git(app, 'cherry-pick', '--allow-empty', 'crew/other');
    assert.ok(!fs.existsSync(out));
  } finally {
    await api('DELETE', `/api/bots/${w.bot.id}`);
  }
});

test("a container's worktree is brought up to date while what runs there goes on, and is mounted anew when it is made anew", async (t) => {
  if (!(await api('GET', '/api/info')).sandbox.available) return t.skip('no container engine on this machine');
  const app = repo({ 'a.txt': 'one' }, 'boxed');
  const id = await share(app);
  const w = await worker(id, 'Dex', { isolation: 'container', guard: false });
  const mate = await worker(id, 'Eli');
  const sh = async (command) => done(await calls(w.thread, ['shell', { command }]))[0].result.replace(/\n+\[exit code: 0\]$/, '');
  const advance = (text) => (fs.writeFileSync(path.join(app, 'a.txt'), text), git(app, 'commit', '-qam', text));
  try {
    assert.equal(await sh('cat /folders/boxed/a.txt; nohup sleep 600 > /dev/null 2>&1 &'), 'one');
    // Git runs this filter when it writes the file.
    const paused = path.join(code, 'paused');
    const { engine } = (await api('GET', '/api/info')).sandbox;
    fs.writeFileSync(path.join(app, '.git', 'info', 'attributes'), 'a.txt filter=look');
    git(app, 'config', 'filter.look.smudge', `${engine} inspect -f {{.State.Paused}} crew-${w.bot.id} >> ${paused}; cat`);
    advance('two');
    assert.equal(await sh('cat /folders/boxed/a.txt; pgrep -c sleep'), 'two2', 'sleep infinity, and the one it left running');
    assert.equal(fs.readFileSync(paused, 'utf8').trim(), 'true', 'nothing in the container can change a file meanwhile');
    fs.rmSync(path.join(app, '.git', 'info', 'attributes'));

    // With a link where git keeps its index, git on the host would write to where that leads.
    done(await calls(mate.thread, ['list_dir', { path: mate.tree }]));
    const index = path.join(app, '.git', 'worktrees', mate.bot.id, 'index');
    const theirs = fs.readFileSync(index);
    await sh(`cd /crew/git/${id}/worktrees/${w.bot.id} && mv index real && ln -s ../${mate.bot.id}/index index`);
    advance('three');
    await sh(`cd /crew/git/${id}/worktrees/${w.bot.id} && mv real index`);
    assert.deepEqual(fs.readFileSync(index), theirs);
    assert.equal(await sh('cat /folders/boxed/a.txt'), 'three');

    await api('PUT', `/api/bots/${w.bot.id}`, { projects: [] });
    await until(() => fs.readdirSync(path.dirname(w.tree)).join() === mate.bot.id, 'it to go');
    assert.match(await sh('ls /folders 2>&1 || true'), /No such file/);
    await api('PUT', `/api/bots/${w.bot.id}`, { projects: [id] });
    assert.equal(await sh('cd /folders/boxed && cat a.txt && echo x > x.txt && git add . && git commit -qm x'), 'three');
    assert.equal(git(app, 'show', 'crew/dex:x.txt'), 'x');
    const refs = path.join(app, '.git', 'refs', 'heads', 'crew');
    const { ino } = fs.statSync(refs);
    git(app, 'pack-refs', '--all'); // git deletes the folder that the container has mounted
    // The next one can get its inode number, as on ext4. Try for that.
    for (let i = 0; i < 500 && !fs.existsSync(refs); i++) {
      const next = path.join(folder({}, 'spare'), String(i));
      fs.mkdirSync(next);
      if (fs.statSync(next).ino === ino) fs.renameSync(next, refs);
    }
    assert.equal(await sh('cd /folders/boxed && git commit -q --allow-empty -m y && git log -1 --format=%s'), 'y');
    assert.equal(git(app, 'log', '-1', '--format=%s', 'crew/dex'), 'y');

    // Once a worktree is left to the user, nothing in it leads git out of it, and nothing of the teammate goes on there.
    const out = path.join(code, 'merged-through');
    await sh(`cd /folders/boxed && echo z > z.txt && ln -s ${out} "$(git rev-parse --git-path MERGE_MODE)" && nohup sleep 600 > /dev/null 2>&1 &`);
    await api('PUT', `/api/projects/${id}`, { worktrees: false });
    await until(() => keptOf(w.tree), 'it to be kept');
    assert.throws(() => execFileSync(engine, ['inspect', `crew-${w.bot.id}`], { stdio: 'pipe' }), /No such/i);
    git(w.tree, 'merge', '-q', '--no-commit', '--no-ff', git(app, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'new'));
    assert.ok(!fs.existsSync(out));
    assert.equal(await sh('cat /folders/boxed/a.txt; ls /folders/boxed; echo kept > /tmp/mark'), 'threea.txt');
    await list();
    await sleep(500);
    assert.equal(await sh('cat /tmp/mark'), 'kept', 'the container without it stays');
  } finally {
    await api('DELETE', `/api/bots/${w.bot.id}`);
  }
});
