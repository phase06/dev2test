// MCP client: initialize, tools/list and tools/call, as JSON-RPC over a Link. A link is a process (stdio) or a
// URL (Streamable HTTP). What a server sends is checked and bounded here.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { version } from '../../package.json';
import type { Bot, McpServerCfg } from './types';
import { childEnv } from './store';
import { endTree, type Proc } from './launch';
import { Blocked, checkDestination, dispatcherFor } from './reach';
import type { Auth } from './signin';

const PROTOCOL = '2025-06-18';
const MAX_MESSAGE = 20e6; // characters: an image of the largest size models take, with room to spare
const MAX_TOOLS = 200;
const MAX_TOOLS_TEXT = 200000; // characters of all definitions together: they are in every request to the model
const MAX_DESCRIPTION = 4000;
const MAX_PAGES = 50;
const MAX_ERROR = 2000;

interface McpTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

/** What carries messages to one server and back. */
export interface Link {
  /** Rejects when the message, or the answer it asks for, got lost. Aborting `signal` gives up on the answer. */
  send: (message: object, signal?: AbortSignal) => Promise<void>;
  /** End it, more than once if need be. Settles when nothing of it is left. */
  close: () => Promise<unknown>;
}
interface Receiver {
  message: (m: any) => void;
  closed: (why: string) => void;
}
export type Open = (on: Receiver) => Link | Promise<Link>;

/** The server has forgotten the session: it wants a new `initialize`. */
class SessionLost extends Error {}
const tooBig = () => new Error(`It sent a message of more than ${MAX_MESSAGE / 1e6} MB.`);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export class McpClient {
  status: 'starting' | 'ready' | 'error' = 'starting';
  error?: string;
  /** When it failed. */
  failedAt = 0;
  tools: McpTool[] = [];
  private opening?: Promise<Link>;
  private link?: Link;
  private closing?: Promise<unknown>;
  private greeting?: Promise<void>;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  /** `clean` takes secrets out of an error. `changed` is called when it becomes ready or fails. */
  constructor(private open: Open, private opts: { clean?: (text: string) => string; changed?: () => void } = {}) {}

  /** Settles when it is ready or has failed. `patience`: how long its first answer may take, in ms. */
  async start(patience?: number) {
    try {
      this.opening = Promise.resolve().then(() => this.open({ message: (m) => this.receive(m), closed: (why) => this.fail(why) }));
      this.link = await this.opening;
      await this.greet(patience);
      this.tools = await this.list();
      if (this.status !== 'starting') return;
      this.status = 'ready';
      this.opts.changed?.();
    } catch (e: any) {
      this.fail(e.message);
    }
  }

  /** Settles when its process is gone. */
  stop() {
    this.fail('It was stopped.');
    return this.closing;
  }

  private problem = (text: unknown) => new Error((this.opts.clean ?? String)(String(text)).slice(0, MAX_ERROR));

  private fail(why: string) {
    if (this.status === 'error') return;
    this.status = 'error';
    this.failedAt = Date.now();
    const e = this.problem(why);
    this.error = e.message;
    for (const p of [...this.pending.values()]) p.reject(e);
    this.closing = this.opening?.then((l) => l.close()).catch(() => {});
    this.opts.changed?.();
  }

  private receive(m: any) {
    if (!isObject(m)) return;
    if (m.method !== undefined) {
      // Its own ids: one of them may be the same as that of a request of ours.
      if (m.id != null) this.tell({ id: m.id, ...(m.method === 'ping' ? { result: {} } : { error: { code: -32601, message: 'Method not found' } }) });
      return;
    }
    const p = this.pending.get(m.id as number);
    if (m.error) p?.reject(this.problem((m.error as any).message || 'MCP error'));
    else p?.resolve(m.result);
  }

  /** Send something that has no answer. */
  private tell = (m: object) => this.link?.send({ jsonrpc: '2.0', ...m }).catch(() => {});

  private request(method: string, params: object, { signal, timeout = 60000 }: { signal?: AbortSignal; timeout?: number } = {}): Promise<any> {
    const id = this.nextId++;
    const over = new AbortController();
    return new Promise((resolve, reject) => {
      if (this.status === 'error') return reject(new Error(this.error));
      const settle = <T>(how: (v: T) => void) => (v: T) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        how(v);
        over.abort();
      };
      const p = { resolve: settle(resolve), reject: settle(reject) };
      const giveUp = (why: string) => {
        p.reject(new Error(why));
        if (method !== 'initialize') void this.tell({ method: 'notifications/cancelled', params: { requestId: id, reason: why } });
      };
      const timer = setTimeout(() => giveUp(`MCP ${method} timed out`), timeout);
      const onAbort = () => giveUp('Stopped by the user.');
      this.pending.set(id, p);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort);
      this.link!.send({ jsonrpc: '2.0', id, method, params }, over.signal).catch((e) => p.reject(e instanceof SessionLost ? e : this.problem(e.message)));
    });
  }

  /** Begin a session. Calls that find it lost at the same time share the new one. */
  private greet(timeout?: number) {
    return (this.greeting ??= (async () => {
      await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'crew', version } }, { timeout });
      await this.tell({ method: 'notifications/initialized' });
    })().finally(() => (this.greeting = undefined)));
  }

  private async list(): Promise<McpTool[]> {
    const tools = new Map<string, McpTool>();
    let size = 0;
    let cursor: unknown;
    for (let page = 0; page < MAX_PAGES && (cursor || !page); page++) {
      const r = await this.request('tools/list', cursor ? { cursor } : {});
      for (const t of Array.isArray(r?.tools) ? r.tools : []) {
        if (!t?.name || typeof t.name !== 'string' || tools.has(t.name)) continue;
        const tool: McpTool = { name: t.name, description: String(t.description || t.name).slice(0, MAX_DESCRIPTION), ...(isObject(t.inputSchema) ? { inputSchema: { ...t.inputSchema, type: 'object' } } : {}) };
        size += JSON.stringify(tool).length;
        if (tools.size === MAX_TOOLS || size > MAX_TOOLS_TEXT) return [...tools.values()];
        tools.set(tool.name, tool);
      }
      cursor = r?.nextCursor;
    }
    return [...tools.values()];
  }

  /** Call a tool. When `signal` stops it, the server is told and the call rejects at once. */
  async call(name: string, args: unknown, signal: AbortSignal): Promise<{ text: string; images: { mediaType: string; data: string }[] }> {
    const ask = () => this.request('tools/call', { name, arguments: args }, { signal, timeout: 300000 });
    const r = await ask().catch(async (e) => {
      if (!(e instanceof SessionLost)) throw e;
      await this.greet().catch((e) => (this.fail(e.message), Promise.reject(e)));
      return ask();
    });
    const images: { mediaType: string; data: string }[] = [];
    const text = (Array.isArray(r?.content) ? r.content : [])
      .map((c: any) => {
        if (c?.type === 'text') return c.text;
        if (c?.type === 'image' && typeof c.data === 'string') {
          images.push({ mediaType: c.mimeType || 'image/png', data: c.data });
          return '';
        }
        return `[${c?.type} content]`;
      })
      .filter(Boolean)
      .join('\n');
    return { text: (r?.isError ? 'Error: ' : '') + text, images };
  }
}

// ---------- links ----------

/** Cuts text that arrives in pieces into lines. */
function lineReader(onLine: (line: string) => void) {
  let rest = '';
  return (piece: string) => {
    const lines = piece.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop()!;
    if (rest.length > MAX_MESSAGE) throw tooBig();
    for (const l of lines) onLine(l.replace(/\r$/, ''));
  };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A server that is a process, with one message per line on its stdin and stdout. `clean`: see McpClient. `what` it is, for errors. */
export const overStdio =
  (start: () => Proc | Promise<Proc>, clean = (text: string) => text, what = 'MCP server'): Open =>
  async (on) => {
    const { child, kill } = await start();
    let head = ''; // `kill` may need how its output began
    let said = '';
    const read = lineReader((line) => on.message(parse(line))); // anything else it prints there is a log line
    const gone = new Promise((resolve) => child.on('close', resolve).on('error', resolve));
    const ended = (code: number | null) => {
      const last = clean(said).trim().replace(/\s+/g, ' ').slice(-300); // cleaned first: half a secret would not be found
      on.closed(`${what} exited (code ${code})${last && `: ${last}`}`);
    };
    child.on('error', (e) => on.closed(`could not start: ${e.message}`));
    child.on('close', ended);
    // A process it started may hold its output open.
    child.on('exit', (code) => setTimeout(ended, 200, code));
    child.stdin!.on('error', () => {}); // it is gone, which 'exit' reports
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (said = (said + d).slice(-20000)));
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      if (head.length < 32) head += d.slice(0, 32);
      try {
        read(d);
      } catch (e: any) {
        on.closed(e.message);
      }
    });
    return {
      send: async (m) => void child.stdin!.write(`${JSON.stringify(m)}\n`),
      close: () => {
        try {
          kill(head);
        } catch {
          /* already gone */
        }
        return gone;
      },
    };
  };

/** What went wrong with a request, without quoting it: its URL and headers may hold a token. */
const unreachable = (e: any) =>
  new Error(
    e instanceof Blocked || e?.cause instanceof Blocked
      ? "Its address is this machine or a private network, which container teammates can't reach."
      : `Could not reach it (${e?.cause?.code ?? e?.code ?? e?.name}).`,
  );

/** The body as text, piece by piece. */
async function* textOf(r: Response) {
  const decoder = new TextDecoder();
  try {
    if (r.body) for await (const piece of r.body as unknown as AsyncIterable<Uint8Array>) yield decoder.decode(piece, { stream: true });
  } catch (e) {
    throw unreachable(e);
  }
}

/** A server at a URL (Streamable HTTP). For a container teammate it must be a public one, as for web_fetch. Without `auth` nobody can sign in to it. */
export const overHttp =
  (address: string, headers: Record<string, string>, bot: Pick<Bot, 'isolation'>, auth?: Auth): Open =>
  (on) => {
    const closed = new AbortController();
    let session: string | null = null;
    let version: string | undefined;

    const request = async (method: 'POST' | 'DELETE', signal: AbortSignal, body?: string, refused?: string): Promise<Response> => {
      const token = await auth?.token(refused);
      let answer: Response;
      try {
        const head = new Headers(headers);
        head.set('content-type', 'application/json');
        head.set('accept', 'application/json, text/event-stream');
        if (version) head.set('mcp-protocol-version', version);
        if (session) head.set('mcp-session-id', session);
        if (token) head.set('authorization', `Bearer ${token}`);
        let url = await checkDestination(address, bot);
        for (let hops = 0; ; hops++) {
          const r = await fetch(url, { method, headers: head, body, signal, redirect: 'manual', dispatcher: dispatcherFor(bot) } as RequestInit);
          const to = [307, 308].includes(r.status) && hops < 5 && new URL(r.headers.get('location') ?? '', url);
          if (!to || to.origin !== url.origin) {
            answer = r;
            break;
          }
          await r.body?.cancel();
          url = to;
        }
      } catch (e) {
        throw unreachable(e);
      }
      // Once: `refused` is set the second time.
      if (answer.status !== 401 || !token || refused) return answer;
      await answer.body?.cancel().catch(() => {});
      return request(method, signal, body, token);
    };

    /** Pass on what a response holds. Says whether the answer to request `id` was in it. */
    const read = async (r: Response, id: unknown) => {
      let answered = false;
      const take = (text: string) => {
        for (const m of [parse(text)].flat() as any[]) {
          if (m?.id === id && m?.method === undefined) {
            answered = true;
            const v = m.result?.protocolVersion;
            if (typeof v === 'string' && /^[\w.-]{1,32}$/.test(v)) version ??= v;
          }
          on.message(m);
        }
      };
      let data = '';
      if (/event-stream/i.test(r.headers.get('content-type') ?? '')) {
        const feed = lineReader((line) => {
          if (line.startsWith('data:')) data += `${data && '\n'}${line.slice(5)}`;
          if (data.length > MAX_MESSAGE) throw tooBig();
          if (line || !data) return;
          take(data);
          data = '';
        });
        for await (const piece of textOf(r)) feed(piece);
        feed('\n\n'); // the last event may lack its blank line
      } else {
        for await (const piece of textOf(r)) if ((data += piece).length > MAX_MESSAGE) throw tooBig();
        take(data);
      }
      return answered;
    };

    return {
      send: async (m: any, signal) => {
        const first = m.method === 'initialize';
        if (first) session = null, version = undefined;
        const had = session;
        const r = await request('POST', AbortSignal.any([closed.signal, signal ?? AbortSignal.timeout(10000)]), JSON.stringify(m));
        if (first) session = r.headers.get('mcp-session-id');
        if (r.ok && m.method && m.id !== undefined) {
          if (!(await read(r, m.id))) throw new Error('It ended its answer without a result.');
          return;
        }
        void r.body?.cancel().catch(() => {});
        if (r.ok) return;
        if (r.status === 404 && had) throw new SessionLost('It ended the session.');
        const why = (r.status === 401 || r.status === 403) && auth?.refused(r.status, r.headers.get('www-authenticate') ?? '');
        if (why) throw new Error(why);
        if (r.status === 401) throw new Error('It refuses the Authorization header that the plugin sends.');
        throw new Error(r.status >= 300 && r.status < 400 ? 'It redirects to another address, which Crew does not follow.' : `It answered HTTP ${r.status}.`);
      },
      close: async () => {
        if (closed.signal.aborted) return;
        closed.abort();
        if (session) await request('DELETE', AbortSignal.timeout(2000)).then((r) => r.body?.cancel(), () => {});
      },
    };
  };

// ---------- names ----------

export const cleanName = (s: string) => s.replace(/[^\w-]/g, '_');

/**
 * What the model calls a tool: at most 64 characters and not in `taken`, or a provider refuses the whole request.
 * `plain: false` when another server has the same name: which one is running must not decide who is called what.
 */
export function toolName(taken: Set<string>, plain: boolean, server: string, tool: string, plugin = ''): string {
  const full = cleanName(`mcp__${server}__${tool}`);
  let name = full;
  for (let i = 0; name.length > 64 || taken.has(name) || (!plain && !i); i++) {
    const hash = crypto.createHash('sha1').update(JSON.stringify([plugin, server, tool, i])).digest('hex').slice(0, 8);
    name = `${full.slice(0, 55)}_${hash}`;
  }
  taken.add(name);
  return name;
}

// ---------- connectors ----------

let clients: { name: string; client: McpClient }[] = [];

/** Start the servers from Settings, in place of those that ran. */
export async function syncMcp(servers: McpServerCfg[]) {
  void stopMcp();
  clients = servers
    .filter((s) => s.enabled && s.command.trim())
    .map(({ name, command }) => {
      const start = () => {
        const child = spawn(command, { shell: true, env: childEnv(), stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32', windowsHide: true });
        return { child, kill: () => endTree(child, 'SIGTERM') };
      };
      return { name, client: new McpClient(overStdio(start)) };
    });
  await Promise.all(clients.map((c) => c.client.start()));
}

export const mcpClients = () => clients;
export const stopMcp = () => Promise.all(clients.map((c) => c.client.stop()));
