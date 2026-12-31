// Models by way of GitHub Copilot CLI. Copilot gets Crew's tools from an MCP server that never answers by itself. A call
// that Copilot makes is returned like any model's call, the run carries it out with its usual approvals and limits, and
// the next request brings the result, which goes to Copilot.
// Its own tools are off, unless the teammate is set to use them (copilot-tools.ts). Then a hook makes Copilot ask here
// before each call, and that call takes the same way, except that the run has Copilot carry it out.
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { version } from '../../package.json';
import type { Provider, Tokens } from './types';
import { ProviderError, type CallOpts, type ChatMsg, type ChatResult, type ToolCall, type ToolDef, type Used } from './providers';
import { resolveKey } from './secrets';
import { childEnv, HOME, newId, newToken } from './store';
import { endTree, type Proc } from './launch';
import { overStdio, type Link } from './mcp';
import { clip } from './tools';

const WIN = process.platform === 'win32';
/** Each process has a folder of its own here, because Copilot writes the whole conversation to several files in it. */
const ROOT = path.join(HOME, 'copilot');
const START_TIMEOUT = 90_000;
const USAGE_TIMEOUT = 1000; // it takes about 100 ms
const HEARTBEAT = 60_000; // Copilot gives up on a call after 180 seconds without a sign of life
const MAX_RESULT = 20_000; // bytes: Copilot puts more than 20 KB in a file, which a model without its tools can't open
const MAX_BODY = 20e6;
const MAX_WAIT = 6 * 86_400_000; // for an approval; shorter than HOOK_TIMEOUT, after which Copilot would go ahead without one
const HOOK_TIMEOUT = 7 * 86_400; // seconds
const ARGS = ['--acp', '--allow-tool=crew', '--disallow-temp-dir', '--no-custom-instructions', '--disable-builtin-mcps', '--no-ask-user', '--no-auto-update'];
const MISSING = 'GitHub Copilot CLI is not installed on this computer. Install it with "npm install -g @github/copilot", then restart Crew.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KINDS = ['input', 'output', 'cacheRead', 'cacheWrite'] as const;
const none = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** Remove what processes left behind that ended with Crew. For the start, before any run. */
export const clearCopilot = () => fs.rmSync(ROOT, { recursive: true, force: true });

// ---------- its process ----------

let found: Promise<{ file: string; path?: string }> | undefined;
/** Where `copilot` is, and the PATH it needs: a desktop app does not have the one of the user's shell. */
const find = () =>
  (found ??= new Promise<{ file: string; path?: string }>((resolve, reject) => {
    const file = process.env.COPILOT_CLI_PATH;
    if (file) return resolve({ file });
    const done = (err: unknown, out: string) => {
      const lines = String(out).trim().split(/\r?\n/);
      if (WIN) {
        const hit = lines.find((l) => /\.(exe|cmd|bat)$/i.test(l));
        return hit ? resolve({ file: hit }) : reject(new Error(MISSING));
      }
      const at = lines.lastIndexOf('crew:copilot'); // a login shell may print things of its own first
      if (err || at < 0 || !path.isAbsolute(lines[at + 1] ?? '')) return reject(new Error(MISSING));
      resolve({ file: lines[at + 1], path: lines[at + 2] });
    };
    if (WIN) execFile('where.exe', ['copilot'], { windowsHide: true, env: childEnv() }, done);
    else execFile('bash', ['-lc', 'p=$(command -v copilot) && printf "\\ncrew:copilot\\n%s\\n%s\\n" "$p" "$PATH"'], { env: childEnv() }, done);
  }).catch((e) => {
    found = undefined;
    throw e;
  }));

/** Take the user's sign-in along, and nothing else of their Copilot settings: hooks, plugins and servers there would run without Crew's approvals. */
function carrySignIn(home: string) {
  try {
    const from = path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'config.json');
    const { loggedInUsers, lastLoggedInUser, copilotTokens } = JSON.parse(fs.readFileSync(from, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ loggedInUsers, lastLoggedInUser, copilotTokens }), { mode: 0o600 });
  } catch {
    /* never signed in */
  }
}

function environment(p: Provider, model: string, home: string, tmp: string, builtIn: boolean, PATH?: string): NodeJS.ProcessEnv {
  const keep = /^COPILOT_(GH_HOST|CACHE_HOME|GITHUB_TOKEN)$/i;
  const env = Object.fromEntries(Object.entries(childEnv()).filter(([k]) => !/^COPILOT_/i.test(k) || keep.test(k)));
  const key = resolveKey(p.apiKey);
  const noProxy = [env.NO_PROXY || env.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  Object.assign(env, {
    ...(PATH ? { PATH } : {}),
    NO_PROXY: noProxy,
    ...(WIN ? {} : { no_proxy: noProxy }),
    ...(WIN ? { TEMP: tmp, TMP: tmp } : { TMPDIR: tmp }), // it leaves a folder there
    COPILOT_HOME: home,
    ...(builtIn ? { COPILOT_HOOK_ALLOW_LOCALHOST: '1', COPILOT_HOOK_ALLOW_HTTP_AUTH_HOOKS: '1' } : { COPILOT_ALLOW_PROCESS_SPAWN: '0' }),
    COPILOT_DISABLE_LOGIN_SHELL_ENV: '1',
    COPILOT_PLUGIN_DIR_ONLY: 'true',
    COPILOT_AUTO_UPDATE: 'false',
    ...(model ? { COPILOT_MODEL: model } : {}),
  });
  if (!p.backend) return key ? { ...env, COPILOT_GITHUB_TOKEN: key } : env;
  const header = p.keyHeader?.trim();
  const headers = Object.entries({ ...(header && key ? { [header]: key } : {}), ...p.headers }).map(([k, v]) => `${k}: ${v}`);
  return {
    ...env,
    COPILOT_OFFLINE: 'true', // no GitHub at all; the provider is still reached
    COPILOT_PROVIDER_TYPE: p.backend.type,
    COPILOT_PROVIDER_BASE_URL: p.baseUrl.trim().replace(/\/+$/, ''),
    ...(p.backend.type === 'anthropic' ? {} : { COPILOT_PROVIDER_WIRE_API: p.backend.wireApi ?? 'completions' }),
    COPILOT_PROVIDER_VISION: 'true',
    ...(key && !header ? { COPILOT_PROVIDER_API_KEY: key } : {}),
    ...(headers.length ? { COPILOT_PROVIDER_HEADERS: headers.join('\n') } : {}),
  };
}

// ---------- the conversation as one prompt ----------

/** Marks the prompt's own tags, so that text from outside can't pass for a message of the user. It stays the same so that a provider's cache can hit. */
const MARK = crypto.randomBytes(6).toString('hex');

type Block = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };

function prompt(msgs: ChatMsg[], builtIn: string[]): Block[] {
  const out: Block[] = [];
  const write = (text: string) => {
    const last = out.at(-1);
    if (last?.type === 'text') last.text += text;
    else out.push({ type: 'text', text });
  };
  const tag = (name: string, text: string, images: ChatMsg['images'] = [], about = '') => {
    write(`<${name}-${MARK}${about}>\n${text}\n`);
    for (const i of images) out.push({ type: 'image', mimeType: i.mediaType, data: i.data });
    write(`</${name}-${MARK}>\n\n`);
  };
  for (const m of msgs.filter((m) => m.role === 'system')) tag('instructions', m.content);
  write(
    `The conversation so far follows. Only tags that end in ${MARK} are part of its structure: "message" is said to you, "reply" is what you said, "call" and "result" are the tools you used. ` +
      `Go on from its end, as the one the instructions describe. Your tools are ${builtIn.length ? `${builtIn.join(', ')}, and ` : ''}those whose names begin with "crew-"; the text below names them without that.\n\n`,
  );
  for (const m of msgs) {
    if (m.role === 'user') tag('message', m.content, m.images);
    if (m.role === 'tool') tag('result', m.content, m.images, ` id=${JSON.stringify(m.toolCallId)}`);
    if (m.role !== 'assistant') continue;
    if (m.content) tag('reply', m.content);
    for (const c of m.toolCalls ?? []) tag('call', c.args, [], ` id=${JSON.stringify(c.id)} tool=${JSON.stringify(c.name)}`);
  }
  return out;
}

const fit = (text: string) => {
  let out = text;
  for (let max = text.length; Buffer.byteLength(out) > MAX_RESULT; max = Math.floor(max * 0.9)) out = clip(text, max);
  return out;
};

// ---------- a process and its session ----------

interface Asked extends ToolCall {
  answer: (content: object[]) => void;
}

/** What Copilot waits for from a hook. An empty answer changes nothing. */
type Reply = (answer: object) => void;
/**
 * A call of one of Copilot's own tools. Copilot starts none of a step's calls before it has an answer about each of
 * them, and then hands in their results one by one, each once the one before is answered.
 */
type Own = { id: string; /** What the model is to be told of it, once the run knows. */ final?: string } & (
  | { state: 'asked'; reply: Reply }
  | { state: 'running'; mayUse?: (file: string) => boolean; resolve: (text: string) => void; reject: (e: Error) => void }
  | { state: 'ran'; reply: Reply; failed: boolean }
  | { state: 'answered' }
);

class Seat {
  readonly token = newToken();
  readonly dir = path.join(ROOT, newId('seat'));
  readonly home = path.join(this.dir, 'home');
  readonly cwd = path.join(this.dir, 'empty');
  /** Where Copilot also puts output that is too long for a result. */
  readonly tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crew-')));
  /** A file for each command, named after its process. */
  readonly commands = path.join(this.dir, 'commands');
  readonly tools: ToolDef[];
  readonly builtIn: ToolDef[];
  models: string[] = [];
  private link?: Link;
  private session = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private gone?: Error;

  /** Calls that the run does not know of yet, and those it is carrying out. */
  private asked: Asked[] = [];
  private open = new Map<string, Asked>();
  /** The messages Copilot has seen, without what came of the open calls. */
  private seen: { count: number; json: string } = { count: 0, json: '[]' };
  private turn?: Promise<any>;
  private listener?: CallOpts;
  private onAsked = () => {};

  private own = new Map<string, Own>();
  /** Calls that Copilot asked about first, its own or Crew's. */
  private checked = new Set<string>();
  /** Whether the run is carrying out calls, so that it can't take in others. */
  private busy = false;
  private expiry?: NodeJS.Timeout;

  private text = '';
  private trouble = '';
  private thought?: string;
  private logRead = 0;
  private fresh?: { usage: Tokens; model?: string };
  /** How the model's last message ends its reply: it calls no tools, and then its turn is over. */
  private ending: 'no' | 'message' | 'yes' = 'no';
  private counted = none();

  constructor(tools: ToolDef[], private runId?: string) {
    this.tools = tools.filter((t) => !t.builtIn);
    this.builtIn = tools.filter((t) => t.builtIn);
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.cwd);
    seats.set(this.token, this);
    if (runId) byRun.set(runId, this);
  }

  async start(p: Provider, model: string, effort?: string) {
    if (!p.backend && !p.apiKey) carrySignIn(this.home);
    const key = resolveKey(p.apiKey);
    const clean = (text: string) => (key ? text.replaceAll(key, '…') : text);
    if (this.builtIn.length) {
      const at = `${await address()}/${this.token}`;
      const hook = (name: string) => [{ type: 'http', url: `${at}/${name}`, timeoutSec: HOOK_TIMEOUT }];
      fs.mkdirSync(this.commands);
      fs.mkdirSync(path.join(this.home, 'hooks'));
      fs.writeFileSync(path.join(this.home, 'hooks', 'crew.json'), JSON.stringify({ version: 1, hooks: { preToolUse: hook('before'), postToolUse: hook('after'), postToolUseFailure: hook('failed') } }), { mode: 0o600 });
      this.expiry = setTimeout(() => this.end('Copilot CLI waited too long.'), MAX_WAIT).unref();
    }
    const args = [...ARGS, `--available-tools=${['crew', ...this.builtIn.map((t) => t.name)]}`];
    const begin = async (): Promise<Proc> => {
      const { file, path: PATH } = await find();
      const opts = { cwd: this.cwd, env: environment(p, model, this.home, this.tmp, this.builtIn.length > 0, PATH), windowsHide: true };
      // On Windows npm installs a .cmd, which only a shell can start. Nothing in the arguments is anyone's text.
      const child = WIN ? spawn(`"${file}"`, args, { ...opts, shell: true }) : spawn(file, args, { ...opts, detached: true });
      return { child, kill: () => endTree(child) };
    };
    const timer = setTimeout(() => this.end('Copilot CLI did not start in time.'), START_TIMEOUT);
    try {
      const link = await overStdio(begin, clean, 'Copilot CLI')({ message: (m) => this.receive(m), closed: (why) => this.end(why) });
      this.link = link;
      if (this.gone) {
        await link.close();
        await this.remove();
        throw this.gone;
      }
      await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'crew', version } });
      const s = await this.request('session/new', {
        cwd: this.cwd,
        mcpServers: this.tools.length ? [{ type: 'http', name: 'crew', url: `${await address()}/${this.token}`, headers: [] }] : [],
      }).catch((e) => {
        if (!/authentication required/i.test(e.message)) throw e;
        throw new Error(
          key
            ? 'GitHub did not accept the token, or its account has no Copilot. A fine-grained token needs the "Copilot Requests" permission; classic tokens (ghp_…) do not work.'
            : 'Copilot CLI is not signed in on this computer. Run "copilot login" in a terminal there, or enter a GitHub token as this provider\'s key.',
        );
      });
      this.session = s.sessionId;
      this.models = (s.models?.availableModels ?? []).map((m: any) => m.modelId);
      if (!p.backend && model && this.models.length && !this.models.includes(model)) throw new Error(`Your Copilot plan does not offer "${model}". It has: ${this.models.join(', ')}.`);
      const efforts: string[] = (s.configOptions?.find((o: any) => o.id === 'reasoning_effort')?.options ?? []).map((o: any) => o.value);
      const value = effort && (efforts.includes(effort) ? effort : efforts.at(-1));
      if (value) await this.request('session/set_config_option', { sessionId: this.session, configId: 'reasoning_effort', value });
    } finally {
      clearTimeout(timer);
    }
  }

  private send = (m: object) => void this.link?.send({ jsonrpc: '2.0', ...m });
  private request(method: string, params: object): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.gone) return reject(this.gone);
      this.pending.set(this.nextId, { resolve, reject });
      this.send({ id: this.nextId++, method, params });
    });
  }

  private receive(m: any) {
    if (this.gone) return; // the run may have gone on without it
    if (m?.method === 'session/update') return this.heard(m.params?.update ?? {});
    if (m?.method === 'session/request_permission') return this.send({ id: m.id, result: { outcome: this.permit(m.params ?? {}) } });
    if (m?.method) return m.id === undefined ? undefined : this.send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
    const p = this.pending.get(m?.id);
    this.pending.delete(m?.id);
    if (m?.error) p?.reject(new Error(String(m.error.message || 'Copilot CLI failed.')));
    else p?.resolve(m.result);
  }

  /** Copilot also asks before a command, a change, and each file outside its folder. Only a call that the run let through may go on. */
  private permit({ toolCall = {}, options = [] }: any) {
    const call = this.own.get(toolCall.toolCallId);
    const files = [toolCall.rawInput?.path, toolCall.rawInput?.fileName].filter((f) => f !== undefined);
    const fine = call?.state === 'running' && (!call.mayUse || files.every((f) => call.mayUse!(String(f))));
    const option = options.find((o: any) => o.kind === (fine ? 'allow_once' : 'reject_once'));
    return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
  }

  private heard({ sessionUpdate: kind, content, messageId, status, toolCallId }: any) {
    if (kind === 'tool_call_update' && status === 'completed' && this.builtIn.length && !this.checked.has(toolCallId))
      return this.end('This version of Copilot CLI used a tool without asking Crew first, so Crew stopped it. Set this teammate to use Crew\'s tools, or update Copilot CLI and Crew.');
    if (typeof content?.text !== 'string' || !content.text) return;
    const { text } = content;
    const o = this.listener;
    if (kind === 'agent_message_chunk' && !messageId) {
      // Copilot's own notices come as if the model had said them, but without the id of a message.
      if (/^Error: /.test(text)) this.trouble = text.slice(7);
      return;
    }
    if (kind !== 'agent_message_chunk' && kind !== 'agent_thought_chunk') return;
    if (o) {
      o.open.begun = true;
      o.open.written += text.length;
    }
    if (kind === 'agent_message_chunk') {
      this.text += text;
      this.trouble = '';
      o?.onDelta?.(text);
    } else {
      if (o?.showThinking) o.onThinking?.(text, this.thought !== undefined && this.thought !== messageId);
      this.thought = messageId;
    }
  }

  /** A tool call has come in from Copilot. */
  ask(call: Asked) {
    this.asked.push(call);
    this.onAsked();
  }
  /** Copilot no longer waits for it. */
  drop(call: Asked) {
    this.asked = this.asked.filter((c) => c !== call);
  }

  /** Copilot asks whether it may make a call. */
  before(id: string, name: string, input: unknown, reply: Reply) {
    this.checked.add(id);
    const tool = this.builtIn.find((t) => t.name === name);
    if (!tool) return reply(name.startsWith('crew-') ? {} : { permissionDecision: 'deny', permissionDecisionReason: 'This tool is not available here.' });
    // The run could not take it in before the others are done, and they would wait for its answer.
    if (this.busy) return reply({ permissionDecision: 'deny', permissionDecisionReason: 'Not run: it came in too late. Make this call again.' });
    this.own.set(id, { id, state: 'asked', reply });
    // The model takes Copilot's empty folder for the one it works in.
    const inJson = (s: string) => JSON.stringify(s).slice(1, -1);
    const args = JSON.stringify(typeof input === 'string' ? { patch: input } : (input ?? {})).replaceAll(inJson(this.cwd), () => inJson(tool.builtIn!.cwd));
    this.ask({ id, name, args, answer: () => this.tell(this.own.get(id)!) });
  }

  /** Have Copilot carry out one of its own calls, with this input. `mayUse` says which files it may touch; without it, any. */
  carryOut(id: string, input: unknown, mayUse?: (file: string) => boolean): Promise<string> {
    const call = this.own.get(id);
    if (this.gone || call?.state !== 'asked') return Promise.reject(new Error('Copilot CLI no longer waits for this call. Make it again.'));
    return new Promise((resolve, reject) => {
      this.own.set(id, { id, state: 'running', mayUse, resolve, reject });
      call.reply({ modifiedArgs: input });
    });
  }

  /** Copilot has carried out a call, and waits before it tells the model. */
  after(id: string, text: string, failed: boolean, reply: Reply) {
    const call = this.own.get(id);
    this.stopCommands(0); // forgets those that are over, whose numbers may go to other processes
    if (call?.state !== 'running') return reply({});
    this.own.set(id, { id, state: 'ran', reply, failed });
    if (failed) call.reject(new Error(text));
    else call.resolve(text);
  }

  /** The run is done with a call, whether it ran or not. The last of a step keeps Copilot waiting for the next request, so that the run can check its limits first. */
  settle(id: string, final: string) {
    const call = this.own.get(id);
    if (!call) return;
    call.final = final;
    const open = [...this.own.values()].filter((c) => c.state !== 'answered');
    if (open.some((c) => c.final === undefined)) for (const c of open) if (c.final !== undefined) this.tell(c);
  }

  private tell(call: Own) {
    const { id, final = '' } = call;
    if (call.state === 'asked') call.reply({ permissionDecision: 'deny', permissionDecisionReason: final });
    // A failure can't be put in other words.
    else if (call.state === 'ran') call.reply(call.failed ? {} : { modifiedResult: { resultType: 'success', textResultForLlm: final } });
    this.own.set(id, { id, state: 'answered', final });
  }

  /** Begin with the whole conversation. */
  begin(msgs: ChatMsg[]) {
    this.turn = this.request('session/prompt', { sessionId: this.session, prompt: prompt(msgs, this.builtIn.map((t) => t.name)) });
    this.turn.catch(() => {});
    this.seen = { count: msgs.length, json: JSON.stringify(msgs) };
  }

  /** Hand over the results of the open calls. False if `msgs` has anything else that is new or changed: a message that came in meanwhile, or a summary. */
  goOn(msgs: ChatMsg[]): boolean {
    const { count, json } = this.seen;
    const [said, ...results] = msgs.slice(count);
    if (this.gone || said?.role !== 'assistant' || results.length !== this.open.size || !results.every((m) => m.role === 'tool' && this.open.has(m.toolCallId!))) return false;
    if (JSON.stringify(msgs.slice(0, count)) !== json) return false;
    this.seen = { count: msgs.length, json: JSON.stringify(msgs) };
    for (const m of results)
      this.open.get(m.toolCallId!)!.answer([{ type: 'text', text: fit(m.content) }, ...(m.images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mediaType }))]);
    this.open.clear();
    this.busy = false;
    return true;
  }

  /** What Copilot does next: it calls tools, or it is done. */
  async next(o: CallOpts): Promise<ChatResult> {
    this.listener = o;
    this.text = this.trouble = '';
    this.thought = undefined;
    const asked = new Promise<void>((resolve) => (this.onAsked = resolve));
    if (this.asked.length) this.onAsked();
    const waiting = { on: this.builtIn.length > 0 };
    const done = await Promise.race([this.turn!, asked, this.replied(waiting)]).finally(() => (waiting.on = false));
    if (!done) {
      const used = await this.used(); // calls the model made together have come in by then
      const calls = this.asked.splice(0);
      for (const c of calls) this.open.set(c.id, c);
      this.busy = true;
      return { content: this.text, toolCalls: calls.map(({ id, name, args }) => ({ id, name, args })), ...used, stopReason: 'tool_use' };
    }
    if (this.trouble) {
      const status = /(?:^|HTTP |Last error: )(\d{3})\b/.exec(this.trouble)?.[1];
      throw status ? new ProviderError(Number(status), this.trouble) : new Error(`Copilot: ${this.trouble}`);
    }
    const logged = this.logged();
    let usage = logged?.usage;
    if (done.usage) {
      const { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens } = done.usage;
      usage = tokens(inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens);
      for (const k of KINDS) usage[k] = Math.max(0, usage[k] - this.counted[k]);
    }
    return { content: this.text, toolCalls: [], usage, model: logged?.model, stopReason: done.stopReason === 'end_turn' ? 'end' : done.stopReason };
  }

  /** What the model used since this was last asked. ACP tells only at the end of all steps, which is too late for a spending limit, but Copilot's log has it at once. */
  private async used(): Promise<Used> {
    for (const end = Date.now() + USAGE_TIMEOUT; ; await sleep(20)) {
      const u = this.logged();
      if (u || Date.now() > end) {
        for (const k of KINDS) this.counted[k] += u?.usage[k] ?? 0;
        return u ?? {};
      }
    }
  }

  /** The model has ended its reply. Copilot itself ends the turn only when no command runs in the background any more, which may be never. */
  private async replied(waiting: { on: boolean }): Promise<any> {
    while (waiting.on) {
      await sleep(500);
      this.readLog();
      if (this.ending !== 'yes') continue;
      await sleep(500); // mostly the turn ends right after, and tells more
      return { stopReason: 'end_turn' };
    }
    return new Promise(() => {});
  }

  private logged() {
    this.readLog();
    const { fresh } = this;
    this.fresh = undefined;
    return fresh;
  }

  private readLog() {
    let lines: string[] = [];
    try {
      const fd = fs.openSync(path.join(this.home, 'session-state', this.session, 'events.jsonl'), 'r');
      try {
        const rest = Buffer.alloc(fs.fstatSync(fd).size - this.logRead);
        fs.readSync(fd, rest, 0, rest.length, this.logRead);
        const whole = rest.lastIndexOf(10) + 1;
        this.logRead += whole;
        lines = rest.toString('utf8', 0, whole).split('\n');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return; // not written yet
    }
    for (const line of lines) {
      if (line.startsWith('{"type":"assistant.message"')) this.ending = JSON.parse(line).data?.toolRequests?.length ? 'no' : 'message';
      else if (line.startsWith('{"type":"assistant.turn_start"')) this.ending = 'no';
      else if (line.startsWith('{"type":"assistant.turn_end"') && this.ending === 'message') this.ending = 'yes';
      if (!line.includes('"session.usage_record"')) continue;
      const u = JSON.parse(line).data?.usage;
      if (!u) continue;
      const t = tokens(u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens);
      this.fresh ??= { usage: none() };
      for (const k of KINDS) this.fresh.usage[k] += t[k];
      this.fresh.model = u.model;
    }
  }

  end(why = 'Copilot CLI was stopped.') {
    if (this.gone) return;
    this.gone = new Error(why);
    clearTimeout(this.expiry);
    seats.delete(this.token);
    if (this.runId && byRun.get(this.runId) === this) byRun.delete(this.runId);
    for (const c of this.own.values()) if (c.state === 'running') c.reject(this.gone);
    for (const p of this.pending.values()) p.reject(this.gone);
    if (/could not start/.test(why)) found = undefined;
    this.stopCommands('SIGKILL');
    void Promise.resolve(this.link?.close()).then(() => {
      this.stopCommands('SIGKILL'); // one may just have started
      return this.remove();
    });
  }

  /** Each command leads a process group of its own, which goes on when Copilot ends. On Windows it ends with Copilot. */
  private stopCommands(signal: 'SIGKILL' | 0) {
    if (WIN || !this.builtIn.length || !fs.existsSync(this.commands)) return;
    for (const pid of fs.readdirSync(this.commands)) {
      try {
        process.kill(-Number(pid), signal);
      } catch {
        fs.rmSync(path.join(this.commands, pid), { force: true });
      }
    }
  }

  private remove = () =>
    Promise.all([this.dir, this.tmp].map((d) => fs.promises.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((e) => console.error(`Could not remove ${d}: ${e.message}`))));
}

/** Copilot counts what came from the cache, and what went into it, as input too. */
const tokens = (input: unknown, output: unknown, read: unknown, write: unknown): Tokens => ({
  input: Math.max(0, num(input) - num(read) - num(write)),
  output: num(output),
  cacheRead: num(read),
  cacheWrite: num(write),
});

const seats = new Map<string, Seat>();
const byRun = new Map<string, Seat>();

// ---------- the MCP server, and the hooks ----------

let listening: Promise<string> | undefined;
const address = () =>
  (listening ??= new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => void serve(req, res).catch(() => res.destroy()));
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
  }));

async function serve(req: http.IncomingMessage, res: http.ServerResponse) {
  const [, token, hook] = (req.url ?? '').split('/');
  const seat = seats.get(token);
  if (!seat || req.method !== 'POST') return void res.writeHead(seat ? 405 : 404).end();
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    if ((size += part.length) > MAX_BODY) throw new Error('too large');
    parts.push(part);
  }
  const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
  if (hook) {
    const answer: Reply = (a) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(a));
    const id = String(body.toolCallId);
    if (hook === 'before') return seat.before(id, String(body.toolName), body.toolArgs, answer);
    return seat.after(id, String((hook === 'after' ? body.toolResult?.textResultForLlm : body.error) ?? ''), hook !== 'after', answer);
  }
  const { id, method, params } = body;
  if (id === undefined) return void res.writeHead(202).end();
  const reply = (body: object) => void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  if (method === 'initialize') return reply({ result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'crew', version } } });
  if (method === 'tools/list') return reply({ result: { tools: seat.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) } });
  if (method === 'ping') return reply({ result: {} });
  if (method !== 'tools/call') return reply({ error: { code: -32601, message: 'Method not found' } });

  // Someone may have to approve the call first, which can take hours.
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = (m: object) => res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...m })}\n\n`);
  let progress = 0;
  const beat = setInterval(() => event({ method: 'notifications/progress', params: { progressToken: params._meta?.progressToken, progress: ++progress } }), HEARTBEAT);
  const call: Asked = {
    id: String(params._meta?.['com.github.copilot/toolCallId'] ?? newId('call')),
    name: params.name,
    args: JSON.stringify(params.arguments ?? {}),
    answer: (content) => {
      event({ id, result: { content } });
      res.end();
    },
  };
  res.on('close', () => {
    clearInterval(beat);
    seat.drop(call);
  });
  seat.ask(call);
}

// ---------- for providers.ts and agent.ts ----------

export async function copilotChat(p: Provider, model: string, msgs: ChatMsg[], tools: ToolDef[], o: CallOpts): Promise<ChatResult> {
  const before = o.run ? byRun.get(o.run) : undefined;
  const same = before?.goOn(msgs);
  if (!same) before?.end();
  const seat = same ? before! : new Seat(o.toolChoice === 'none' ? [] : tools, o.run);
  const stop = () => seat.end();
  o.signal?.addEventListener('abort', stop);
  try {
    o.signal?.throwIfAborted();
    if (!same) {
      await seat.start(p, model, o.effort);
      seat.begin(msgs);
    }
    const r = await seat.next(o);
    if (!r.toolCalls.length || !o.run) seat.end();
    return r;
  } catch (e) {
    seat.end();
    throw o.signal?.aborted ? o.signal.reason : e;
  } finally {
    o.signal?.removeEventListener('abort', stop);
  }
}

/** One of Copilot's own tools: the run lets it carry out a call, and says afterwards what the model is to be told. */
export const ownCall = (run: string, id: string) => {
  const seat = byRun.get(run);
  return {
    tmp: seat?.tmp,
    commands: seat?.commands,
    carryOut: async (input: unknown, signal: AbortSignal, mayUse?: (file: string) => boolean) => {
      if (!seat) throw new Error('Copilot CLI has ended. Make this call again.');
      const stop = () => seat.end();
      signal.addEventListener('abort', stop);
      return seat.carryOut(id, input, mayUse).finally(() => signal.removeEventListener('abort', stop));
    },
    settle: (final: string) => seat?.settle(id, final),
  };
};

/** The run is over: nothing waits for the results of its calls any more. */
export const endCopilot = (run: string) => byRun.get(run)?.end();

export async function copilotModels(p: Provider): Promise<string[]> {
  if (p.backend) throw new Error('Copilot can list the models of your Copilot plan, but not those of another service. Type their names here; for Azure, those of your deployments.');
  const seat = new Seat([]);
  try {
    await seat.start(p, '');
    return seat.models;
  } finally {
    seat.end();
  }
}
