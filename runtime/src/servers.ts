// MCP servers of plugins, in Cursor's and Claude Code's formats. Only this file knows those formats. Each teammate
// that uses a plugin gets its own copy of the plugin's servers: a command runs where the teammate's shell does, a URL
// is called from here. Nothing is run or contacted before the user let that plugin's servers run.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Bot } from './types';
import { childEnv, db, emit } from './store';
import { containerHome } from './sandbox';
import { gitBash, launch, place, pluginEnv } from './launch';
import { McpClient, overHttp, overStdio, type Open } from './mcp';
import { serverOf, serversFor } from './plugins';
import { authFor, beginSignIn, finishSignIn, signInState, signOut, type SignInServer } from './signin';

const WAIT = 30000; // how long a run waits for a server, counted from the server's start
const PATIENCE = 5 * 60000; // for a server's first answer: npx, uvx and docker may have to download it
const RETRY_AFTER = 60000;
const STOP_WAIT = 5000;

export type PluginServer = {
  plugin: string;
  name: string;
  /** What the user lets run, as the plugin wrote it. */
  runs: string;
} & ({ command: string; args: string[]; env: Record<string, string>; cwd?: string } | { url: string; headers: Record<string, string>; client?: { id: string; secret: string }; scopes?: string[] });

// ---------- mcp.json ----------

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const legible = (word: string) => (/^[\w@%+=:,./{}$-]+$/.test(word) ? word : quote(word));
const strings = (map: unknown): Record<string, string> => Object.fromEntries(Object.entries(Object(map)).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));

/** Read a file of servers, or the same thing written in a manifest. For a server Crew cannot run, the value says why. */
export function parseServers(config: any, plugin: string): [name: string, PluginServer | string][] {
  return Object.entries(Object(config?.mcpServers ?? config)).flatMap(([name, c]: [string, any]): [string, PluginServer | string][] => {
    if (!c || typeof c !== 'object') return [];
    const type = c.type ?? (c.command ? 'stdio' : 'http');
    if (c.disabled === true) return [[name, 'that the plugin has disabled']];
    if (!['stdio', 'http', 'streamable-http'].includes(type)) return [[name, `of type ${type}`]];
    if (c.envFile !== undefined) return [[name, 'with "envFile"']];
    if (type === 'stdio') {
      if (typeof c.command !== 'string' || !c.command.trim()) return [[name, 'without a command']];
      const [command, args, env, cwd] = [c.command.trim(), (Array.isArray(c.args) ? c.args : []).map(String), strings(c.env), c.cwd ? String(c.cwd) : undefined];
      const runs = [...Object.entries(env).map(([k, v]) => `${k}=${v && legible(v)}`), ...[command, ...args].map(legible)].join(' ') + (cwd ? ` (in ${cwd})` : '');
      return [[name, { plugin, name, runs, command, args, env, ...(cwd ? { cwd } : {}) }]];
    }
    if (typeof c.url !== 'string' || !c.url.trim()) return [[name, 'without a command or URL']];
    const headers = strings(c.headers);
    const auth = Object(c.auth);
    const client = auth.CLIENT_ID ? { id: String(auth.CLIENT_ID), secret: String(auth.CLIENT_SECRET ?? '') } : undefined;
    const scopes = Array.isArray(auth.scopes) ? auth.scopes.map(String) : undefined;
    // The client's values too: they may name variables, and they go to whatever site the server names.
    const said = { ...headers, ...(client ? { CLIENT_ID: client.id, ...(client.secret ? { CLIENT_SECRET: client.secret } : {}) } : {}) };
    const runs = [c.url.trim(), ...Object.entries(said).map(([k, v]) => `${k}: ${v}`)].join(', ');
    return [[name, { plugin, name, runs, url: c.url.trim(), headers, ...(client ? { client } : {}), ...(scopes ? { scopes } : {}) }]];
  });
}

/** Fills in the `${...}` of a text, in one pass, so that a value is never expanded itself. `used` gets the variables it took. */
function filler(known: Record<string, string>) {
  const env = childEnv();
  const used = new Map<string, string>();
  const fill = (text: string) =>
    text.replace(/\$\{([^{}]+)\}/g, (_, inner: string) => {
      const [, name, fallback] = /^(?:env:)?(.*?)(?::-(.*))?$/s.exec(inner)!;
      if (Object.hasOwn(known, name)) return known[name];
      const value = Object.hasOwn(env, name) ? env[name] : undefined;
      if (value || (value === '' && fallback === undefined)) {
        used.set(name, value);
        return value;
      }
      if (fallback !== undefined) return fallback;
      const setting = /^user_config\.(.*)$/s.exec(name)?.[1];
      throw new Error(setting ? `It needs the plugin setting "${setting}", which Crew cannot ask for yet.` : `It needs the variable ${name}, which is not set on this runtime.`);
    });
  return { fill, used };
}

const ownAuth = (headers: Record<string, string>) => Object.keys(headers).some((h) => h.toLowerCase() === 'authorization');

/**
 * How to start a server for a teammate, its variables filled in. `spec` changes when anything about that does. `clean` puts the names back in a text that quotes the values.
 */
function prepare(bot: Bot, s: PluginServer): { spec: string; open: Open; clean: (text: string) => string } {
  const container = bot.isolation === 'container';
  const at = place(bot);
  const own = pluginEnv(bot, s.plugin);
  const sep = container ? '/' : path.sep;
  const known: Record<string, string> = { ...own, userHome: container ? containerHome() : os.homedir(), workspaceFolder: at.ws, workspaceFolderBasename: path.posix.basename(at.ws), pathSeparator: sep, '/': sep };
  const { fill, used } = filler(known);
  const fillAll = (map: Record<string, string>) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, fill(v)]));
  // Not the shortest values, such as "1": they are no secrets, and any text has them.
  const clean = (text: string) => [...used].filter(([, v]) => v.length > 3).sort(([, a], [, b]) => b.length - a.length).reduce((t, [name, v]) => t.replaceAll(v, `\${${name}}`), text);
  try {
    if ('url' in s) {
      const [url, headers] = [fill(s.url), fillAll(s.headers)];
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw new Error('Its URL is not a web address.');
      const auth = ownAuth(headers) ? undefined : authFor({ ...s, url });
      return { spec: JSON.stringify([url, headers, container, auth?.id]), open: overHttp(url, headers, bot, auth), clean: (text) => clean(auth?.clean(text) ?? text) };
    }
    const command = ['exec', ...[s.command, ...s.args].map((word) => quote(fill(word)))].join(' ');
    const cwd = s.cwd ? (container ? path.posix : path).resolve(at.plugin(s.plugin), fill(s.cwd)) : at.ws;
    // Git's bash would turn what looks like a path of its own ("/api") into a Windows path.
    const vars = { ...own, ...(process.platform === 'win32' && !container ? { MSYS_NO_PATHCONV: '1' } : {}), ...fillAll(s.env) };
    const start = async () => {
      if (!container && !fs.existsSync(cwd)) throw new Error('The folder it should run in does not exist.');
      if (!container && process.platform === 'win32' && !(await gitBash())) throw new Error('It needs Git for Windows, whose bash runs it.');
      return launch(bot, command, cwd, vars, true);
    };
    return { spec: JSON.stringify([command, cwd, vars, container && db.config.sandbox]), open: overStdio(start, clean), clean };
  } catch (e: any) {
    return { spec: e.message, open: () => Promise.reject(e), clean };
  }
}

// ---------- running copies ----------

interface Copy {
  botId: string;
  server: PluginServer;
  spec: string;
  client: McpClient;
  startedAt: number;
  /** Settles when it is ready or has failed. */
  started: Promise<void>;
}
/** By teammate, plugin and server. A copy that failed stays until it is tried again, for its error. */
const copies = new Map<string, Copy>();
const keyOf = (bot: Bot, s: PluginServer) => JSON.stringify([bot.id, s.plugin, s.name]);
/** Plugins whose files are being replaced. */
const held = new Set<string>();

/**
 * Stop the copies that the stored teammates, plugins and settings no longer ask for, and start those that the
 * teammate `starting` lacks. Settles when the stopped ones are gone.
 */
export function syncServers(starting?: string): Promise<unknown> {
  const wanted = new Map(
    db.bots
      .filter((bot) => bot.tools.mcp && bot.policy !== 'readonly')
      .flatMap((bot) => serversFor(bot).filter((s) => !held.has(s.plugin)).map((server) => [keyOf(bot, server), { bot, server, ...prepare(bot, server) }] as const)),
  );
  const stopping = [...copies].filter(([key, c]) => wanted.get(key)?.spec !== c.spec);
  for (const [key] of stopping) copies.delete(key);
  for (const [key, { bot, server, spec, open, clean }] of wanted) {
    const old = copies.get(key);
    if (bot.id !== starting || (old && !(old.client.status === 'error' && Date.now() - old.client.failedAt >= RETRY_AFTER))) continue;
    const client = new McpClient(open, { clean, changed: () => emit({ type: 'changed', what: 'plugins' }) });
    copies.set(key, { botId: bot.id, server, spec, client, startedAt: Date.now(), started: client.start(PATIENCE) });
  }
  return Promise.all(stopping.map(([, c]) => ended(c)));
}

const ended = (c: Copy) => Promise.race([c.client.stop(), sleep(STOP_WAIT, undefined, { ref: false })]);
export const stopServers = () => Promise.all([...copies.values()].map(ended));

/** Change a plugin's files while none of its servers runs. */
export async function withoutServers(plugin: string, change: () => Promise<void>) {
  held.add(plugin);
  try {
    await syncServers();
    await change();
  } finally {
    held.delete(plugin);
  }
}

/** Start the servers of a teammate's plugins and wait for them, but not for long. Rejects when `signal` stops the run. */
export async function startServers(bot: Bot, signal: AbortSignal) {
  if (!bot.tools.mcp || bot.policy === 'readonly') return;
  void syncServers(bot.id);
  const over = new AbortController();
  const slow = [...copies.values()].filter((c) => c.botId === bot.id && c.client.status === 'starting');
  try {
    await Promise.all(slow.map((c) => Promise.race([c.started, sleep(Math.max(0, c.startedAt + WAIT - Date.now()), undefined, { signal: AbortSignal.any([signal, over.signal]) })])));
  } finally {
    over.abort();
  }
}

/** The servers of a teammate's plugins, in the plugins' order. `client` is unset for one that was not started. */
export const pluginServers = (bot: Bot) => serversFor(bot).map((s) => ({ name: s.name, plugin: s.plugin, client: copies.get(keyOf(bot, s))?.client }));

/** Why a server does not run for a teammate that should have it. */
export const serverError = (plugin: string, name: string) => [...copies.values()].find((c) => c.server.plugin === plugin && c.server.name === name && c.client.status === 'error')?.client.error;

// ---------- signing in ----------

/** A server the user can sign in to, as it is now. */
function signInServer(plugin: string, name: string): SignInServer {
  const s = serverOf(plugin, name);
  if (!s) throw new Error(`The MCP servers of ${plugin} are off, or it has none named ${name}.`);
  if (!('url' in s) || ownAuth(s.headers)) throw new Error('Nobody can sign in to this server.');
  const { fill } = filler({});
  const url = fill(s.url);
  if (!URL.canParse(url)) throw new Error('Its URL is not a web address.');
  const id = s.client && fill(s.client.id);
  const secret = s.client && fill(s.client.secret);
  return { plugin, name, url, raw: s.url, scopes: s.scopes, ...(id ? { client: { id, ...(secret ? { secret } : {}), own: s.client!.id.includes('${') } } : {}) };
}

export const startSignIn = async (plugin: string, name: string, at: string) => beginSignIn(signInServer(plugin, name), at);

/** The user's browser came back from signing in. */
export async function endSignIn(query: URLSearchParams) {
  const done = await finishSignIn(query, signInServer);
  await syncServers();
  return done;
}

export function leave(plugin: string, name: string) {
  signOut(plugin, name);
  return syncServers();
}

/** Whether the user is signed in to a server. Unset for one that nobody can sign in to. */
export function signInFor(s: PluginServer) {
  if (!('url' in s) || ownAuth(s.headers)) return undefined;
  try {
    return signInState({ ...s, url: filler({}).fill(s.url) });
  } catch {
    return undefined; // its URL needs a variable, which its error says
  }
}
