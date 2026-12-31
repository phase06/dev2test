import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { Bot, Config, Ledger, Message, PluginRecord, Project, Routine, ServerEvent, SignIn, Thread } from './types';
import { HOME } from './home';
import { encryptionEnabled, openKey, scrubbedEnv, sealKey } from './secrets';

export { HOME };

/** A source as shown to the user or logged: without a password or token in its URL. */
export const publicSource = (s: string) => s.replace(/(https?:\/\/)[^/\s]*@/g, '$1').replace(/(ssh:\/\/[^/\s:@]*):[^/\s]*@/g, '$1@');

fs.mkdirSync(path.join(HOME, 'messages'), { recursive: true });
fs.mkdirSync(path.join(HOME, 'workspaces'), { recursive: true });

const file = (n: string) => path.join(HOME, n);

function load<T>(n: string, def: T): T {
  try {
    return JSON.parse(fs.readFileSync(file(n), 'utf8'));
  } catch {
    return def;
  }
}

function write(n: string, data: unknown) {
  if (n === 'config.json') {
    // API keys are encrypted on disk when a master key is available (see secrets.ts).
    const c = data as Config;
    data = { ...c, providers: (c.providers ?? []).map((p) => ({ ...p, apiKey: sealKey(p.apiKey) })), ...(c.search ? { search: { ...c.search, apiKey: sealKey(c.search.apiKey) } } : {}) };
  }
  // So is a plugin's source when its URL has a password or token.
  if (n === 'plugins.json') data = (data as PluginRecord[]).map((p) => (publicSource(p.source) === p.source ? p : { ...p, source: sealKey(p.source)! }));
  if (n === 'signIns.json') data = sealKey(JSON.stringify(data));
  const f = file(n);
  const t = f + '.tmp';
  fs.writeFileSync(t, JSON.stringify(data, null, 1), { mode: 0o600 });
  fs.renameSync(t, f);
}

/** Environment for shells and connectors: the runtime's own, minus its secrets. */
export const childEnv = () => scrubbedEnv([...db.config.providers, db.config.search].map((p) => p?.apiKey));

export const newId = (prefix: string) => prefix + '_' + crypto.randomBytes(6).toString('hex');
export const newToken = () => crypto.randomBytes(24).toString('base64url');

export const db = {
  config: load<Config | null>('config.json', null) as Config,
  bots: load<Bot[]>('bots.json', []),
  threads: load<Thread[]>('threads.json', []),
  routines: load<Routine[]>('routines.json', []),
  plugins: load<PluginRecord[]>('plugins.json', []),
  projects: load<Project[]>('projects.json', []),
  signIns: [] as SignIn[],
  spend: load<Ledger | null>('spend.json', null) as Ledger,
};

/** A teammate with the user's present settings. A run keeps the teammate as it was when the run began. */
export const current = (bot: Bot) => db.bots.find((b) => b.id === bot.id) ?? bot;

db.config ??= { name: os.hostname(), providers: [], mcpServers: [], connections: [] } as unknown as Config;
// No token on first start, or when it was deleted from config.json to rotate it offline.
if (!db.config.token) {
  db.config.token = newToken();
  write('config.json', db.config);
}
for (const p of db.config.providers ?? []) p.apiKey = openKey(p.apiKey, `the API key for ${p.name}`);
if (db.config.search) db.config.search.apiKey = openKey(db.config.search.apiKey, 'the API key for web search');
// Encrypt keys that are still stored in plain text, now that a master key is available.
if (encryptionEnabled() && [...(db.config.providers ?? []), db.config.search].some((p) => p?.apiKey && sealKey(p.apiKey) !== p.apiKey)) write('config.json', db.config);
for (const p of db.plugins) p.source = openKey(p.source, `the source of plugin ${p.name}`) ?? '';
if (encryptionEnabled() && db.plugins.some((p) => publicSource(p.source) !== p.source)) write('plugins.json', db.plugins);
{
  const stored = load('signIns.json', '');
  db.signIns = JSON.parse(openKey(stored, 'the sign-ins to MCP servers') || '[]');
  if (db.signIns.length && sealKey(stored) !== stored) write('signIns.json', db.signIns);
}
db.config.connections ??= [];
db.config.allowedOrigins ??= [];
db.config.mcpServers ??= [];
db.config.showThinking ??= true;
db.config.sandbox ??= { image: 'node:22-bookworm', network: true, asRoot: process.platform !== 'linux' };
{
  const c = db.config as Config & { compactChars?: number };
  c.contextTokens ??= c.compactChars ? Math.round(c.compactChars / 4) : 32000;
  delete c.compactChars;
}

const msgCache = new Map<string, Message[]>();

/** Mark a run that a restart cut off, and tell the model what is known about its unfinished calls. */
function cutOff(m: Message) {
  m.status = 'stopped';
  m.cut = true;
  for (const p of m.parts) {
    if (p.type !== 'tool' || !['pending', 'approval', 'running'].includes(p.status)) continue;
    p.result =
      p.status !== 'running'
        ? 'Not run: Crew restarted before this call began. Make it again if it is still needed.'
        : p.threadId
          ? `Crew restarted before this subagent finished. To let it go on, call task with its id (${p.threadId}) as resume.`
          : 'Crew restarted while this ran. It may have done all of its work, a part or nothing. Check before you run it again.';
    p.status = 'error';
    delete p.approvalId;
    if (p.review?.verdict === 'checking') delete p.review;
    delete p.untrusted; // nothing it returned is here
  }
}

export function messages(threadId: string): Message[] {
  let m = msgCache.get(threadId);
  if (!m) {
    m = load<Message[]>(`messages/${threadId}.json`, []);
    for (const x of m) if (x.status === 'streaming') cutOff(x);
    msgCache.set(threadId, m);
  }
  return m;
}

export function dropMessages(threadId: string) {
  msgCache.delete(threadId);
  fs.rmSync(file(`messages/${threadId}.json`), { force: true });
}

/** A report from a subagent that read outside content. */
export const outsideReport = (m: Message) => m.auto?.by === 'subagent' && !!m.auto.untrusted;

/**
 * Whether a message may quote content from outside. Once that is in a conversation, a teammate's reply or a
 * hook's follow-up may repeat it, so those count from then on. What the user writes never does.
 */
export function mayQuoteOutside(thread: Thread, m: Message): boolean {
  if (outsideReport(m)) return true;
  if (!thread.untrustedSince || (m.author.type !== 'bot' && m.auto?.by !== 'hook')) return false;
  return (
    m.ts >= thread.untrustedSince ||
    m.parts.some((p) => p.type === 'tool' && p.untrusted) ||
    !!m.joined?.some((j) => messages(thread.id).some((x) => x.id === j.id && outsideReport(x)))
  );
}

type Saveable = 'config' | 'bots' | 'threads' | 'routines' | 'plugins' | 'projects' | 'signIns' | 'spend' | `messages/${string}`;
const dirty = new Set<Saveable>();
let timer: NodeJS.Timeout | undefined;
let closed = false;

/** When a conversation was last written, or the list of them. */
export const savedAt = (threadId: string) =>
  Math.max(...['threads.json', `messages/${threadId}.json`].map((f) => fs.statSync(file(f), { throwIfNoEntry: false })?.mtimeMs ?? 0));

/** Write what is not saved yet, and nothing from then on. */
export function closeStore() {
  flush();
  closed = true;
}

export function save(what: Saveable) {
  dirty.add(what);
  timer ??= setTimeout(flush, 150);
}

export function flush() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  if (closed) return;
  for (const w of dirty) {
    if (w.startsWith('messages/')) {
      const m = msgCache.get(w.slice(9));
      if (m) write(w + '.json', m);
    } else write(w + '.json', (db as any)[w]);
  }
  dirty.clear();
}

export function wsDir(botId: string) {
  const d = path.join(HOME, 'workspaces', botId);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/**
 * Resolve `p` inside `root`, following symlinks, and refuse anything that lands outside. Symlinks
 * matter because an isolated bot can create one in its workspace that points at a host path.
 */
export function safePath(root: string, p: string): string {
  const base = fs.realpathSync(root);
  let probe = path.resolve(base, p || '.');
  const tail: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(probe);
      break;
    } catch {
      tail.unshift(path.basename(probe));
      probe = path.dirname(probe);
    }
  }
  let real: string;
  try {
    real = path.join(fs.realpathSync(probe), ...tail);
  } catch {
    throw new Error('Path is outside the workspace.'); // dangling symlink
  }
  if (real !== base && !real.startsWith(base + path.sep)) throw new Error('Path is outside the workspace.');
  return real;
}

const TEAM_FILE = file('TEAM.md');
export const teamMemory = () => {
  try {
    return fs.readFileSync(TEAM_FILE, 'utf8');
  } catch {
    return '';
  }
};
export const setTeamMemory = (text: string) => fs.writeFileSync(TEAM_FILE, text, { mode: 0o600 });

const listeners = new Set<(e: ServerEvent) => void>();
export const emit = (e: ServerEvent) => listeners.forEach((l) => l(e));
export const subscribe = (l: (e: ServerEvent) => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
