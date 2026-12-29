import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Bot, Effort, Provider, Routine, Thread } from './types';
import type { ToolDef } from './providers';
import { childEnv, current, db, emit, newId, safePath, save, setTeamMemory, teamMemory } from './store';
import { execInContainer } from './sandbox';
import { endTree } from './launch';
import { cleanName, mcpClients, toolName, type McpClient } from './mcp';
import { agentsFor, hasPlugins, loadSkill, pluginFile } from './plugins';
import { pluginServers } from './servers';
import { bareModel } from './pricing';
import { Blocked, checkDestination, dispatcherFor, privateRefusal, publicOnly, startPublicProxy, webUrl } from './reach';

export interface ToolCtx {
  bot: Bot;
  thread: Thread;
  /** Id of the message this run is writing. */
  runId: string;
  ws: string;
  signal: AbortSignal;
  depth: number;
  /** Whether the conversation holds content from outside. */
  outside: () => boolean;
  delegate: (teammate: string, message: string) => Promise<string>;
  /** Open a thread for the user and this teammate. `opened` gets its id. */
  startThread: (title: string, task: string, opened: (threadId: string) => void) => string;
  /** Run a subagent. `started` gets its thread id as soon as the thread exists. */
  subagent: (args: any, started: (threadId: string) => void) => Promise<string>;
}
export interface Tool {
  def: ToolDef;
  /** Risky tools need approval under the "ask" policy, get an AI check under "review" and are removed under "readonly". */
  risky?: boolean;
  /** Output comes from outside (web, browser, connectors) and may carry injected instructions. Decided per call when a function. */
  untrusted?: boolean | ((args: any, ctx: ToolCtx) => boolean);
  /** The connector or plugin server it belongs to, and its name there. */
  mcp?: { server: string; tool: string; plugin?: string };
  /** Neighbouring calls of one step run together when their tools name the same kind here. Other calls run one at a time, in order. */
  beside?: 'read' | 'task';
  /** What it needs to be on in the teammate's profile: one of the tools there, or any plugin. */
  needs?: keyof Bot['tools'] | 'plugins';
  run: (args: any, ctx: ToolCtx, started: (threadId: string) => void) => Promise<string | ToolOutput>;
}
/** Tool output with images: workspace-relative paths of image files the model should see. */
export interface ToolOutput {
  text: string;
  images?: string[];
}

export const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // the Anthropic API's per-image limit; the strictest common one

/** Save base64 images (from an MCP server) into the workspace so they persist like screenshots. */
async function saveImages(ws: string, dir: string, images: { mediaType: string; data: string }[]) {
  const out: string[] = [];
  for (const [i, img] of images.entries()) {
    const ext = Object.entries(IMAGE_TYPES).find(([, t]) => t === img.mediaType)?.[0];
    if (!ext) continue;
    const rel = `${dir}/img-${Date.now()}-${i}${ext}`;
    const file = inWs(ws, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.from(img.data, 'base64'));
    out.push(rel);
  }
  return out;
}

const MAX_OUT = 16000;
export const clip = (s: string, max = MAX_OUT) =>
  s.length <= max ? s : s.slice(0, max / 2) + `\n…[${s.length - max} characters omitted]…\n` + s.slice(-max / 2);

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: 'string', description });

/** Resolve a path inside the bot's workspace; file tools may not leave it, even through symlinks. */
const inWs = (ws: string, p: string) => safePath(ws, p);

/** Collect a child's output with a timeout and Stop support; `kill` must end its whole process tree. */
function collect(child: ChildProcess, kill: () => void, ctx: ToolCtx, timeoutSec: number): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let note = '';
    const add = (d: Buffer) => {
      if (out.length < 400000) out += d.toString();
    };
    child.stdout!.on('data', add);
    child.stderr!.on('data', add);
    const stop = (why: string) => {
      note = why;
      try {
        kill();
      } catch {
        /* already gone */
      }
      // What it left behind can hold its output open for good.
      setTimeout(() => done(child.exitCode), 5000).unref();
    };
    const timer = setTimeout(() => stop(`\n[killed: timed out after ${timeoutSec}s]`), timeoutSec * 1000);
    const onAbort = () => stop('\n[killed: stopped by user]');
    ctx.signal.addEventListener('abort', onAbort);
    const done = (code: number | null, err?: string) => {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
      resolve(clip(`${out}${note}${err ? '\n' + err : ''}\n[exit code: ${code ?? 'none'}]`.trim()));
    };
    child.on('error', (e) => done(null, `Failed to start shell: ${e.message}`));
    child.on('close', (code) => done(code));
  });
}

async function runShell(command: string, ctx: ToolCtx, timeoutSec: number): Promise<string> {
  if (ctx.bot.isolation === 'container') {
    const { child, kill } = await execInContainer(ctx.bot, command);
    return collect(child, kill, ctx, timeoutSec);
  }
  const win = process.platform === 'win32';
  // Windows PowerShell gives the name curl to a command of its own, which takes none of curl's options.
  if (win && /\bcurl\b/i.test(command)) command = `Remove-Item Alias:curl -ErrorAction Ignore\n${command}`;
  const child = spawn(win ? 'powershell.exe' : 'bash', win ? ['-NoProfile', '-Command', command] : ['-lc', command], {
    cwd: ctx.ws,
    env: { ...childEnv(), CREW_BOT: ctx.bot.name },
    detached: !win,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return collect(child, () => endTree(child), ctx, timeoutSec);
}

function htmlToText(html: string) {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|h\d|li|tr|br|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*/g, '\n\n')
    .trim();
}

// --- Browser (optional: needs the `playwright` package on the runtime host) ---
let browserP: Promise<any> | undefined;
/** A teammate's browser page. A container teammate's connects through a proxy that reaches public addresses only and lists what it refused. */
interface Tab {
  page: any;
  publicOnly: boolean;
  blocked: string[];
  proxy?: Server;
}
/** By teammate, or by thread for a subagent: several of one teammate's can run at once. */
const tabs = new Map<string, Tab>();
export async function closeTab(key: string) {
  const tab = tabs.get(key);
  tabs.delete(key);
  await tab?.page.context().close().catch(() => {});
  tab?.proxy?.close();
}
async function tabFor({ bot, thread }: ToolCtx): Promise<Tab> {
  const key = thread.parentId ? thread.id : bot.id;
  const tab = tabs.get(key);
  if (tab && !tab.page.isClosed() && tab.publicOnly === publicOnly(bot)) return tab;
  // Closed, or the teammate's isolation changed: the old page and proxy must not keep the old reach.
  if (tab) await closeTab(key);
  browserP ??= (async () => {
    let pw: any;
    try {
      pw = createRequire(import.meta.url)('playwright');
    } catch {
      throw new Error('The browser tool needs Playwright on this runtime: run `npm i -g playwright && npx playwright install chromium`.');
    }
    return pw.chromium.launch();
  })();
  browserP.catch(() => (browserP = undefined));
  const browser = await browserP;
  const blocked: string[] = [];
  const proxy = publicOnly(bot) ? await startPublicProxy((target) => blocked.push(target)) : undefined;
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(proxy && { proxy: { server: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` } }),
  });
  const next: Tab = { page: await context.newPage(), publicOnly: publicOnly(bot), blocked, proxy };
  tabs.set(key, next);
  return next;
}
export async function closeBrowser() {
  const b = await browserP?.catch(() => null);
  await b?.close().catch(() => {});
}

/** Shell commands that reach the network: their output is outside content. */
const FETCH_COMMANDS = ['curl', 'wget', 'git clone', 'git fetch', 'git pull', 'git ls-remote', 'git submodule', 'git remote update', 'git remote show', 'git lfs pull', 'git lfs fetch', 'gh', 'http', 'https', 'xh', 'aria2c', 'lynx', 'w3m', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'rsync', 'ftp', 'Invoke-WebRequest', 'iwr', 'Invoke-RestMethod', 'irm', 'Start-BitsTransfer'];
/** Fetches from inside a script, e.g. `python -c` or `node -e`, matched anywhere in the command. */
const FETCH_CALLS = ['urlopen', 'urlretrieve', 'Download(?:String|Data|File)\\(', 'requests\\.(?:get|post)\\b', 'fetch\\(', 'https?\\.get\\('];
/** Options between `git` and its subcommand, some with a value of their own: `git -C "my repo" --no-pager pull`. */
const GIT_VALUE_OPTION = '(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))\\s';
const GIT_OPTIONS = `(?:\\s+(?:${GIT_VALUE_OPTION}\\s*|(?!${GIT_VALUE_OPTION})-)(?:"[^"]*"|'[^']*'|[^\\s"'])+)*`;
const FETCH_RE = new RegExp(
  `(?:^|[|;&\`({"']|\\$\\()\\s*(?:(?:if|elif|while|until|then|else|do|!|sudo|xargs|env|nohup|time|command|exec|timeout(?:\\s+[\\d.]+[smhd]?)?|\\w+=\\S*)\\s+(?:-\\S+\\s+)*)*(?:\\S*/)?(?:${FETCH_COMMANDS.map((w) => w.replace(/^git/, `git${GIT_OPTIONS}`).replace(/ /g, '\\s+')).join('|')})(?:\\.exe)?(?![\\w.:/-])` +
    `|\\b(?:${FETCH_CALLS.join('|')})`,
  'im',
);
export const fetchesRemote = (command: string) => FETCH_RE.test(command);

const shell: Tool = {
  risky: true,
  // A container with the network off cannot fetch anything.
  untrusted: (a, ctx) => !(ctx.bot.isolation === 'container' && !db.config.sandbox.network) && fetchesRemote(String(a.command)),
  def: {
    name: 'shell',
    description:
      'Run a shell command on your computer (bash; PowerShell on a Windows host). The working directory is your workspace. Use it to run code, install packages, use git and CLIs, and inspect the system.',
    parameters: obj(
      { command: str('The command to run.'), timeout: { type: 'number', description: 'Seconds before the command is killed (default 120, max 900).' } },
      ['command'],
    ),
  },
  run: (a, ctx) => runShell(String(a.command), ctx, Math.min(Math.max(Number(a.timeout) || 120, 1), 900)),
};

const fileTools: Tool[] = [
  {
    beside: 'read',
    def: {
      name: 'read_file',
      description: 'Read a file from your workspace. Text files return their content; images (PNG, JPEG, GIF, WebP) are shown to you so you can look at charts, screenshots and designs.',
      parameters: obj({ path: str('Path relative to the workspace, or the full path of a file in one of your plugins.') }, ['path']),
    },
    untrusted: (a) => /(^|[\\/])attachments[\\/]+file_/.test(String(a.path)), // see fromOutside
    run: async (a, ctx): Promise<string | ToolOutput> => {
      const plugin = pluginFile(ctx.bot, String(a.path));
      const file = plugin ?? inWs(ctx.ws, a.path);
      if (IMAGE_TYPES[path.extname(file).toLowerCase()]) {
        if (plugin) throw new Error('Images inside a plugin cannot be shown.');
        const { size } = await fs.stat(file);
        if (size > MAX_IMAGE_BYTES)
          throw new Error(`Image is ${(size / 1048576).toFixed(1)} MB; the limit is 5 MB. Make a smaller copy first (e.g. with ImageMagick or Pillow).`);
        return { text: `Image ${a.path} (${Math.round(size / 1024)} KB):`, images: [a.path] };
      }
      return clip(await fs.readFile(file, 'utf8'), 60000);
    },
  },
  {
    beside: 'read',
    def: {
      name: 'list_dir',
      description: 'List files in a workspace directory.',
      parameters: obj({ path: str('Directory relative to the workspace, or the full path of a folder in one of your plugins. Defaults to the workspace root.') }),
    },
    run: async (a, ctx) => {
      const entries = await fs.readdir(pluginFile(ctx.bot, String(a.path ?? '')) ?? inWs(ctx.ws, a.path || '.'), { withFileTypes: true });
      return entries.map((e) => (e.isDirectory() ? e.name + '/' : e.name)).join('\n') || '(empty)';
    },
  },
  {
    risky: true,
    def: {
      name: 'write_file',
      description: 'Create or overwrite a text file in your workspace. Parent directories are created.',
      parameters: obj({ path: str('Path relative to the workspace.'), content: str('Full file content.') }, ['path', 'content']),
    },
    run: async (a, ctx) => {
      const f = inWs(ctx.ws, a.path);
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, String(a.content));
      return `Wrote ${String(a.content).length} characters to ${a.path}`;
    },
  },
  {
    risky: true,
    def: {
      name: 'edit_file',
      description: 'Replace one exact occurrence of a string in a workspace file.',
      parameters: obj(
        { path: str('Path relative to the workspace.'), old_string: str('Exact text to replace; must occur once.'), new_string: str('Replacement text.') },
        ['path', 'old_string', 'new_string'],
      ),
    },
    run: async (a, ctx) => {
      const f = inWs(ctx.ws, a.path);
      // In one go: subagents share a workspace, and another's edit must not land between read and write.
      const text = readFileSync(f, 'utf8');
      const n = text.split(a.old_string).length - 1;
      if (n !== 1) throw new Error(`old_string occurs ${n} times; it must occur exactly once.`);
      writeFileSync(f, text.replace(a.old_string, () => a.new_string));
      return `Edited ${a.path}`;
    },
  },
];

const remember: Tool = {
  def: {
    name: 'remember',
    description:
      'Save a durable note to your long-term memory (MEMORY.md): user preferences, facts about their projects, lessons learned. It is shown to you in every future conversation.',
    parameters: obj({ note: str('One concise fact or preference.') }, ['note']),
  },
  run: async (a, ctx) => {
    await fs.appendFile(inWs(ctx.ws, 'MEMORY.md'), `- ${String(a.note).trim()} (${new Date().toISOString().slice(0, 10)})\n`);
    return 'Saved to memory.';
  },
};

const rememberForTeam: Tool = {
  risky: true,
  def: {
    name: 'remember_for_team',
    description:
      'Add a note to the shared team memory (TEAM.md) that every teammate reads in every conversation. Only for durable facts the whole team needs: who the user is, projects, house rules. Personal working notes belong in remember.',
    parameters: obj({ note: str('One concise fact, written so any teammate understands it without context.') }, ['note']),
  },
  run: async (a, ctx) => {
    const cur = teamMemory();
    setTeamMemory(`${cur}${cur && !cur.endsWith('\n') ? '\n' : ''}- ${String(a.note).trim()} (${ctx.bot.name}, ${new Date().toISOString().slice(0, 10)})\n`);
    return 'Added to team memory.';
  },
};

const saveRoutine: Tool = {
  def: {
    name: 'save_routine',
    description:
      'Save a repeatable workflow as a routine you will run again, on a schedule or on demand. Write the prompt as complete standalone instructions, including what you learned doing the task this time.',
    parameters: obj(
      {
        name: str('Short routine name.'),
        prompt: str('Standalone instructions for a future run.'),
        cron: str('Optional 5-field cron schedule in the runtime\'s local time, e.g. "0 9 * * 1-5". Omit for manual-only.'),
      },
      ['name', 'prompt'],
    ),
  },
  run: async (a, ctx) => {
    const r: Routine = { id: newId('rt'), name: String(a.name), botId: ctx.bot.id, prompt: String(a.prompt), byTeammate: { outside: ctx.outside() }, cron: String(a.cron || ''), enabled: true };
    db.routines.push(r);
    save('routines');
    emit({ type: 'changed', what: 'routines' });
    return `Routine "${r.name}" saved${r.cron ? ` with schedule ${r.cron}` : ' (manual)'}.`;
  },
};

const startThread: Tool = {
  def: {
    name: 'start_thread',
    description:
      'Open a new thread between you and the user, apart from this conversation. Use it only when the user asks for a new or separate thread. With a task, you start on it there at once, while this conversation goes on; the result appears there, not here. That thread cannot see this conversation, so put everything it needs in the task. It shares your workspace.',
    parameters: obj({ title: str('Topic of the thread, in a few words.'), task: str('Complete instructions for the work to do there. Leave out to only open the thread, for the user to write in.') }, ['title']),
  },
  run: async (a, ctx, opened) => ctx.startThread(String(a.title ?? '').trim(), String(a.task ?? '').trim(), opened),
};

const webFetch: Tool = {
  beside: 'read',
  untrusted: true,
  def: {
    name: 'web_fetch',
    description: 'Fetch a URL and return its content as text (HTML is converted to plain text).',
    parameters: obj({ url: str('http(s) URL.') }, ['url']),
  },
  run: async (a, ctx) => {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(30000)]);
    let url = await checkDestination(String(a.url), ctx.bot);
    // Redirects are followed here, so each hop is checked like the first URL.
    for (let hops = 0; ; hops++) {
      const r = await fetch(url, { signal, headers: { 'user-agent': 'Mozilla/5.0 (compatible; CrewBot/0.1)' }, redirect: 'manual', dispatcher: dispatcherFor(ctx.bot) } as RequestInit).catch((e) => {
        throw e?.cause instanceof Blocked ? privateRefusal(url.href) : e;
      });
      const location = r.status >= 300 && r.status < 400 && r.headers.get('location');
      if (location) {
        await r.body?.cancel();
        if (hops === 10) throw new Error(`Too many redirects from ${a.url}`);
        url = await checkDestination(new URL(location, url).href, ctx.bot);
        continue;
      }
      const body = await r.text();
      const text = /html/i.test(r.headers.get('content-type') || '') ? htmlToText(body) : body;
      return clip(`HTTP ${r.status}\n\n${text}`);
    }
  },
};

const browser: Tool = {
  untrusted: true,
  def: {
    name: 'browser',
    description:
      'Drive your own headless browser for pages that need JavaScript or interaction. Actions: goto (url), text (read the visible page text), click (selector), type (selector, text, optional submit), screenshot (saved into your workspace and shown to you).',
    parameters: obj(
      {
        action: { type: 'string', enum: ['goto', 'text', 'click', 'type', 'screenshot'] },
        url: str('For goto.'),
        selector: str('CSS or Playwright text selector, for click/type.'),
        text: str('Text to type.'),
        submit: { type: 'boolean', description: 'Press Enter after typing.' },
      },
      ['action'],
    ),
  },
  run: async (a, ctx) => {
    if (a.action === 'goto') webUrl(String(a.url));
    const tab = await tabFor(ctx);
    if (a.action === 'goto') tab.blocked.length = 0;
    const outcome = await browse(tab.page, a, ctx).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    // A request the proxy refused fails the call, even when the page around it loaded.
    const blocked = tab.blocked.splice(0);
    if (blocked.length) throw new Blocked(privateRefusal(blocked[0]).message + (blocked.length > 1 ? ` So were ${blocked.length - 1} other requests.` : ''));
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  },
};

async function browse(page: any, a: any, ctx: ToolCtx): Promise<string | ToolOutput> {
  const summary = async () => `${await page.title()} — ${page.url()}\n\n${clip(await page.innerText('body').catch(() => ''), 6000)}`;
  switch (a.action) {
    case 'goto':
      await page.goto(String(a.url), { waitUntil: 'domcontentloaded', timeout: 45000 });
      return summary();
    case 'text':
      return summary();
    case 'click':
      await page.click(String(a.selector), { timeout: 15000 });
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      return summary();
    case 'type':
      await page.fill(String(a.selector), String(a.text ?? ''), { timeout: 15000 });
      if (a.submit) {
        await page.press(String(a.selector), 'Enter');
        await page.waitForLoadState('domcontentloaded').catch(() => {});
      }
      return summary();
    case 'screenshot': {
      const rel = `screenshots/shot-${Date.now()}.png`;
      const file = inWs(ctx.ws, rel);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await page.screenshot({ path: file });
      return { text: `Saved screenshot to ${rel}`, images: [rel] };
    }
    default:
      throw new Error(`Unknown browser action: ${a.action}`);
  }
}

const askTeammate: Tool = {
  def: {
    name: 'ask_teammate',
    description:
      'Delegate a task or question to another teammate and wait for their answer. They work on their own computer context and cannot see this conversation, so include everything they need.',
    parameters: obj({ teammate: str('Name of the teammate.'), message: str('The complete request.') }, ['teammate', 'message']),
  },
  run: (a, ctx) => ctx.delegate(String(a.teammate), String(a.message)),
};

const skill: Tool = {
  beside: 'read',
  def: {
    name: 'skill',
    description:
      'Load a skill: instructions for a kind of work, and the folder with its files. Your auto-usable skills are listed under Skills. Your plugins have others that are not listed: load one of those only when the user or another skill names it.',
    parameters: obj({ name: str('Skill name, e.g. "how" or "pstack:how".') }, ['name']),
  },
  run: async (a, ctx) => loadSkill(ctx.bot, String(a.name)),
};

/** Every model a subagent of this teammate can run on, its own provider's first. */
function modelsFor(bot: Bot): { provider: Provider; model: string }[] {
  const own = db.config.providers.filter((p) => p.id === bot.providerId);
  return [
    ...own.map((provider) => ({ provider, model: bot.model })),
    ...[...own, ...db.config.providers.filter((p) => p.id !== bot.providerId)].flatMap((provider) => (provider.models ?? []).map((model) => ({ provider, model }))),
  ];
}
const modelNames = (bot: Bot, max = 40) => {
  const all = [...new Set(modelsFor(bot).map((m) => m.model).filter(Boolean))];
  return all.slice(0, max).join(', ') + (all.length > max ? `, and ${all.length - max} more` : '');
};

/**
 * The model a skill asks for, as provider, model and effort. Skills name models the way Cursor does
 * ("claude-opus-5-5-xhigh-fast"), so besides an exact match this tries the name without vendor, "-fast"
 * and effort. An empty result means the starter's own model.
 */
export function resolveModel(bot: Bot, asked: string): Partial<Pick<Bot, 'providerId' | 'model' | 'effort'>> {
  const name = asked.trim();
  if (!name || ['inherit', 'auto', 'inherit-parent'].includes(name.toLowerCase())) return {};
  const all = modelsFor(bot);
  const norm = (m: string) => bareModel(m).toLowerCase().replace(/\./g, '-');
  const bare = norm(name);
  const slow = bare.replace(/-fast$/, '');
  const [, family, effort] = /^(.+)-(low|medium|high|xhigh|max)$/.exec(slow) ?? [];
  const hit = (m?: string) => all.find((x) => norm(x.model) === m);
  const same = all.find((x) => x.model === name) ?? hit(bare) ?? hit(slow);
  const found = same ?? hit(family);
  if (!found) throw new Error(`Model "${name}" is not available. Leave model out to use your own, or pick one of: ${modelNames(bot)}`);
  return { providerId: found.provider.id, model: found.model, ...(same ? {} : { effort: effort as Effort }) };
}

const task = (bot: Bot): Tool => ({
  beside: 'task',
  def: {
    name: 'task',
    description: `Start a subagent: another run of you with an empty conversation, for one self-contained piece of work. It shares your workspace and tools but cannot see this conversation, so put everything it needs in the prompt. The call returns its final reply and its id. Several task calls in one step run in parallel.
Subagent types: ${['generalPurpose (default)', ...agentsFor(bot).map((a) => `${a.plugin}:${a.name}: ${a.description}${a.background ? ' (runs in the background by default)' : ''}`)].map((x) => `\n- ${x}`).join('')}
Models: ${modelNames(bot)}. An effort can be added, e.g. "${bot.model}-high".`,
    parameters: obj(
      {
        description: str('What it does, in 3 to 5 words.'),
        prompt: str('The complete task.'),
        subagent_type: str('One of the types above. Leave out for a general-purpose subagent.'),
        model: str('Leave out to use your own model.'),
        readonly: { type: 'boolean', description: 'Give it no tools that change things.' },
        run_in_background: {
          type: 'boolean',
          description: 'Return at once and let it work on. Its answer is posted in this conversation when it is done, and you then get a new turn. A subagent cannot do this: its own task calls always wait.',
        },
        resume: str(
          'Id of a subagent you started in this conversation: sends it the prompt as its next message, instead of starting a new one. It still knows everything it did, and keeps its type, model and readonly. If it is still running, it sees the prompt at its next step and answers once for both.',
        ),
      },
      ['description', 'prompt'],
    ),
  },
  run: (a, ctx, started) => ctx.subagent(a, started),
});

/** The tools of the connectors in Settings, then of the teammate's plugins. */
function mcpTools(bot: Bot): Tool[] {
  const servers = new Set<string>();
  const taken = new Set<string>();
  const all: { name: string; plugin?: string; client?: McpClient }[] = [...mcpClients(), ...pluginServers(bot)];
  return all.flatMap(({ name: server, plugin, client }) => {
    const plain = !servers.has(cleanName(server));
    servers.add(cleanName(server));
    if (client?.status !== 'ready') return [];
    return client.tools.map((mt): Tool => ({
      risky: true,
      untrusted: true,
      mcp: { server, tool: mt.name, ...(plugin ? { plugin } : {}) },
      def: { name: toolName(taken, plain, server, mt.name, plugin), description: mt.description, parameters: mt.inputSchema ?? obj({}) },
      run: async (args, ctx): Promise<ToolOutput> => {
        const r = await client.call(mt.name, args, ctx.signal);
        const images = await saveImages(ctx.ws, 'mcp-images', r.images);
        return { text: clip(r.text) + (images.length ? `\n[images saved: ${images.join(', ')}]` : ''), images };
      },
    }));
  });
}

const isOn = (bot: Bot, needs: NonNullable<Tool['needs']>) => (needs === 'plugins' ? hasPlugins(bot) : !!current(bot).tools[needs]);

/** Whether the user has turned a tool off since `bot`, the teammate as its run knows it, was offered it. */
export const turnedOff = (bot: Bot, { needs, mcp }: Tool) => !!(needs && !isOn(bot, needs)) || !!(mcp?.plugin && !hasPlugins(bot, mcp.plugin));

export function toolsFor(bot: Bot, depth: number): Tool[] {
  const t: Tool[] = [remember, saveRoutine];
  const add = (needs: NonNullable<Tool['needs']>, list: () => Tool[]) => {
    if (isOn(bot, needs)) t.push(...list().map((x) => ({ ...x, needs })));
  };
  // A subagent may start subagents, and those may not.
  add('plugins', () => (depth < 2 ? [skill, task(bot)] : [skill]));
  add('teamMemory', () => [rememberForTeam]);
  add('shell', () => [shell]);
  add('files', () => fileTools);
  add('web', () => [webFetch]);
  add('browser', () => [browser]);
  if (depth === 0) t.push(startThread);
  // Only top-level runs may delegate, which rules out delegation cycles.
  if (depth === 0 && db.bots.length > 1) add('team', () => [askTeammate]);
  add('mcp', () => mcpTools(bot));
  return bot.policy === 'readonly' ? t.filter((x) => !x.risky) : t;
}
