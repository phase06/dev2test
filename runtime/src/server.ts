import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { version } from '../../package.json';
import type { Bot, Project, ProjectList, Provider, Routine, RuntimeInfo, SearchCfg, Thread } from './types';
import { HOME, db, emit, flush, messages, newId, newToken, publicSource, save, setTeamMemory, subscribe, teamMemory, wsDir } from './store';
import { locate, projectsOf, within } from './folders';
import { detectEngine, removeContainer, sandboxInfo } from './sandbox';
import { BUILTIN_PRICES, ledger, priceFor } from './pricing';
import { isEnvRef } from './secrets';
import { botFields, diff, exportPath, prune, query, record } from './history';

const logChange = (action: string, target: string | undefined, fields: Record<string, unknown>) => {
  if (Object.keys(fields).length || action.endsWith('.create') || action.endsWith('.delete')) record({ type: 'change', ts: Date.now(), action, target, fields });
};

/** A spending limit from the UI: a positive number of USD, or '' / 0 / null to remove it. */
const limitFrom = (v: unknown, old?: number) => (v === undefined ? old : Number(v) > 0 ? Math.round(Number(v) * 100) / 100 : undefined);
import { MAX_FILE_BYTES, MAX_FILES, attachmentsDir, findAttachment, fromOutside, saveAttachment } from './attachments';
import { deleteThread, markUntrusted, MAX_TITLE, openChat, postMessage, resolveApproval, readNow, runRoutine, snapshot, stopThread, tidyProjects } from './agent';
import { keptWorktrees, noWorktrees, projectInfo } from './worktrees';
import { allowPlugin, installPlugin, listPlugins, removePlugin, skillsFor, updatePlugin } from './plugins';
import { chat, listModels } from './providers';
import { isService, webSearch } from './websearch';
import { mcpClients, syncMcp } from './mcp';
import { endSignIn, leave, startSignIn, syncServers } from './servers';

const UI_DIR = process.env.CREW_UI || path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.json': 'application/json', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
};
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#14b8a6'];

class HttpError extends Error {
  constructor(public status: number, msg: string) {
    super(msg);
  }
}
const need = <T>(v: T | undefined | null, what: string): T => {
  if (v == null) throw new HttpError(404, `${what} not found`);
  return v;
};

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: string[];
  body: any;
}
type Handler = (c: Ctx) => unknown | Promise<unknown>;
/** `readsBody`: the handler reads the request itself, because it is not JSON. */
const routes: [string, RegExp, Handler, boolean][] = [];
const on = (method: string, pattern: string, h: Handler, readsBody = false) =>
  routes.push([method, new RegExp('^' + pattern.replace(/:\w+/g, '([^/]+)') + '$'), h, readsBody]);

/** Merge a provider coming from the UI with the stored key (the UI never receives keys back). */
function withKey(p: Provider): Provider {
  const old = db.config.providers.find((x) => x.id === p.id);
  const { hasKey, ...rest } = p;
  return { ...rest, apiKey: p.apiKey || old?.apiKey || '' };
}

/** The web search settings from the UI. A key stays only with the service it is for. */
function searchFrom(s: any): SearchCfg | undefined {
  if (!s) return undefined;
  if (!isService(s.service)) throw new HttpError(400, 'Unknown search service.');
  const old = db.config.search?.service === s.service ? db.config.search : undefined;
  if (s.service !== 'searxng') return { service: s.service, apiKey: String(s.apiKey || old?.apiKey || '').trim() };
  const url = String(s.url ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]/i.test(url)) throw new HttpError(400, 'Enter the address of your SearXNG server, e.g. http://localhost:8080.');
  return { service: s.service, url };
}

/** The folder the user chose for a project. Later nothing is asked of it but that it is still there. */
function folderFrom(entered: unknown): string {
  const p = String(entered ?? '').trim();
  if (!path.isAbsolute(p)) throw new HttpError(400, `"${p}" is not a full path. Enter all of it, e.g. ${process.platform === 'win32' ? 'C:\\code\\my-app' : '/home/me/my-app'}.`);
  let dir = '';
  try {
    dir = fs.realpathSync(p);
  } catch {
    /* not there */
  }
  if (!dir) throw new HttpError(400, `"${p}" was not found on ${db.config.name}, or Crew may not open it.`);
  if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, `"${p}" is a file, not a folder.`);
  const home = fs.realpathSync.native(HOME);
  const real = fs.realpathSync.native(dir);
  if (within(home, real) || within(real, home))
    throw new HttpError(400, `"${p}" can't be used: Crew keeps its own data, with its access token and API keys, in ${HOME}. Choose a folder that is not in there and does not contain it.`);
  return dir;
}

/** A project from the UI. A folder that has not changed is not checked, so that the rest can be changed while its drive is away. */
async function projectFrom(body: any, old?: Project): Promise<Project> {
  const dir = old && (body.dir === undefined || body.dir === old.dir) ? old.dir : folderFrom(body.dir);
  const asked: boolean | undefined = typeof body.worktrees === 'boolean' ? body.worktrees : old ? !!old.worktrees : undefined;
  const isNew = dir !== old?.dir || !old.worktrees;
  const why = asked !== false && isNew ? await noWorktrees(dir) : undefined;
  if (asked && why) throw new HttpError(400, `Teammates can't get their own copies of ${dir}. ${why}`);
  const twin = db.projects.find((p) => p.id !== old?.id && p.dir === dir);
  if (twin) throw new HttpError(400, `${twin.name} is already the project for ${dir}.`);
  return {
    id: old?.id ?? newId('proj'),
    name: String(body.name ?? old?.name ?? '').trim() || path.basename(dir) || dir,
    dir,
    everyone: (typeof body.everyone === 'boolean' ? body.everyone : old?.everyone) || undefined,
    worktrees: (asked ?? !why) || undefined,
    createdAt: old?.createdAt ?? Date.now(),
  };
}

function botFrom(body: any, old?: Bot): Bot {
  const name = String(body.name ?? old?.name ?? '').trim();
  if (!name) throw new HttpError(400, 'A bot needs a name.');
  if (db.bots.some((b) => b.id !== old?.id && b.name.toLowerCase() === name.toLowerCase()))
    throw new HttpError(400, `There is already a teammate named ${name}.`);
  return {
    id: old?.id || newId('bot'),
    name,
    color: body.color || old?.color || COLORS[db.bots.length % COLORS.length],
    avatar: typeof body.avatar === 'string' && /^[\w-]{1,32}$/.test(body.avatar) ? body.avatar : old?.avatar,
    role: String(body.role ?? old?.role ?? ''),
    instructions: String(body.instructions ?? old?.instructions ?? ''),
    providerId: String(body.providerId ?? old?.providerId ?? db.config.providers[0]?.id ?? ''),
    model: String(body.model ?? old?.model ?? ''),
    policy: ['auto', 'review', 'ask', 'readonly'].includes(body.policy) ? body.policy : old?.policy || 'ask',
    // '' clears the setting back to the model's default
    effort: body.effort === '' ? undefined : EFFORTS.includes(body.effort) ? body.effort : old?.effort,
    monthlyLimit: limitFrom(body.monthlyLimit, old?.monthlyLimit),
    guard: typeof body.guard === 'boolean' ? body.guard : old?.guard ?? true,
    isolation: ['host', 'container'].includes(body.isolation) ? body.isolation : old?.isolation || (sandboxInfo().available ? 'container' : 'host'),
    tools: { shell: true, files: true, web: true, browser: false, mcp: true, team: true, teamMemory: false, ...(old?.tools || {}), ...(body.tools || {}) },
    toolset: (body.toolset ?? old?.toolset) === 'copilot' ? 'copilot' : undefined,
    // A project or plugin removed while the profile was open is dropped; the rest of the choice stands.
    projects: Array.isArray(body.projects) ? db.projects.filter((p) => body.projects.includes(p.id)).map((p) => p.id) : old?.projects,
    plugins: Array.isArray(body.plugins) ? [...new Set<string>(body.plugins)].filter((n) => db.plugins.some((p) => p.name === n)) : old?.plugins,
    createdAt: old?.createdAt || Date.now(),
  };
}

const changed = (what: 'bots' | 'threads' | 'routines' | 'config' | 'plugins' | 'projects') => emit({ type: 'changed', what });

// ---- Runtime ----
// Short-lived, read-only tickets for the two URLs a browser can't attach a header to: the event
// stream (EventSource) and workspace files shown as <img>/<a>. The real token stays in headers.
on('POST', '/api/ticket', () => issueTicket());
on('POST', '/api/token/rotate', () => rotateCredentials());

on('GET', '/api/info', async (): Promise<RuntimeInfo> => (await detectEngine(), {
  name: db.config.name,
  version,
  platform: `${os.platform()} ${os.arch()}`,
  hostname: os.hostname(),
  home: HOME,
  mcp: mcpClients().map(({ name, client }) => ({ name, status: client.status, tools: client.tools.length, error: client.error })),
  sandbox: sandboxInfo(),
}));
on('GET', '/api/status', () => snapshot());

on('GET', '/api/config', () => ({
  name: db.config.name,
  // Keys never leave the runtime; an env: reference is not a secret, so it is shown.
  providers: db.config.providers.map(({ apiKey, ...p }) => ({ ...p, apiKey: isEnvRef(apiKey) ? apiKey : '', hasKey: !!apiKey })),
  mcpServers: db.config.mcpServers,
  search: db.config.search && { ...db.config.search, apiKey: isEnvRef(db.config.search.apiKey) ? db.config.search.apiKey : '', hasKey: !!db.config.search.apiKey },
  connections: db.config.connections,
  sandbox: db.config.sandbox,
  contextTokens: db.config.contextTokens,
  showThinking: db.config.showThinking,
  monthlyLimit: db.config.monthlyLimit,
  historyMonths: db.config.historyMonths,
  allowedOrigins: db.config.allowedOrigins,
}));
// Spending this month, plus which teammates' models have no price (so their spending can't be limited).
on('GET', '/api/spend', () => {
  const l = ledger();
  const unpricedBots = db.bots
    .filter((b) => !priceFor(db.config.providers.find((p) => p.id === b.providerId), b.model))
    .map((b) => b.id);
  return { ...l, monthlyLimit: db.config.monthlyLimit, unpricedBots };
});
on('GET', '/api/prices', () => BUILTIN_PRICES);
on('GET', '/api/history', ({ url }) => {
  const type = url.searchParams.get('type');
  return query({
    type: type === 'run' || type === 'change' ? type : undefined,
    botId: url.searchParams.get('bot') || undefined,
    before: Number(url.searchParams.get('before')) || undefined,
    limit: Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 1000),
  });
});
on('GET', '/api/history/:month', ({ params, res }) => {
  const f = exportPath(params[0]);
  if (!f) throw new HttpError(404, 'No history for that month');
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'content-disposition': `attachment; filename="crew-history-${params[0]}.jsonl"` });
  fs.createReadStream(f).pipe(res);
  return undefined;
});
on('GET', '/api/team-memory', () => ({ text: teamMemory() }));
on('PUT', '/api/team-memory', ({ body }) => {
  setTeamMemory(String(body.text ?? ''));
  logChange('team-memory.update', undefined, { text: 'changed' });
  return { ok: true };
});
on('PUT', '/api/config', async ({ body }) => {
  const before = JSON.parse(JSON.stringify({ ...db.config, token: undefined }));
  if (typeof body.name === 'string' && body.name.trim()) db.config.name = body.name.trim();
  if (Array.isArray(body.providers))
    db.config.providers = body.providers.map((p: Provider) => ({ ...withKey(p), id: p.id || newId('prov') }));
  if ('search' in body) db.config.search = searchFrom(body.search);
  if (Array.isArray(body.connections)) db.config.connections = body.connections;
  if (Number(body.contextTokens) >= 100) db.config.contextTokens = Math.round(Number(body.contextTokens));
  if (typeof body.showThinking === 'boolean') db.config.showThinking = body.showThinking;
  if ('monthlyLimit' in body) db.config.monthlyLimit = limitFrom(body.monthlyLimit);
  if (Number.isInteger(body.historyMonths) && body.historyMonths >= 0) db.config.historyMonths = body.historyMonths || undefined;
  if (Array.isArray(body.allowedOrigins))
    db.config.allowedOrigins = body.allowedOrigins.map((o: unknown) => String(o).trim().replace(/\/+$/, '')).filter((o: string) => /^https?:\/\/[^/]+$/.test(o));
  if (body.sandbox && typeof body.sandbox === 'object')
    db.config.sandbox = {
      image: String(body.sandbox.image || '').trim() || db.config.sandbox.image,
      network: body.sandbox.network !== false,
      asRoot: !!body.sandbox.asRoot,
    };
  if (Array.isArray(body.mcpServers)) {
    db.config.mcpServers = body.mcpServers;
    await syncMcp(db.config.mcpServers);
  }
  save('config');
  changed('config');
  // Providers: log names and whether a key changed, never the key.
  const fields = diff(before, db.config, Object.keys(body).filter((k) => k !== 'providers' && k !== 'connections'));
  if (Array.isArray(body.providers)) {
    const was = new Map<string, Provider>(before.providers.map((p: Provider) => [p.id, p]));
    const now = new Map(db.config.providers.map((p) => [p.id, p]));
    const added = [...now.values()].filter((p) => !was.has(p.id)).map((p) => p.name);
    const removed = [...was.values()].filter((p) => !now.has(p.id)).map((p) => p.name);
    const keyChanged = [...now.values()].filter((p) => was.has(p.id) && was.get(p.id)!.apiKey !== p.apiKey).map((p) => p.name);
    const edited = [...now.values()].filter((p) => was.has(p.id) && JSON.stringify({ ...was.get(p.id), apiKey: 0 }) !== JSON.stringify({ ...p, apiKey: 0 })).map((p) => p.name);
    if (added.length) fields.providersAdded = added;
    if (removed.length) fields.providersRemoved = removed;
    if (edited.length) fields.providersEdited = edited;
    if (keyChanged.length) fields.apiKeyChanged = keyChanged;
  }
  logChange('config.update', db.config.name, fields);
  if (fields.historyMonths) prune();
  await syncServers();
  return { ok: true };
});
on('POST', '/api/providers/models', async ({ body }) => ({ models: await listModels(withKey(body.provider)) }));
on('POST', '/api/search/test', async ({ body }) => {
  const cfg = searchFrom(body.search);
  if (!cfg) throw new HttpError(400, 'Choose a search service first.');
  return { results: await webSearch(cfg, 'weather tomorrow', 3, AbortSignal.timeout(30_000)) };
});
on('POST', '/api/providers/test', async ({ body }) => {
  const r = await chat(withKey(body.provider), body.model, [{ role: 'user', content: 'Reply with the single word: ok' }], [], {
    signal: AbortSignal.timeout(45000),
  });
  return { reply: r.content.slice(0, 200) };
});

// ---- Bots ----
on('GET', '/api/bots', () => db.bots);
on('POST', '/api/bots', ({ body }) => {
  const bot = botFrom(body);
  db.bots.push(bot);
  logChange('bot.create', bot.name, botFields(undefined, bot));
  wsDir(bot.id);
  save('bots');
  changed('bots');
  return bot;
});
on('PUT', '/api/bots/:id', async ({ params, body }) => {
  const i = db.bots.findIndex((b) => b.id === params[0]);
  if (i < 0) throw new HttpError(404, 'Bot not found');
  const was = db.bots[i];
  const bot = (db.bots[i] = botFrom(body, was));
  logChange('bot.update', bot.name, botFields(was, bot));
  save('bots');
  changed('bots');
  await syncServers();
  if (bot.isolation !== 'container') void removeContainer(bot.id);
  void tidyProjects();
  return bot;
});
on('DELETE', '/api/bots/:id', async ({ params }) => {
  const id = params[0];
  logChange('bot.delete', db.bots.find((b) => b.id === id)?.name, {});
  await removeContainer(id);
  db.bots = db.bots.filter((b) => b.id !== id);
  for (const t of db.threads.filter((t) => t.members.includes(id))) {
    if (t.kind === 'group' && t.members.length > 1) {
      stopThread(t.id);
      t.members = t.members.filter((m) => m !== id);
    } else deleteThread(t.id);
  }
  db.routines = db.routines.filter((r) => r.botId !== id);
  save('bots'), save('threads'), save('routines');
  changed('bots'), changed('threads'), changed('routines');
  await syncServers();
  void tidyProjects();
  return { ok: true }; // the workspace directory is kept on disk on purpose
});

function wsPath(botId: string, rel: string) {
  const bot = need(db.bots.find((b) => b.id === botId), 'Bot');
  try {
    return locate(bot, rel).file;
  } catch {
    throw new HttpError(400, 'Path outside workspace');
  }
}
/** 0 for a link that leads nowhere, or that Windows cannot follow because a container made it. */
function sizeOf(f: string) {
  try {
    return fs.statSync(f).size;
  } catch {
    return 0;
  }
}
on('GET', '/api/bots/:id/files', ({ params, url }) => {
  const dir = wsPath(params[0], url.searchParams.get('path') || '');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isDirectory() ? 0 : sizeOf(path.join(dir, e.name)) }))
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
});
on('GET', '/api/bots/:id/file', ({ params, url, res }) => {
  const f = wsPath(params[0], url.searchParams.get('path') || '');
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) throw new HttpError(404, 'File not found');
  res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' });
  fs.createReadStream(f).pipe(res);
  return undefined;
});
on('PUT', '/api/bots/:id/memory', ({ params, body }) => {
  fs.writeFileSync(wsPath(params[0], 'MEMORY.md'), String(body.text ?? ''));
  return { ok: true };
});

// ---- Projects ----
let looking: Promise<void> | undefined;
on('GET', '/api/projects', async (): Promise<ProjectList> => {
  // The user may have dealt with what was kept. One look at a time, or they would pile up behind a drive that hangs.
  if (keptWorktrees().length) looking ??= tidyProjects().finally(() => (looking = undefined));
  return { projects: await Promise.all(db.projects.map(projectInfo)), kept: keptWorktrees() };
});
/** Store who works on a project, besides everyone. */
function setMembers(project: Project, ids: unknown) {
  if (!Array.isArray(ids)) return;
  for (const [i, b] of db.bots.entries()) {
    const has = !!b.projects?.includes(project.id);
    if (has === ids.includes(b.id)) continue;
    const projects = db.projects.filter((p) => (p === project ? !has : b.projects?.includes(p.id))).map((p) => p.id);
    db.bots[i] = { ...b, projects };
    logChange('bot.update', b.name, botFields(b, db.bots[i]));
  }
  save('bots'), changed('bots');
}
const projectFields = (before: Project | undefined, after: Project) => diff(before, after, ['name', 'dir', 'everyone', 'worktrees']);
on('POST', '/api/projects', async ({ body }) => {
  const project = await projectFrom(body);
  db.projects.push(project);
  logChange('project.create', project.name, projectFields(undefined, project));
  setMembers(project, body.bots);
  save('projects'), changed('projects');
  return project;
});
on('PUT', '/api/projects/:id', async ({ params, body }) => {
  const project = need(db.projects.find((p) => p.id === params[0]), 'Project');
  const now = await projectFrom(body, project);
  const was = { ...project };
  Object.assign(project, now);
  logChange('project.update', project.name, projectFields(was, project));
  setMembers(project, body.bots);
  save('projects'), changed('projects');
  void tidyProjects();
  return project;
});
on('DELETE', '/api/projects/:id', ({ params }) => {
  const project = need(db.projects.find((p) => p.id === params[0]), 'Project');
  db.projects = db.projects.filter((p) => p !== project);
  for (const b of db.bots) if (b.projects?.includes(project.id)) b.projects = b.projects.filter((id) => id !== project.id);
  logChange('project.remove', project.name, { dir: project.dir });
  save('projects'), save('bots');
  changed('projects'), changed('bots');
  void tidyProjects();
  return { ok: true };
});

// ---- Plugins ----
on('GET', '/api/plugins', () => listPlugins());
/** A source that cannot be used, or does not hold a plugin, is the request's fault, not the runtime's. */
const refused = (e: Error): never => {
  throw new HttpError(400, e.message);
};
const pluginNamed = (name: string) => need(db.plugins.find((p) => p.name === name), 'Plugin');
const pluginFields = ({ source, entry, commit }: { source: string; entry?: string; commit?: string }) => ({ source: publicSource(source), ...(entry ? { entry } : {}), ...(commit ? { commit } : {}) });
on('POST', '/api/plugins', async ({ body }) => {
  const source = String(body.source ?? '').trim();
  if (!source) throw new HttpError(400, 'Say where to install the plugin from.');
  const r = await installPlugin(source, body.entry ? String(body.entry) : undefined).catch(refused);
  if ('installed' in r) {
    logChange('plugin.install', r.installed.name, pluginFields(r.installed));
    changed('plugins');
  }
  return r;
});
on('POST', '/api/plugins/:name/update', async ({ params }) => {
  const { name } = pluginNamed(params[0]);
  const p = await updatePlugin(name).catch(refused);
  logChange('plugin.update', name, pluginFields(p));
  changed('plugins');
  return p;
});
on('PUT', '/api/plugins/:name', async ({ params, body }) => {
  const { name, hooksOn = false, serversOn = false } = pluginNamed(params[0]);
  const given = (['hooksOn', 'serversOn'] as const).filter((k) => body[k] !== undefined);
  if (!given.length || given.some((k) => typeof body[k] !== 'boolean')) throw new HttpError(400, 'Say whether its hooks or its MCP servers may run: {"hooksOn": true, "serversOn": false}.');
  const p = await allowPlugin(name, Object.fromEntries(given.map((k) => [k, body[k]]))).catch(refused);
  logChange('plugin.update', name, diff({ hooksOn, serversOn }, p, given));
  changed('plugins');
  return p;
});
on('DELETE', '/api/plugins/:name', async ({ params }) => {
  const p = pluginNamed(params[0]);
  await removePlugin(p.name).catch(refused);
  logChange('plugin.remove', p.name, pluginFields(p));
  changed('plugins'), changed('bots');
  return { ok: true };
});
/** Start signing in to an MCP server. `at` is the address where the user's browser reaches this runtime. */
on('POST', '/api/plugins/:name/servers/:server/sign-in', ({ params, body }) => startSignIn(pluginNamed(params[0]).name, params[1], String(body.at ?? '')).catch(refused));
on('DELETE', '/api/plugins/:name/servers/:server/sign-in', async ({ params }) => {
  const { name } = pluginNamed(params[0]);
  await leave(name, params[1]);
  logChange('plugin.signout', name, { server: params[1] });
  changed('plugins');
  return { ok: true };
});
on('GET', '/api/bots/:id/skills', ({ params }) => skillsFor(need(db.bots.find((b) => b.id === params[0]), 'Bot')));

// ---- Threads ----
const UNNAMED = 'New thread'; // until the first message gives it a name
on('GET', '/api/threads', () => db.threads);
on('POST', '/api/threads', ({ body }) => {
  const members: string[] = (body.members || []).filter((id: string) => db.bots.some((b) => b.id === id));
  if (!members.length) throw new HttpError(400, 'Pick at least one teammate.');
  if (members.length === 1 && body.kind === 'chat') {
    const title = String(body.title || '').trim();
    // One that nobody has written in yet serves as the new one.
    const unused = db.threads.find((t) => t.kind === 'chat' && t.members[0] === members[0] && t.title === UNNAMED);
    return (!title && unused) || openChat(members[0], title || UNNAMED);
  }
  const kind = members.length > 1 ? 'group' : 'dm';
  const t: Thread = {
    id: newId('t'),
    title: String(body.title || '').trim() || (kind === 'dm' ? db.bots.find((b) => b.id === members[0])!.name : 'Group chat'),
    kind, members, createdAt: Date.now(), updatedAt: Date.now(), hops: 0,
  };
  db.threads.push(t);
  save('threads');
  changed('threads');
  return t;
});
on('DELETE', '/api/threads/:id', ({ params }) => {
  deleteThread(params[0]);
  save('threads');
  changed('threads');
  return { ok: true };
});
const thread = (id: string) => need(db.threads.find((t) => t.id === id), 'Thread');
on('GET', '/api/threads/:id/messages', ({ params }) => messages(thread(params[0]).id));
on('POST', '/api/threads/:id/messages', ({ params, body }) => {
  const text = String(body.text || '').trim();
  const t = thread(params[0]);
  const ids: unknown[] = Array.isArray(body.files) ? body.files : [];
  if (!text && !ids.length) throw new HttpError(400, 'Empty message');
  if (ids.length > MAX_FILES) throw new HttpError(400, `A message can have up to ${MAX_FILES} files.`);
  const files = ids.map((id) => need(findAttachment(t.id, String(id)), 'Attached file'));
  if (t.kind !== 'dm' && t.title === UNNAMED) {
    t.title = (text || (fromOutside(files[0]) ? files[0].name : 'Pasted picture')).split('\n')[0].slice(0, MAX_TITLE).trim();
    changed('threads');
  }
  if (files.some(fromOutside)) markUntrusted(t);
  return postMessage(t, { type: 'user', name: 'You' }, text, true, undefined, files);
});
on('POST', '/api/threads/:id/files', async ({ params, url, req }) => {
  const t = thread(params[0]);
  if (t.kind === 'internal') throw new HttpError(400, 'This thread is read-only.');
  const name = url.searchParams.get('name') || 'file';
  const data = await readFile(req, name);
  if (!db.threads.includes(t)) throw new HttpError(404, 'Thread not found'); // deleted during the upload
  try {
    return saveAttachment(t.id, name, data, url.searchParams.has('pasted'));
  } catch (e: any) {
    throw e.code ? e : new HttpError(413, e.message);
  }
}, true);
on('GET', '/api/threads/:id/files/:file', ({ params, res }) => {
  const f = need(findAttachment(thread(params[0]).id, params[1]), 'File');
  res.writeHead(200, {
    'content-type': f.mediaType ?? 'application/octet-stream',
    'content-security-policy': 'sandbox',
    ...(f.mediaType ? {} : { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` }),
  });
  fs.createReadStream(path.join(attachmentsDir(params[0]), f.id)).pipe(res);
  return undefined;
});
on('POST', '/api/threads/:id/members', ({ params, body }) => {
  const t = thread(params[0]);
  if (t.kind !== 'chat' && t.kind !== 'group') throw new HttpError(400, 'Teammates can be added to threads and group chats, not to a direct message, a routine or a delegation.');
  const known = db.bots.filter((b) => body.members?.includes(b.id)).map((b) => b.id);
  if (!known.length) throw new HttpError(400, 'Pick at least one teammate.');
  const added = known.filter((id) => !t.members.includes(id));
  if (!added.length) return t;
  t.members.push(...added);
  t.kind = 'group';
  delete t.guardOff; // the user allowed it for those who were here
  save('threads');
  changed('threads');
  return t;
});
on('POST', '/api/threads/:id/stop', ({ params }) => (stopThread(params[0]), { ok: true }));
on('POST', '/api/threads/:id/read-now', ({ params }) => ({ ok: readNow(params[0]) }));
on('POST', '/api/approvals/:id', ({ params, body }) => {
  if (!['approve', 'deny', 'always', 'conversation'].includes(body.decision)) throw new HttpError(400, 'Unknown decision');
  return { ok: resolveApproval(params[0], body.decision) };
});

// ---- Routines ----
on('GET', '/api/routines', () => db.routines);
const routineFrom = (body: any, old?: Routine): Routine => ({
  id: old?.id || newId('rt'),
  name: String(body.name ?? old?.name ?? 'Routine').trim() || 'Routine',
  botId: need(db.bots.find((b) => b.id === (body.botId ?? old?.botId)), 'Bot').id,
  prompt: String(body.prompt ?? old?.prompt ?? ''),
  byTeammate: body.prompt == null ? old?.byTeammate : undefined, // what the user saves is the user's
  cron: String(body.cron ?? old?.cron ?? '').trim(),
  enabled: body.enabled ?? old?.enabled ?? true,
  threadId: old?.botId === (body.botId ?? old?.botId) ? old?.threadId : undefined,
  lastRun: old?.lastRun,
  monthlyLimit: limitFrom(body.monthlyLimit, old?.monthlyLimit),
});
on('POST', '/api/routines', ({ body }) => {
  const r = routineFrom(body);
  db.routines.push(r);
  logChange('routine.create', r.name, diff(undefined, r, ['name', 'botId', 'cron', 'enabled', 'monthlyLimit']));
  save('routines');
  changed('routines');
  return r;
});
on('PUT', '/api/routines/:id', ({ params, body }) => {
  const i = db.routines.findIndex((r) => r.id === params[0]);
  if (i < 0) throw new HttpError(404, 'Routine not found');
  const was = db.routines[i];
  db.routines[i] = routineFrom(body, was);
  logChange('routine.update', db.routines[i].name, diff(was, db.routines[i], ['name', 'botId', 'prompt', 'cron', 'enabled', 'monthlyLimit']));
  save('routines');
  changed('routines');
  return db.routines[i];
});
on('DELETE', '/api/routines/:id', ({ params }) => {
  logChange('routine.delete', db.routines.find((r) => r.id === params[0])?.name, {});
  db.routines = db.routines.filter((r) => r.id !== params[0]);
  save('routines');
  changed('routines');
  return { ok: true };
});
on('POST', '/api/routines/:id/run', ({ params }) => ({
  threadId: runRoutine(need(db.routines.find((r) => r.id === params[0]), 'Routine')),
}));

// ---- HTTP plumbing ----
const sameSecret = (given: string, real: string) =>
  crypto.timingSafeEqual(crypto.createHash('sha256').update(given).digest(), crypto.createHash('sha256').update(real).digest());

// The runtime's credentials: the access token (in config) and the key tickets are signed with (per
// process, so tickets die with a restart). Event streams outlive the check made when they opened, so
// they are tracked and cut off when the credentials are replaced.
let ticketSecret = crypto.randomBytes(32);
const eventStreams = new Set<http.ServerResponse>();

/** Replace the token and the ticket key, and end every event stream opened with the old ones. */
function rotateCredentials() {
  db.config.token = newToken();
  ticketSecret = crypto.randomBytes(32);
  save('config');
  flush();
  const streams = eventStreams.size;
  for (const s of eventStreams) s.end();
  record({ type: 'change', ts: Date.now(), action: 'token.rotate', target: db.config.name, fields: { eventStreamsClosed: streams } });
  process.send?.({ token: db.config.token }); // the desktop app, when it started this runtime
  return { token: db.config.token };
}

const TICKET_TTL = 15 * 60 * 1000;
const TICKET_PATHS = /^\/api\/(events|bots\/[^/]+\/file|threads\/[^/]+\/files\/[^/]+)$/;
const sign = (exp: string) => crypto.createHmac('sha256', ticketSecret).update(exp).digest('base64url');
export function issueTicket() {
  const expires = Date.now() + TICKET_TTL;
  return { ticket: `${expires}.${sign(String(expires))}`, expires };
}
function ticketValid(t: string | null) {
  const [exp, mac] = (t ?? '').split('.');
  return !!exp && !!mac && Number(exp) > Date.now() && sameSecret(mac, sign(exp));
}

/** The bearer token in the Authorization header, or a ticket for one of the read-only ticket URLs. */
function authed(req: http.IncomingMessage, url: URL) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (bearer) return sameSecret(bearer, db.config.token);
  return req.method === 'GET' && TICKET_PATHS.test(url.pathname) && ticketValid(url.searchParams.get('ticket'));
}

const LOOPBACK = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
/** Browser origins allowed to call the API: this runtime's own, loopback (the desktop app), and configured ones. */
function originAllowed(origin: string, host: string | undefined) {
  if (LOOPBACK.test(origin)) return true;
  try {
    if (host && new URL(origin).host === host) return true;
  } catch {
    return false;
  }
  const extra = [...db.config.allowedOrigins, ...(process.env.CREW_ALLOWED_ORIGINS ?? '').split(',')].map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
  return extra.includes(origin);
}

async function readFile(req: http.IncomingMessage, name: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const d of req) {
    if ((size += d.length) > MAX_FILE_BYTES) throw new HttpError(413, `${name} is too large. A file can have up to ${MAX_FILE_BYTES / 1048576} MB.`);
    chunks.push(d);
  }
  return Buffer.concat(chunks);
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (d) => {
      data += d;
      if (data.length > 8e6) reject(new HttpError(413, 'Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(url: URL, res: http.ServerResponse) {
  let f = path.join(UI_DIR, path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\]|\.\.)+/, ''));
  if (!f.startsWith(UI_DIR) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(UI_DIR, 'index.html');
  if (!fs.existsSync(f)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Crew runtime is running, but the UI bundle was not found. Run `npm run build`.');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(f).pipe(res);
}

/** Where a sign-in to an MCP server sends the user's browser. It has no token: the `state` in the URL says whose it is. */
async function signedIn(query: URLSearchParams, res: http.ServerResponse) {
  const page = (status: number, title: string, text: string) => {
    const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    res.writeHead(status, { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>${esc(title)}</title><body style="font:16px/1.5 system-ui;max-width:32em;margin:15vh auto;padding:0 1em"><h1 style="font-size:1.4em">${esc(title)}</h1><p>${esc(text)}</p>`);
  };
  try {
    const { plugin, server, site } = await endSignIn(query);
    logChange('plugin.signin', plugin, { server, site });
    changed('plugins');
    page(200, `You are signed in to ${server}`, 'You can close this page and go back to Crew.');
  } catch (e: any) {
    page(400, 'You are not signed in', `${e.message} Go back to Crew to try again.`);
  }
}

export function createServer(tls?: { cert: Buffer; key: Buffer }) {
  return tls ? https.createServer(tls, handle) : http.createServer(handle);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url || '/', 'http://x');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    if (!url.pathname.startsWith('/api/')) {
      res.setHeader('x-frame-options', 'DENY');
      if (req.method === 'GET' && url.pathname === '/oauth/callback') return signedIn(url.searchParams, res);
      return serveStatic(url, res);
    }
    // CORS: only allowed origins get the headers a browser needs to read responses, and requests
    // from any other origin are refused outright (non-browser clients send no Origin and are unaffected).
    const origin = req.headers.origin;
    if (origin) {
      if (!originAllowed(origin, req.headers.host)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: `Origin ${origin} is not allowed. Add it with --allow-origin or CREW_ALLOWED_ORIGINS.` }));
      }
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-headers', 'authorization, content-type');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') return res.writeHead(204).end();

    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (!authed(req, url)) return json(401, { error: 'Invalid or missing token' });

    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      const send = (e: unknown) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      send({ type: 'status', status: snapshot() });
      const off = subscribe(send);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      eventStreams.add(res);
      res.on('close', () => (eventStreams.delete(res), off(), clearInterval(ping)));
      return;
    }

    try {
      for (const [method, re, handler, readsBody] of routes) {
        const m = req.method === method && re.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' || method === 'DELETE' || readsBody ? {} : await readBody(req);
        const out = await handler({ req, res, url, params: m.slice(1).map(decodeURIComponent), body });
        if (out !== undefined) json(200, out);
        return;
      }
      json(404, { error: 'Not found' });
    } catch (e: any) {
      if (!res.headersSent) json(e instanceof HttpError ? e.status : 500, { error: e?.message || String(e) });
    }
}
