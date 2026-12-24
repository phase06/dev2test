// Plugin hooks: a plugin's own commands, run at points of a teammate's work, in Cursor's and Claude Code's
// formats. Only this file knows those formats: callers pass Crew's values to `fire` and act on the Verdict.
// Hooks run where the teammate's shell does, and only once the user let that plugin's hooks run.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Bot, Message, Thread } from './types';
import { HOME, childEnv, db, emit, mayQuoteOutside, messages, newId, safePath, wsDir } from './store';
import { execInContainer } from './sandbox';
import { PLUGINS_DIR, asSeen, hooksFor, pluginFile } from './plugins';

/** The version of Cursor whose hooks documentation this follows, for scripts that check it. */
const CURSOR_VERSION = '1.7.2';
const DEFAULT_TIMEOUT = 60; // seconds
const MAX_TIMEOUT = 600;
const LOOP_LIMIT = 5;
const MAX_CONTEXT = 10000; // characters a hook may add to what the model sees
const TRANSCRIPTS = '.cursor/transcripts';

type Style = 'cursor' | 'claude';
export interface Hook {
  plugin: string;
  /** The plugin's title. */
  title: string;
  event: HookEvent;
  /** Whose format it is written for: decides what it is sent. */
  style: Style;
  command: string;
  matcher?: string;
  /** Seconds. */
  timeout: number;
  /** Follow-ups in a row it may cause; null for no limit. */
  loopLimit: number | null;
  failClosed: boolean;
}

/** What the hooks of one event decided together. */
export interface Verdict {
  permission: 'allow' | 'ask' | 'deny';
  /** Why, for the model. */
  reason: string;
  /** Why, for the user. */
  note: string;
  /** The call's input as the hooks replaced it. */
  args?: any;
  /** Text to add to what the model sees. */
  context?: string;
  env?: Record<string, string>;
  /** What the teammate should go on with. */
  followup?: { plugin: string; title: string; text: string };
}

/** The run a hook fires in. */
export interface HookRun {
  bot: Bot;
  thread: Thread;
  runId: string;
  signal: AbortSignal;
}

export interface ToolCall {
  id: string;
  name: string;
  args: any;
  mcp?: { server: string; tool: string };
}
interface Subagent {
  id: string;
  /** "plugin:name"; unset for general purpose. */
  type?: string;
  task: string;
  description: string;
  model: string;
}
interface Ended {
  status: 'done' | 'error' | 'stopped';
  text: string;
  /** Follow-ups from hooks since somebody last asked for something. */
  loops: number;
}
interface EventData {
  sessionStart: object;
  beforeSubmitPrompt: { prompt: string };
  preToolUse: ToolCall;
  postToolUse: ToolCall & { result: string; ms: number };
  postToolUseFailure: ToolCall & { result: string; ms: number; denied: boolean };
  subagentStart: Subagent;
  subagentStop: Subagent & Ended & { ms: number; messages: number; calls: number };
  beforeShellExecution: ToolCall;
  afterShellExecution: ToolCall & { result: string; ms: number };
  beforeMCPExecution: ToolCall;
  afterMCPExecution: ToolCall & { result: string; ms: number };
  beforeReadFile: ToolCall;
  afterFileEdit: ToolCall & { result: string; ms: number };
  afterAgentResponse: { text: string };
  preCompact: { tokens: number; limit: number; messages: number; folding: number; first: boolean };
  stop: Ended;
}
export type HookEvent = keyof EventData;

// ---------- names and shapes ----------

interface ToolNames {
  cursor: string;
  /** The first is current; a matcher may use the others. */
  claude: string[];
  /** Hooks' names for arguments that Crew calls something else. */
  keys?: Record<string, string>;
  before?: 'beforeShellExecution' | 'beforeReadFile';
  after?: 'afterShellExecution' | 'afterFileEdit';
}
/** Crew's tools as hooks know them. Any other keeps Crew's name. */
const TOOLS: Record<string, ToolNames | undefined> = {
  shell: { cursor: 'Shell', claude: ['Bash'], before: 'beforeShellExecution', after: 'afterShellExecution' },
  read_file: { cursor: 'Read', claude: ['Read'], keys: { path: 'file_path' }, before: 'beforeReadFile' },
  list_dir: { cursor: 'LS', claude: ['LS'] },
  write_file: { cursor: 'Write', claude: ['Write'], keys: { path: 'file_path' }, after: 'afterFileEdit' },
  edit_file: { cursor: 'Write', claude: ['Edit'], keys: { path: 'file_path' }, after: 'afterFileEdit' },
  web_fetch: { cursor: 'WebFetch', claude: ['WebFetch'] },
  skill: { cursor: 'Skill', claude: ['Skill'], keys: { name: 'skill' } },
  task: { cursor: 'Task', claude: ['Agent', 'Task'] },
};

/** A tool's names in a format: its own first, then others a plain matcher may use. */
const toolNames = (c: ToolCall, style: Style) => {
  const cursor = c.mcp ? `MCP:${c.mcp.tool}` : (TOOLS[c.name]?.cursor ?? c.name);
  return style === 'cursor' ? [cursor] : [...(TOOLS[c.name]?.claude ?? [c.name]), cursor];
};
const agentNames = (type: string | undefined, style: Style) => {
  if (!type) return style === 'cursor' ? ['generalPurpose'] : ['general-purpose', 'generalPurpose'];
  const bare = type.replace(/^.*:/, '');
  return style === 'cursor' ? [bare] : [type, bare];
};

/** Paths as the teammate's own computer has them, with "/". */
function place(bot: Bot) {
  const container = bot.isolation === 'container';
  const lib = container ? path.posix : path;
  const slash = (p: string) => (container ? p : p.split(path.sep).join('/'));
  const ws = container ? '/workspace' : slash(wsDir(bot.id));
  return {
    ws,
    plugin: (name: string) => slash(asSeen(bot, name)),
    full: (p: unknown) => slash(lib.resolve(ws, String(p))),
    /** Back to a path the file tools take: relative when it is in the workspace. */
    short: (p: unknown) => {
      const rel = lib.relative(ws, lib.resolve(ws, String(p)));
      return rel === '..' || rel.startsWith(`..${lib.sep}`) || lib.isAbsolute(rel) ? String(p) : slash(rel) || '.';
    },
  };
}
type Place = ReturnType<typeof place>;

function toolInput(c: ToolCall, at: Place, style: Style): any {
  if (c.mcp) return c.args;
  const { keys } = TOOLS[c.name] ?? {};
  const out = Object.entries(c.args ?? {}).map(([k, v]) => [keys?.[k] ?? k, k === 'path' ? at.full(v) : c.name === 'shell' && k === 'timeout' ? Number(v) * 1000 : v]);
  return { ...Object.fromEntries(out), ...(c.name === 'shell' && style === 'cursor' ? { working_directory: at.ws } : {}) };
}
function toolArgs(c: ToolCall, input: any, at: Place): any {
  if (c.mcp) return input;
  const back = Object.fromEntries(Object.entries(TOOLS[c.name]?.keys ?? {}).map(([crew, theirs]) => [theirs, crew]));
  const { working_directory: _, ...rest } = input;
  return Object.fromEntries(
    Object.entries(c.name === 'shell' ? rest : input).map(([theirs, v]) => {
      const k = back[theirs] ?? theirs;
      return [k, k === 'path' ? at.short(v) : c.name === 'shell' && k === 'timeout' ? Number(v) / 1000 : v];
    }),
  );
}

const shellOutput = (result: string) => {
  const [, stdout, code] = /^([\s\S]*?)\n?\[exit code: (\d+|none)\]$/.exec(result) ?? [, result];
  return { stdout, exitCode: code === undefined || code === 'none' ? null : Number(code) };
};
const toolOf = (c: ToolCall, at: Place, style: Style) => ({ tool_name: toolNames(c, style)[0], tool_input: toolInput(c, at, style), tool_use_id: c.id, ...(style === 'cursor' ? { cwd: at.ws } : {}) });
const mcpOf = (c: ToolCall) => ({ tool_name: c.mcp?.tool, tool_input: JSON.stringify(c.args), mcp_server_name: c.mcp?.server });
const STATUS = { done: 'completed', error: 'error', stopped: 'aborted' };

interface At extends Place {
  style: Style;
  run: HookRun;
  /** Write a conversation's transcript, and return its path; null when that failed. */
  transcript: (t: Thread) => string | null;
}
interface EventSpec<D> {
  /** Claude Code's name for it. Unset: it has no such event. */
  claude?: string;
  /** What a matcher is tested against: the format's own name first. Unset, or undefined: a matcher has no effect. */
  match?: (d: D, style: Style) => string[] | undefined;
  /** What a hook can stop. An unreadable answer about a call stops it. */
  blocks?: 'call' | 'prompt';
  /** Cases in which Claude Code has this event. Unset: all. */
  claudeWhen?: (d: D) => boolean;
  /** What the hook is sent besides the common fields. */
  input: (d: D, at: At) => object | Promise<object>;
}
const always = (cursor: string) => (_: unknown, style: Style) => (style === 'cursor' ? [cursor] : undefined);

const EVENTS: { [E in HookEvent]: EventSpec<EventData[E]> } = {
  sessionStart: {
    claude: 'SessionStart',
    match: (_, style) => (style === 'claude' ? ['startup'] : undefined),
    input: (_, { style, run }) => (style === 'cursor' ? { session_id: run.thread.id, is_background_agent: false, composer_mode: 'agent' } : { source: 'startup', model: run.bot.model }),
  },
  beforeSubmitPrompt: {
    claude: 'UserPromptSubmit',
    match: always('UserPromptSubmit'),
    blocks: 'prompt',
    input: (d, { style }) => ({ prompt: d.prompt, ...(style === 'cursor' ? { attachments: [] } : {}) }),
  },
  preToolUse: { claude: 'PreToolUse', match: toolNames, blocks: 'call', input: (d, at) => toolOf(d, at, at.style) },
  postToolUse: {
    claude: 'PostToolUse',
    match: toolNames,
    input: (d, at) => {
      const { stdout, exitCode } = shellOutput(d.result);
      const shell = d.name === 'shell';
      return at.style === 'cursor'
        ? { ...toolOf(d, at, 'cursor'), tool_output: JSON.stringify(shell ? { exitCode, stdout } : { output: d.result }), duration: d.ms }
        : { ...toolOf(d, at, 'claude'), tool_response: shell ? { stdout, stderr: '', interrupted: false } : d.result, duration_ms: d.ms };
    },
  },
  postToolUseFailure: {
    claude: 'PostToolUseFailure',
    match: toolNames,
    claudeWhen: (d) => !d.denied,
    input: (d, at) =>
      at.style === 'cursor'
        ? { ...toolOf(d, at, 'cursor'), error_message: d.result, failure_type: d.denied ? 'permission_denied' : 'error', duration: d.ms, is_interrupt: false }
        : { ...toolOf(d, at, 'claude'), error: d.result, is_interrupt: false, duration_ms: d.ms },
  },
  subagentStart: {
    claude: 'SubagentStart',
    match: (d, style) => agentNames(d.type, style),
    blocks: 'call',
    input: (d, { style, run }) => {
      const [type] = agentNames(d.type, style);
      return style === 'cursor'
        ? { subagent_id: d.id, subagent_type: type, task: d.task, description: d.description, parent_conversation_id: run.thread.id, subagent_model: d.model, is_parallel_worker: false }
        : { agent_id: d.id, agent_type: type };
    },
  },
  subagentStop: {
    claude: 'SubagentStop',
    match: (d, style) => agentNames(d.type, style),
    claudeWhen: (d) => d.status === 'done',
    input: (d, { style, run, transcript }) => {
      const [type] = agentNames(d.type, style);
      const file = transcript(run.thread);
      return style === 'cursor'
        ? {
            subagent_id: d.id, subagent_type: type, status: STATUS[d.status], task: d.task, description: d.description, summary: d.text,
            duration_ms: d.ms, message_count: d.messages, tool_call_count: d.calls, loop_count: d.loops, agent_transcript_path: file,
          }
        : { stop_hook_active: d.loops > 0, agent_id: d.id, agent_type: type, agent_transcript_path: file, last_assistant_message: d.text };
    },
  },
  beforeShellExecution: { match: (d) => [String(d.args?.command)], blocks: 'call', input: (d, at) => ({ command: String(d.args?.command), cwd: at.ws, sandbox: at.run.bot.isolation === 'container' }) },
  afterShellExecution: {
    match: (d) => [String(d.args?.command)],
    input: (d, at) => ({ command: String(d.args?.command), output: shellOutput(d.result).stdout, duration: d.ms, cwd: at.ws, sandbox: at.run.bot.isolation === 'container' }),
  },
  beforeMCPExecution: { match: toolNames, blocks: 'call', input: mcpOf },
  afterMCPExecution: { match: toolNames, input: (d) => ({ ...mcpOf(d), result_json: JSON.stringify({ content: [{ type: 'text', text: d.result }] }), duration: d.ms }) },
  beforeReadFile: {
    match: always('Read'),
    blocks: 'call',
    input: async (d, at) => ({ file_path: at.full(d.args?.path), content: await fileText(at.run.bot, String(d.args?.path)), attachments: [] }),
  },
  afterFileEdit: {
    match: always('Write'),
    input: ({ args }, at) => ({ file_path: at.full(args.path), edits: [{ old_string: String(args.old_string ?? ''), new_string: String(args.new_string ?? args.content ?? '') }] }),
  },
  afterAgentResponse: { match: always('AgentResponse'), input: (d) => d },
  preCompact: {
    claude: 'PreCompact',
    match: () => ['auto'],
    input: (d, { style }) => ({
      trigger: 'auto',
      ...(style === 'cursor'
        ? { context_usage_percent: Math.round((d.tokens / d.limit) * 100), context_tokens: d.tokens, context_window_size: d.limit, message_count: d.messages, messages_to_compact: d.folding, is_first_compaction: d.first }
        : { custom_instructions: '' }),
    }),
  },
  stop: {
    claude: 'Stop',
    match: always('Stop'),
    claudeWhen: (d) => d.status === 'done',
    input: (d, { style }) => (style === 'cursor' ? { status: STATUS[d.status], loop_count: d.loops } : { stop_hook_active: d.loops > 0, last_assistant_message: d.text }),
  },
};

/** A file as read_file would find it; '' when it cannot be read or is not text. */
async function fileText(bot: Bot, p: string): Promise<string> {
  try {
    const file = pluginFile(bot, p) ?? safePath(wsDir(bot.id), p);
    const data = (await fsp.stat(file)).isFile() ? await fsp.readFile(file) : Buffer.alloc(0);
    return data.includes(0) ? '' : data.toString();
  } catch {
    return '';
  }
}

// ---------- hooks.json ----------

/** Read a hooks file, or the same thing written in a manifest. What Crew cannot run goes in `ignored`. */
export function parseHooks(config: any, plugin: string, title: string): { hooks: Hook[]; ignored: string[] } {
  const hooks: Hook[] = [];
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(Object(config?.hooks ?? config)))
    for (const group of [value].flat() as any[]) {
      if (!group || typeof group !== 'object') continue;
      const event = (Object.keys(EVENTS) as HookEvent[]).find((e) => e === key || EVENTS[e].claude === key);
      for (const h of (Array.isArray(group.hooks) ? group.hooks : [group]).map(Object)) {
        const matcher = group.matcher ?? h.matcher;
        const extra = ['if', 'args'].find((k) => h[k] !== undefined);
        const why = !event
          ? ''
          : (h.type ?? 'command') !== 'command'
            ? ` of type ${h.type}`
            : typeof h.command !== 'string' || !h.command.trim()
              ? ' without a command'
              : extra
                ? ` with "${extra}"`
                : !validMatcher(matcher)
                  ? ' with an invalid matcher'
                  : undefined;
        if (!event || why !== undefined) {
          ignored.push(`${key} hook${why}`);
          continue;
        }
        const style = key === event ? 'cursor' : 'claude';
        const loop = h.loop_limit;
        hooks.push({
          plugin, title, event, style,
          command: h.command.trim(),
          ...(matcher ? { matcher } : {}),
          timeout: h.timeout > 0 ? Math.min(Number(h.timeout), MAX_TIMEOUT) : DEFAULT_TIMEOUT,
          loopLimit: loop === null || (typeof loop === 'number' && loop >= 0) ? loop : style === 'claude' ? null : LOOP_LIMIT,
          failClosed: h.failClosed === true || h.onFailure === 'block',
        });
      }
    }
  return { hooks, ignored };
}

function validMatcher(m: unknown) {
  try {
    return m == null || m === '*' || (typeof m === 'string' && !!new RegExp(m));
  } catch {
    return false;
  }
}

function applies(h: Hook, names?: string[]) {
  if (!names || !h.matcher || h.matcher === '*') return true;
  // Claude Code reads a plain list as exact names, and anything else as a regular expression.
  if (h.style === 'claude' && /^[\w\s,|-]+$/.test(h.matcher)) return h.matcher.split(/[|,]/).some((m) => names.includes(m.trim()));
  return new RegExp(h.matcher).test(names[0]);
}

// ---------- transcripts ----------

/** Hash of each transcript as last written, by file: written again only when the conversation changed. */
const written = new Map<string, string>();

/**
 * The conversation as Cursor writes it, for hooks and the skills that work with them. Tool results are left
 * out, and so is what may quote outside content: another conversation that read it here would take it as trusted.
 */
function writeTranscript(bot: Bot, thread: Thread, at: Place): string | null {
  if (!db.threads.includes(thread)) return null; // deleted meanwhile
  const lines = messages(thread.id).flatMap((m) => {
    if (m.blocked !== undefined) return [];
    const quotes = mayQuoteOutside(thread, m);
    const mine = m.author.type === 'bot' && m.author.id === bot.id;
    const from = m.author.type === 'user' || mine ? '' : `[${m.author.name}]: `;
    const content = m.parts.flatMap((p): object[] => {
      if (p.type === 'text') return [{ type: 'text', text: quotes ? '[Left out: it may quote content from outside.]' : from + p.text }];
      if (p.type !== 'tool' || !mine) return [];
      const call = { id: p.id, name: p.name, args: parseObject(p.args) ?? {} };
      return [{ type: 'tool_use', name: toolNames(call, 'cursor')[0], input: quotes ? {} : toolInput(call, at, 'cursor') }];
    });
    return content.length ? [`${JSON.stringify({ role: mine ? 'assistant' : 'user', message: { content } })}\n`] : [];
  });
  const body = lines.join('');
  const hash = crypto.createHash('sha1').update(body).digest('hex');
  let tmp = '';
  try {
    const dir = safePath(wsDir(bot.id), TRANSCRIPTS);
    const file = path.join(dir, `${thread.id}.jsonl`);
    if (written.get(file) !== hash || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      fs.mkdirSync(dir, { recursive: true });
      // A new file moved into place: whatever the teammate put at that name is replaced, never followed.
      tmp = `${file}.${newId('tmp')}`;
      fs.writeFileSync(tmp, body, { flag: 'wx' });
      fs.renameSync(tmp, file);
      written.set(file, hash);
    }
    return `${at.ws}/${TRANSCRIPTS}/${thread.id}.jsonl`;
  } catch {
    if (tmp) fs.rmSync(tmp, { force: true });
    return null;
  }
}

/** Delete a conversation's transcripts, also from the workspaces of teammates that have left it. */
export function dropTranscripts(threadId: string) {
  const all = path.join(HOME, 'workspaces');
  for (const ws of fs.readdirSync(all))
    try {
      const file = path.join(safePath(path.join(all, ws), TRANSCRIPTS), `${threadId}.jsonl`);
      fs.rmSync(file, { force: true });
      written.delete(file);
    } catch {
      /* leads out of the workspace, so Crew did not write it */
    }
}

function parseObject(text: string): any {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// ---------- running one ----------

interface Ran {
  code: number | null;
  out: string;
  err: string;
  /** Why it did not run to its end. */
  failure?: string;
}
interface Proc {
  child: ChildProcess;
  /** End its whole process tree. `out` is what it has printed so far. */
  kill: (out: string) => void;
  /** Its first line of output is its process group, not the hook's. */
  group?: boolean;
}

let bashP: Promise<string | undefined> | undefined;
/** The bash that comes with Git for Windows. The one on the PATH can be WSL's, which has other paths and programs. */
const gitBash = () =>
  (bashP ??= new Promise((resolve) =>
    execFile('git', ['--exec-path'], { windowsHide: true, env: childEnv() }, (err, out) => {
      let found: string | undefined;
      if (!err) for (let d = path.resolve(out.trim()); !found && d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, 'bin', 'bash.exe'))) found = path.join(d, 'bin', 'bash.exe');
      resolve(found);
    }),
  ));

const POWERSHELL_FILE = /^("[^"]+|'[^']+|[^\s"']+)\.(ps1|bat|cmd)(?=["'\s]|$)/i;

async function start(hook: Hook, bot: Bot, cwd: string, env: Record<string, string>): Promise<Proc> {
  // stop hooks run in the workspace, yet "./hooks/x.sh" means the plugin's file.
  const command = hook.command.replace(/^\.\/([\w.@+/-]+)/, (all, rel) => (fs.existsSync(path.join(PLUGINS_DIR, hook.plugin, rel)) ? `"\${CURSOR_PLUGIN_ROOT}/${rel}"` : all));
  if (bot.isolation === 'container') return execInContainer(bot, command, { cwd, env });
  const opts = { cwd, env: { ...childEnv(), ...env }, windowsHide: true };
  if (process.platform !== 'win32') {
    const child = spawn('bash', ['-lc', command], { ...opts, detached: true });
    return { child, kill: () => process.kill(-child.pid!, 'SIGKILL') };
  }
  const bash = POWERSHELL_FILE.test(command) ? undefined : await gitBash();
  if (bash) {
    const child = spawn(bash, ['-c', 'echo $$; eval "$1"', 'bash', command], opts);
    // Windows loses track of which program bash started: its process group has them all.
    const kill = (out: string) => {
      const group = /^\d+/.exec(out)?.[0] ?? 'none';
      const script = `w="/PID ${child.pid}"; for p in /proc/[0-9]*; do [ "$(<$p/pgid)" = "${group}" ] && w="$w /PID $(<$p/winpid)"; done; taskkill /F /T $w`;
      execFile(bash, ['-c', script], { windowsHide: true, env: { ...childEnv(), MSYS_NO_PATHCONV: '1' } }, () => {});
    };
    return { child, kill, group: true };
  }
  const names = new RegExp(`\\$\\{(${Object.keys(env).join('|')})\\}`, 'g');
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $input | & ${command.replace(names, '${env:$1}')}; if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], opts);
  return { child, kill: () => void execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }, () => {}) };
}

const stopped = () => new Error('Stopped by the user.');

/** Run a hook with `input` on its stdin. Rejects only when `signal` stops it. */
async function exec(hook: Hook, bot: Bot, input: object, cwd: string, env: Record<string, string>, signal: AbortSignal): Promise<Ran> {
  let proc: Proc;
  try {
    proc = await start(hook, bot, cwd, env);
  } catch (e: any) {
    return { code: null, out: '', err: '', failure: e.message };
  }
  const { child, group } = proc;
  let out = '';
  let err = '';
  return new Promise<Ran>((resolve, reject) => {
    const end = (settle: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const done = (code: number | null, failure?: string) => end(() => resolve({ code, out: group ? out.slice(out.indexOf('\n') + 1) : out, err, failure }));
    const kill = () => {
      try {
        proc.kill(out);
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => (kill(), done(null, `timed out after ${hook.timeout}s`)), hook.timeout * 1000);
    const onAbort = () => (kill(), end(() => reject(stopped())));
    signal.addEventListener('abort', onAbort);
    child.stdout!.setEncoding('utf8').on('data', (d: string) => void (out.length < 400000 && (out += d)));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => void (err.length < 20000 && (err += d)));
    child.on('error', (e) => done(null, `could not start: ${e.message}`));
    child.on('close', (code) => done(code));
    child.stdin!.on('error', () => {}); // it need not read its input
    // Plain ASCII, whatever encoding the hook's language expects.
    child.stdin!.end(`${JSON.stringify(input).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)}\n`);
    if (signal.aborted) onAbort();
  });
}

/** One hook's answer. `failure` says what was wrong with it, for the user. */
type Answer = Omit<Verdict, 'followup'> & { followup?: string; failure?: string };

const first = (...texts: unknown[]) => (texts.find((t) => typeof t === 'string' && t.trim()) as string | undefined)?.trim() ?? '';

/** Read an answer in either format: scripts are shared between the two, so each may answer in both. */
function readAnswer(hook: Hook, ran: Ran): Answer {
  const { event, style } = hook;
  const { blocks } = EVENTS[event];
  const ends = event === 'stop' || event === 'subagentStop';
  const { code, err } = ran;
  const text = ran.out.trim();
  const allow: Answer = { permission: 'allow', reason: '', note: '' };
  const fail = (failure: string, deny = hook.failClosed): Answer => ({ ...allow, failure, ...(deny ? { permission: 'deny', reason: `The hook failed: ${failure}`, note: `Its hook failed: ${failure}` } : {}) });
  if (ran.failure) return fail(ran.failure);
  const said = err.trim().replace(/\s+/g, ' ').slice(-300);
  // Interpreters also exit with 2 when the script is missing, which would keep the teammate going for nothing.
  const missing = code === 2 && style === 'claude' && blocks !== 'call' && !text && /no such file|can't open/i.test(err);
  if ((code !== 0 && code !== 2) || missing) return fail(`exit ${code}${said ? `: ${said}` : ''}`);

  const json = parseObject(text);
  if (code === 0 && !json) {
    if (text && (text.startsWith('{') || (blocks === 'call' && style === 'cursor'))) return fail('its answer is not valid JSON', blocks === 'call' || hook.failClosed);
    return style === 'claude' && (event === 'sessionStart' || event === 'beforeSubmitPrompt') ? { ...allow, context: text } : allow;
  }
  const j = json ?? {};
  const own = Object(j.hookSpecificOutput);
  const decision = j.permission ?? own.permissionDecision ?? { approve: 'allow', block: 'deny' }[String(j.decision ?? own.decision)] ?? j.decision;
  const input = event === 'preToolUse' ? (j.updated_input ?? own.updatedInput) : undefined;
  if (code === 0 && blocks === 'call') {
    if (decision != null && !['allow', 'ask', 'deny', 'defer'].includes(decision)) return fail(`its answer has an unknown permission "${decision}"`, true);
    if (input != null && (typeof input !== 'object' || Array.isArray(input))) return fail('its answer has an input that is not an object', true);
  }
  const denied = code === 2 || decision === 'deny' || (event === 'beforeSubmitPrompt' && j.continue === false);
  const stderr = code === 2 ? err.trim().slice(0, 4000) : '';
  const why = first(own.permissionDecisionReason, j.reason, own.reason, j.stopReason);
  const reason = first(j.agent_message, why, j.user_message, stderr);
  // After a call there is nothing left to block: Claude Code shows the model the reason instead.
  const remark = denied && style === 'claude' && event.startsWith('postToolUse') ? reason : '';
  const context = [first(j.additional_context, own.additionalContext, j.additionalContext), remark].filter(Boolean).join('\n');
  return {
    permission: denied ? 'deny' : decision === 'ask' ? 'ask' : 'allow',
    reason,
    note: first(j.user_message, why, j.systemMessage, j.agent_message, stderr),
    ...(input ? { args: input } : {}),
    context: ends ? '' : context,
    env: Object.fromEntries(Object.entries(Object(j.env)).filter(([k, v]) => /^[A-Za-z_]\w*$/.test(k) && ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => [k, String(v)])),
    followup: !ends || j.continue === false ? '' : first(j.followup_message, denied && (code === 0 || style === 'claude') && reason, context),
  };
}

// ---------- firing ----------

/** Each plugin's last failure, until that hook succeeds. */
export const hookErrors = new Map<string, { hook: Hook; text: string }>();

function noteFailure(hook: Hook, failure?: string) {
  const last = hookErrors.get(hook.plugin);
  if (!failure && last?.hook !== hook) return;
  const text = failure && `${hook.event}: ${failure}`;
  if (text) hookErrors.set(hook.plugin, { hook, text });
  else hookErrors.delete(hook.plugin);
  if (last?.text !== text) emit({ type: 'changed', what: 'plugins' });
}

const RANK = { allow: 0, ask: 1, deny: 2 };
/** The strictest permission wins, reasons add up, and of anything else the last one counts. */
const merge = (a: Verdict, b: Verdict): Verdict => ({
  permission: RANK[b.permission] > RANK[a.permission] ? b.permission : a.permission,
  reason: [a.reason, b.reason].filter(Boolean).join('\n'),
  note: [a.note, b.note].filter(Boolean).join('\n'),
  args: b.args ?? a.args,
  context: b.context || a.context,
  env: { ...a.env, ...b.env },
  followup: b.followup ?? a.followup,
});

/** The conversation a subagent works for, at the top. */
const topOf = (t: Thread): Thread => {
  const parent = t.parentId && db.threads.find((p) => p.id === t.parentId);
  return parent ? topOf(parent) : t;
};

/** Run the hooks of the teammate's plugins for an event, one after another. Throws when the run is stopped. */
export async function fire<E extends HookEvent>(run: HookRun, event: E, data: EventData[E]): Promise<Verdict> {
  const { bot, thread, signal } = run;
  const spec: EventSpec<EventData[E]> = EVENTS[event];
  let verdict: Verdict = { permission: 'allow', reason: '', note: '' };
  for (const hook of hooksFor(bot, event)) {
    const { style, title, plugin } = hook;
    if (!applies(hook, spec.match?.(data, style)) || (style === 'claude' && spec.claudeWhen?.(data) === false)) continue;
    if (signal.aborted) throw stopped();
    const where = place(bot);
    const at: At = { ...where, style, run, transcript: (t) => writeTranscript(bot, t, where) };
    const top = topOf(thread);
    const about = style === 'claude' ? top : (event === 'subagentStop' && db.threads.find((t) => t.id === thread.parentId)) || thread;
    const file = at.transcript(about);
    const common =
      style === 'cursor'
        ? { conversation_id: about.id, generation_id: run.runId, model: bot.model, model_id: bot.model, hook_event_name: event, cursor_version: CURSOR_VERSION, workspace_roots: [at.ws], user_email: null, transcript_path: file }
        : { session_id: about.id, transcript_path: file, cwd: at.ws, hook_event_name: spec.claude, ...(thread.parentId ? { agent_id: thread.id, agent_type: agentNames(thread.setup?.type, style)[0] } : {}) };
    const root = at.plugin(plugin);
    const env = {
      ...top.sessions?.[bot.id]?.env,
      CURSOR_PLUGIN_ROOT: root,
      CLAUDE_PLUGIN_ROOT: root,
      CURSOR_PROJECT_DIR: at.ws,
      CLAUDE_PROJECT_DIR: at.ws,
      CURSOR_VERSION,
      CREW_BOT: bot.name,
      ...(file ? { CURSOR_TRANSCRIPT_PATH: file } : {}),
    };
    const input = { ...common, ...(await spec.input(data, at)) };
    const a = readAnswer(hook, await exec(hook, bot, input, event === 'stop' || event === 'subagentStop' ? at.ws : root, env, signal));
    noteFailure(hook, a.failure);
    const held = a.permission !== 'allow';
    const args = a.args && !isDeepStrictEqual(a.args, (input as any).tool_input) ? toolArgs(data as ToolCall, a.args, at) : undefined;
    const changed = args && !isDeepStrictEqual(args, (data as ToolCall).args);
    const loops = (data as Partial<Ended>).loops ?? 0;
    verdict = merge(verdict, {
      permission: event === 'subagentStart' && a.permission === 'ask' ? 'deny' : a.permission,
      reason: held ? `[Hook ${title}] ${a.reason || 'It gave no reason.'}` : '',
      note: held ? `${title}: ${a.note || 'it gave no reason'}` : '',
      ...(changed ? { args } : {}),
      ...(a.context ? { context: `[Hook ${title}] ${a.context.slice(0, MAX_CONTEXT)}` } : {}),
      env: a.env,
      ...(a.followup && (hook.loopLimit === null || loops < hook.loopLimit) ? { followup: { plugin, title, text: a.followup } } : {}),
    });
    // The next hook checks what would run now.
    if (changed) data = { ...data, args };
  }
  return verdict;
}

/** The hooks before a tool call: those for every tool, then those for its kind. */
export async function beforeTool(run: HookRun, call: ToolCall): Promise<Verdict> {
  const v = await fire(run, 'preToolUse', call);
  const event = call.mcp ? 'beforeMCPExecution' : TOOLS[call.name]?.before;
  if (!event || v.permission === 'deny') return v;
  return merge(v, await fire(run, event, v.args ? { ...call, args: v.args } : call));
}

/** The hooks after a tool call. Returns what they add to its result. A Stop ends them, not the call, which is over. */
export async function afterTool(run: HookRun, call: ToolCall, status: 'done' | 'error' | 'denied', result: string, ms: number): Promise<string | undefined> {
  const data = { ...call, result, ms };
  try {
    if (status !== 'done') return (await fire(run, 'postToolUseFailure', { ...data, denied: status === 'denied' })).context;
    const event = call.mcp ? 'afterMCPExecution' : TOOLS[call.name]?.after;
    if (event) await fire(run, event, data);
    return (await fire(run, 'postToolUse', data)).context;
  } catch (e) {
    if (run.signal.aborted) return undefined;
    throw e;
  }
}
