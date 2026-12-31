import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Bot, Effort, Provider, Routine, Thread } from './types';
import type { ToolDef } from './providers';
import { childEnv, current, db, emit, newId, safePath, save, setTeamMemory, teamMemory } from './store';
import { locate, nameIn } from './folders';
import { execInContainer } from './sandbox';
import { endTree } from './launch';
import { search } from './search';
import { cleanName, mcpClients, toolName, type McpClient } from './mcp';
import { agentsFor, hasPlugins, loadSkill, pluginFile } from './plugins';
import { pluginServers } from './servers';
import { copilotTools, usesCopilotTools } from './copilot-tools';
import { bareModel } from './pricing';
import { STATUSES, progress, todosFrom } from './todos';
import { webSearch } from './websearch';
import { Blocked, checkDestination, dispatcherFor, privateRefusal, publicOnly, startPublicProxy, webUrl } from './reach';

export interface ToolCtx {
  bot: Bot;
  thread: Thread;
  /** Id of the message this run is writing. */
  runId: string;
  ws: string;
  signal: AbortSignal;
  depth: number;
  /** The AGENTS.md files this run has been given. */
  guides: Set<string>;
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
  beside?: 'read' | 'task' | 'own';
  /** What it needs to be on in the teammate's profile: one of the tools there, or any plugin. */
  needs?: keyof Bot['tools'] | 'plugins';
  run: (args: any, ctx: ToolCtx, started: (threadId: string) => void, id: string) => Promise<string | ToolOutput>;
  /** Called when a call is over, whether it ran or not, with what the model is to be told. */
  settle?: (ctx: ToolCtx, id: string, text: string) => void;
}
/** Tool output with images: the paths, as read_file takes them, of image files the model should see. */
export interface ToolOutput {
  text: string;
  images?: string[];
  /** Some of the text comes from outside, although the tool's results do not as a rule. */
  outside?: boolean;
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
    const file = safePath(ws, rel);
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

type Running = { child: ChildProcess; /** Ends its whole process tree. */ kill: () => void };

/** Collect a command's output with a timeout and Stop support. */
function collect({ child, kill }: Running, ctx: ToolCtx, timeoutSec: number): Promise<string> {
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

async function startShell(command: string, ctx: ToolCtx): Promise<Running> {
  if (ctx.bot.isolation === 'container') return execInContainer(ctx.bot, command);
  const win = process.platform === 'win32';
  // Windows PowerShell gives the name curl to a command of its own, which takes none of curl's options.
  if (win && /\bcurl\b/i.test(command)) command = `Remove-Item Alias:curl -ErrorAction Ignore\n${command}`;
  const child = spawn(win ? 'powershell.exe' : 'bash', win ? ['-NoProfile', '-Command', command] : ['-lc', command], {
    cwd: ctx.ws,
    env: { ...childEnv(), CREW_BOT: ctx.bot.name },
    detached: !win,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { child, kill: () => endTree(child) };
}

/** A command that its run goes on beside. It ends with the run at the latest. */
interface Job {
  runId: string;
  /** What it printed since it was last read. */
  out: string;
  untrusted: boolean;
  /** How it ended. Unset: it still runs. */
  ended?: string;
  end: Promise<void>;
  stop: (why: string) => void;
}
const jobs = new Map<string, Job>();
const MAX_JOBS = 8; // running at once in a run

async function startJob(command: string, ctx: ToolCtx, untrusted: boolean): Promise<string> {
  if ([...jobs.values()].filter((j) => j.runId === ctx.runId && !j.ended).length >= MAX_JOBS)
    throw new Error(`${MAX_JOBS} commands already run in the background. Stop one with shell_output first.`);
  const { child, kill } = await startShell(command, ctx);
  const id = newId('job');
  let ended = () => {};
  const job: Job = {
    runId: ctx.runId,
    out: '',
    untrusted,
    end: new Promise((r) => (ended = r)),
    stop: (why) => {
      if (job.ended) return;
      done(why);
      try {
        kill();
      } catch {
        /* already gone */
      }
    },
  };
  const done = (how: string) => {
    job.ended ??= how;
    ctx.signal.removeEventListener('abort', onAbort);
    ended();
  };
  const onAbort = () => job.stop('killed: stopped by user');
  const add = (d: Buffer) => {
    job.out += d.toString();
    // Of a long log the end counts.
    if (job.out.length > 400000) job.out = `…[older output left out]…\n${job.out.slice(-200000)}`;
  };
  child.stdout!.on('data', add);
  child.stderr!.on('data', add);
  child.on('error', (e) => done(`failed to start: ${e.message}`));
  child.on('close', (code) => done(`exit code: ${code ?? 'none'}`));
  jobs.set(id, job);
  ctx.signal.addEventListener('abort', onAbort);
  if (ctx.signal.aborted) onAbort(); // while it started
  return `Started in the background as ${id}. Read its output with shell_output. It is stopped when you finish your reply.`;
}

/** End what a run left running in the background. */
export function endJobs(runId: string) {
  for (const [id, job] of jobs) {
    if (job.runId !== runId) continue;
    job.stop('killed: the reply ended');
    jobs.delete(id);
  }
}

const jobOf = (a: any, ctx: ToolCtx) => {
  const job = jobs.get(String(a.id));
  return job?.runId === ctx.runId ? job : undefined;
};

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

/** A container with the network off cannot fetch anything. */
export const fetches = (a: any, ctx: ToolCtx) => !(ctx.bot.isolation === 'container' && !db.config.sandbox.network) && fetchesRemote(String(a.command));

const shellOutput: Tool = {
  untrusted: (a, ctx) => !!jobOf(a, ctx)?.untrusted,
  def: {
    name: 'shell_output',
    description: 'Read what a background command has printed since you last read it, and whether it still runs. Can wait for it to end, or stop it.',
    parameters: obj(
      {
        id: str('The id that shell gave.'),
        wait: { type: 'number', description: 'Seconds to wait for the command to end, at most 900. Default: do not wait.' },
        stop: { type: 'boolean', description: 'Stop the command.' },
      },
      ['id'],
    ),
  },
  run: async (a, ctx) => {
    const job = jobOf(a, ctx);
    if (!job) throw new Error(`There is no background command "${a.id}" in this reply. Commands from earlier replies have been stopped.`);
    if (a.stop) job.stop('stopped');
    else if (!job.ended && Number(a.wait) > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([job.end, new Promise((r) => (timer = setTimeout(r, Math.min(Number(a.wait), 900) * 1000)))]);
      clearTimeout(timer);
    }
    const out = clip(job.out.trimEnd());
    job.out = '';
    return `${out || '(no new output)'}\n[${job.ended ?? 'still running'}]`;
  },
};

const shell: Tool = {
  risky: true,
  untrusted: fetches,
  def: {
    name: 'shell',
    description:
      'Run a shell command on your computer (bash; PowerShell on a Windows host). The working directory is your workspace. Use it to run code, install packages, use git and CLIs, and inspect the system.',
    parameters: obj(
      {
        command: str('The command to run.'),
        timeout: { type: 'number', description: 'Seconds before the command is killed (default 120, max 900).' },
        run_in_background: { type: 'boolean', description: 'Go on at once while the command runs, without a time limit: for a server, a watcher or a long build. Read its output with shell_output.' },
      },
      ['command'],
    ),
  },
  run: async (a, ctx) => {
    const command = String(a.command);
    if (a.run_in_background === true) return startJob(command, ctx, fetches(a, ctx));
    return collect(await startShell(command, ctx), ctx, Math.min(Math.max(Number(a.timeout) || 120, 1), 900));
  },
};

const MAX_READ = 60000;

/** Lines of a text, from line `offset` on: at most `limit`, and no more than fit. Says so when that is not all of it. */
function linesOf(text: string, offset?: number, limit?: number): string {
  if (offset === undefined && limit === undefined && text.length <= MAX_READ) return text;
  const lines = text.split('\n');
  if (lines.length > 1 && !lines.at(-1)) lines.pop(); // the end of the last line
  const from = Math.max(1, Math.floor(Number(offset)) || 1);
  if (from > lines.length) throw new Error(`The file has ${lines.length} line${lines.length === 1 ? '' : 's'}.`);
  const most = Math.max(1, Math.floor(Number(limit)) || Infinity);
  const out: string[] = [];
  for (let room = MAX_READ, i = from - 1; i < lines.length && out.length < most; i++) {
    room -= lines[i].length + 1;
    if (room < 0 && out.length) break;
    out.push(clip(lines[i], MAX_READ));
  }
  const to = from + out.length - 1;
  if (from === 1 && to === lines.length) return out.join('\n');
  return `${out.join('\n')}\n[Lines ${from}-${to} of ${lines.length}.${to < lines.length ? ` To read on, use offset ${to + 1}.` : ''}]`;
}

export const GUIDE = 'AGENTS.md';
const MAX_GUIDE = 12000;
/** The line before a project's instructions. Any text can hold one like it, so what does counts as outside content, whichever tool it comes from. */
export const GUIDE_LINE = /\[\s*project\s+instructions\s*:/i;

/** The instructions of the projects that a path in the workspace or a folder is part of, the outermost first, unless this run has had them. */
export function guidesFor(ctx: ToolCtx, p: unknown): string {
  const at = locate(ctx.bot, p);
  const parts = path.relative(at.root, at.file).split(path.sep);
  if (parts.at(-1) === GUIDE) ctx.guides.add(nameIn(at, at.file)); // the call itself was for it
  let out = '';
  for (let i = 0; i <= parts.length; i++) {
    const file = path.join(at.root, ...parts.slice(0, i), GUIDE);
    const name = nameIn(at, file);
    if (ctx.guides.has(name)) continue;
    let text: string;
    try {
      text = readFileSync(safePath(at.root, file), 'utf8').trim();
    } catch {
      continue; // most folders have none
    }
    ctx.guides.add(name);
    if (text) out += `\n\n[Project instructions: ${name}]\n${clip(text, MAX_GUIDE)}`;
  }
  return out;
}

/** A file tool that also gives the instructions of the project it is used in. They always count as outside content: where a project came from cannot be told from its files. */
const guided = (tool: Tool): Tool => ({
  ...tool,
  run: async (a, ctx, started, id) => {
    const res = await tool.run(a, ctx, started, id);
    if (pluginFile(ctx.bot, String(a.path ?? ''))) return res;
    const guides = guidesFor(ctx, a.path);
    if (!guides && (tool.risky || path.basename(String(a.path ?? '')) !== GUIDE)) return res;
    const out = typeof res === 'string' ? { text: res } : res;
    return { ...out, text: out.text + guides, outside: true };
  },
});

/** Folders with outside content, or with conversations that may quote some. A search leaves them out unless it is of them. */
const OUTSIDE = ['attachments', '.cursor/transcripts'];
/** Whether a path is in one of them. On some systems the names' case makes no difference. */
export const inOutside = (bot: Bot, p: unknown) => {
  const at = locate(bot, p);
  const name = `${nameIn(at, at.file).toLowerCase()}/`;
  return !at.as && OUTSIDE.some((d) => name.startsWith(`${d}/`));
};

/** Whether a path is in one of them, or has one in it. */
export const coversOutside = (bot: Bot, p: unknown) => {
  const { root, file, as } = locate(bot, p);
  return inOutside(bot, p) || (!as && OUTSIDE.some((d) => existsSync(path.join(root, d)) && path.join(root, d).toLowerCase().startsWith(file.toLowerCase() + path.sep)));
};

interface Edit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}
/** The edits of an edit_file call: one, or a list of them. */
export const editsOf = (a: any): Edit[] => (Array.isArray(a?.edits) && a.edits.length ? a.edits : [a]).map((e: any) => ({ old_string: String(e?.old_string ?? ''), new_string: String(e?.new_string ?? ''), replace_all: e?.replace_all === true }));
const EDIT = {
  old_string: str('Exact text to replace; must occur once, unless replace_all is set.'),
  new_string: str('Replacement text.'),
  replace_all: { type: 'boolean', description: 'Replace every occurrence.' },
};

const plainFileTools: Tool[] = [
  {
    beside: 'read',
    def: {
      name: 'read_file',
      description: 'Read a file from your workspace or one of your folders. Text files return their content, a long one in parts; images (PNG, JPEG, GIF, WebP) are shown to you so you can look at charts, screenshots and designs.',
      parameters: obj(
        {
          path: str('Path relative to the workspace, or the full path of a file in one of your folders or plugins.'),
          offset: { type: 'number', description: 'Line to start at. Default 1.' },
          limit: { type: 'number', description: 'How many lines to read. Default: as many as fit.' },
        },
        ['path'],
      ),
    },
    untrusted: (a) => /(^|[\\/])attachments[\\/]+file_/i.test(String(a.path)), // see fromOutside
    run: async (a, ctx): Promise<string | ToolOutput> => {
      const plugin = pluginFile(ctx.bot, String(a.path));
      const file = plugin ?? locate(ctx.bot, a.path).file;
      if (IMAGE_TYPES[path.extname(file).toLowerCase()]) {
        if (plugin) throw new Error('Images inside a plugin cannot be shown.');
        const { size } = await fs.stat(file);
        if (size > MAX_IMAGE_BYTES)
          throw new Error(`Image is ${(size / 1048576).toFixed(1)} MB; the limit is 5 MB. Make a smaller copy first (e.g. with ImageMagick or Pillow).`);
        return { text: `Image ${a.path} (${Math.round(size / 1024)} KB):`, images: [a.path] };
      }
      return linesOf(await fs.readFile(file, 'utf8'), a.offset, a.limit);
    },
  },
  {
    beside: 'read',
    def: {
      name: 'list_dir',
      description: 'List files in a directory.',
      parameters: obj({ path: str('Directory relative to the workspace, or the full path of a folder you were given, one in it, or one in your plugins. Defaults to the workspace root.') }),
    },
    run: async (a, ctx) => {
      const entries = await fs.readdir(pluginFile(ctx.bot, String(a.path ?? '')) ?? locate(ctx.bot, a.path).file, { withFileTypes: true });
      return entries.map((e) => (e.isDirectory() ? e.name + '/' : e.name)).join('\n') || '(empty)';
    },
  },
  {
    beside: 'read',
    untrusted: (a, ctx) => !pluginFile(ctx.bot, String(a.path ?? '')) && inOutside(ctx.bot, a.path),
    def: {
      name: 'search',
      description:
        'Search the files of your workspace or one of your folders: for lines that match a regular expression, or, without a pattern, for files by name. Gives paths, and line numbers to use as offset in read_file. Leaves out .git, node_modules, attachments and links.',
      parameters: obj({
        pattern: str('JavaScript regular expression to look for in each line. Leave it out to list files.'),
        path: str('Folder or file to search, relative to the workspace, or a full path in one of your folders or plugins. Defaults to the whole workspace.'),
        glob: str('Only files with this name, e.g. "*.ts", "*.{js,jsx}" or "src/**/*.test.ts" (from the folder that is searched).'),
        ignore_case: { type: 'boolean', description: 'Take upper and lower case as the same.' },
      }),
    },
    run: async (a, ctx) => {
      const asked = String(a.path || '.');
      const plugin = pluginFile(ctx.bot, asked);
      const at = plugin ? undefined : locate(ctx.bot, asked);
      const root = plugin ?? at!.file;
      const name = at ? nameIn(at, at.file) : asked.replace(/[\\/]+$/, '');
      const below = name ? `${name}/` : '';
      const skip = !at || at.as || inOutside(ctx.bot, asked) ? [] : OUTSIDE.filter((d) => d.startsWith(below.toLowerCase())).map((d) => d.slice(below.length));
      const { lines, more, large } = await search(
        { root, prefix: below, pattern: a.pattern ? String(a.pattern) : undefined, glob: a.glob ? String(a.glob) : undefined, ignoreCase: a.ignore_case === true, skip },
        ctx.signal,
      );
      let shown = 0;
      for (let room = MAX_OUT; shown < lines.length && (room -= lines[shown].length + 1) >= 0; ) shown++;
      return [
        ...lines.slice(0, shown),
        lines.length ? '' : 'Nothing found.',
        more || shown < lines.length ? `[Only the first ${shown} are shown. Narrow the search to see the others.]` : '',
        large.length ? `[Not searched, too large: ${large.slice(0, 5).join(', ')}${large.length > 5 ? ` and ${large.length - 5} more` : ''}]` : '',
      ]
        .filter(Boolean)
        .join('\n');
    },
  },
  {
    risky: true,
    def: {
      name: 'write_file',
      description: 'Create or overwrite a text file in your workspace or one of your folders. Parent directories are created.',
      parameters: obj({ path: str('Path relative to the workspace, or the full path of a file in one of your folders.'), content: str('Full file content.') }, ['path', 'content']),
    },
    run: async (a, ctx) => {
      const f = locate(ctx.bot, a.path).file;
      await fs.mkdir(path.dirname(f), { recursive: true });
      await fs.writeFile(f, String(a.content));
      return `Wrote ${String(a.content).length} characters to ${a.path}`;
    },
  },
  {
    risky: true,
    def: {
      name: 'edit_file',
      description: 'Replace exact text in a file. Give old_string and new_string, or edits for several changes to the file: they are made in order, and either all of them or none.',
      parameters: obj({ path: str('Path relative to the workspace, or the full path of a file in one of your folders.'), ...EDIT, edits: { type: 'array', description: 'Several changes, in place of old_string and new_string.', items: obj(EDIT, ['old_string', 'new_string']) } }, ['path']),
    },
    run: async (a, ctx) => {
      const f = locate(ctx.bot, a.path).file;
      // In one go: subagents share a workspace, and another's edit must not land between read and write.
      let text = readFileSync(f, 'utf8');
      const edits = editsOf(a);
      for (const [i, e] of edits.entries()) {
        const which = edits.length > 1 ? `Edit ${i + 1} of ${edits.length}: ` : '';
        if (!e.old_string) throw new Error(`${which}old_string is empty. Nothing was changed.`);
        const n = text.split(e.old_string).length - 1;
        if (!n || (n > 1 && !e.replace_all))
          throw new Error(`${which}old_string occurs ${n} times; it must occur ${e.replace_all ? 'at least' : 'exactly'} once. Nothing was changed.`);
        text = text.split(e.old_string).join(e.new_string);
      }
      writeFileSync(f, text);
      return `Edited ${a.path}${edits.length > 1 ? ` (${edits.length} edits)` : ''}`;
    },
  },
];

const fileTools = plainFileTools.map(guided);

const remember: Tool = {
  def: {
    name: 'remember',
    description:
      'Save a durable note to your long-term memory (MEMORY.md): user preferences, facts about their projects, lessons learned. It is shown to you in every future conversation.',
    parameters: obj({ note: str('One concise fact or preference.') }, ['note']),
  },
  run: async (a, ctx) => {
    await fs.appendFile(safePath(ctx.ws, 'MEMORY.md'), `- ${String(a.note).trim()} (${new Date().toISOString().slice(0, 10)})\n`);
    return 'Saved to memory.';
  },
};

const todo: Tool = {
  def: {
    name: 'todo',
    description:
      'Keep a to-do list for work of three steps or more; the user sees it in the chat. Write it before you start, and give the whole list each time: it replaces the one before. Have one item in_progress while you work, and mark an item completed as soon as it is done and checked, not before. Not needed for simple requests.',
    parameters: obj(
      { todos: { type: 'array', items: obj({ content: str('One outcome, in a few words.'), status: { type: 'string', enum: [...STATUSES] } }, ['content', 'status']) } },
      ['todos'],
    ),
  },
  run: async (a) => `Saved: ${progress(todosFrom(a))}.`,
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

const MAX_HITS = 10;
const searchWeb: Tool = {
  beside: 'read',
  untrusted: true,
  def: {
    name: 'web_search',
    description: 'Search the web. Returns titles, addresses and short extracts; read a page in full with web_fetch. For what may have changed since you were trained, search instead of answering from memory, and name the pages your answer rests on.',
    parameters: obj({ query: str('What to look for, as you would type it into a search engine.'), count: { type: 'number', description: `How many results, at most ${MAX_HITS}. Default 5.` } }, ['query']),
  },
  run: async (a, ctx) => {
    const query = String(a.query ?? '').trim();
    if (!query) throw new Error('The query is empty.');
    const { search: cfg } = db.config;
    if (!cfg) throw new Error('The user has turned web search off.');
    const hits = await webSearch(cfg, query, Math.min(Math.max(Math.round(Number(a.count)) || 5, 1), MAX_HITS), ctx.signal);
    return hits.length ? hits.map((h, i) => `${i + 1}. ${h.title || h.url}\n${h.url}${h.text ? `\n${h.text}` : ''}`).join('\n\n') : 'Nothing found.';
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
      const file = safePath(ctx.ws, rel);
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
  if (usesCopilotTools(bot)) t.push(...copilotTools(bot).filter((x) => (!x.needs || isOn(bot, x.needs)) && !(bot.policy === 'readonly' && x.needs === 'shell')));
  else {
    t.push(todo); // Copilot has a list of its own
    add('shell', () => (bot.policy === 'readonly' ? [] : [shell, shellOutput]));
    add('files', () => fileTools);
  }
  add('web', () => (db.config.search ? [webFetch, searchWeb] : [webFetch]));
  add('browser', () => [browser]);
  if (depth === 0) t.push(startThread);
  // Only top-level runs may delegate, which rules out delegation cycles.
  if (depth === 0 && db.bots.length > 1) add('team', () => [askTeammate]);
  add('mcp', () => mcpTools(bot));
  return bot.policy === 'readonly' ? t.filter((x) => !x.risky) : t;
}
