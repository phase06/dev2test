import templates from './templates.json';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, Bot, Config, Connection, Ledger, PluginInfo, Provider, Routine, RuntimeInfo, SearchCfg, ServerEvent, StatusSnapshot, Thread } from '../../runtime/src/types';

export type Spend = Ledger & { monthlyLimit?: number; unpricedBots: string[] };

export type * from '../../runtime/src/types';
export type Conn = Connection;
export type UiConfig = Omit<Config, 'token'>;

export class Client {
  constructor(public conn: Conn) {}
  private get base() {
    return this.conn.url.replace(/\/+$/, '');
  }
  req<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    return this.fetch(method, path, 'application/json', body === undefined ? undefined : JSON.stringify(body));
  }
  private async fetch(method: string, path: string, type: string, body?: BodyInit) {
    let r: Response;
    try {
      r = await fetch(this.base + path, {
        method,
        headers: { Authorization: `Bearer ${this.conn.token}`, 'Content-Type': type },
        body,
      });
    } catch {
      throw new Error(`Cannot reach ${this.conn.url}`);
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
    return j;
  }
  get = <T = any>(p: string) => this.req<T>('GET', p);
  post = <T = any>(p: string, b: unknown = {}) => this.req<T>('POST', p, b);
  put = <T = any>(p: string, b: unknown) => this.req<T>('PUT', p, b);
  del = <T = any>(p: string) => this.req<T>('DELETE', p);
  attach = (threadId: string, file: File, pasted: boolean): Promise<Attachment> =>
    this.fetch('POST', `/api/threads/${threadId}/files?name=${encodeURIComponent(file.name)}${pasted ? '&pasted' : ''}`, 'application/octet-stream', file);
  /** A file's text, fetched with the token in a header. */
  async text(path: string): Promise<string | null> {
    const r = await fetch(this.base + path, { headers: { Authorization: `Bearer ${this.conn.token}` } }).catch(() => null);
    return r?.ok ? r.text() : null;
  }

  // The access token never goes in a URL (URLs end up in logs and history). The two places a
  // browser can't send a header (EventSource and <img>/<a> links) use a short-lived read-only ticket.
  private ticket: { value: string; expires: number } | null = null;
  async freshTicket(): Promise<string> {
    if (!this.ticket || this.ticket.expires - Date.now() < 5 * 60_000) {
      const t = await this.post<{ ticket: string; expires: number }>('/api/ticket');
      this.ticket = { value: t.ticket, expires: t.expires };
    }
    return this.ticket.value;
  }

  /** Live events. Reconnects with a fresh ticket when the connection drops. */
  events(cb: (e: ServerEvent) => void, onState: (up: boolean) => void = () => {}, retryMs = 3000) {
    let es: EventSource | undefined;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const again = () => {
      if (!closed) retry = setTimeout(open, retryMs);
    };
    const open = async () => {
      try {
        const t = await this.freshTicket();
        if (closed) return;
        es = new EventSource(`${this.base}/api/events?ticket=${encodeURIComponent(t)}`);
        es.onmessage = (e) => cb(JSON.parse(e.data));
        es.onopen = () => onState(true);
        es.onerror = () => {
          onState(false);
          // CLOSED means the browser gave up (e.g. the ticket expired, or the runtime restarted): reconnect with a new one.
          if (es?.readyState !== EventSource.CLOSED) return;
          this.ticket = null;
          again();
        };
      } catch {
        onState(false);
        again();
      }
    };
    void open();
    return () => {
      closed = true;
      clearTimeout(retry);
      es?.close();
    };
  }

  private withTicket = (path: string, query: Record<string, string> = {}) =>
    `${this.base}${path}?${new URLSearchParams({ ...query, ...(this.ticket ? { ticket: this.ticket.value } : {}) })}`;
  fileUrl = (botId: string, path: string) => this.withTicket(`/api/bots/${botId}/file`, { path });
  attachmentUrl = (threadId: string, id: string) => this.withTicket(`/api/threads/${threadId}/files/${encodeURIComponent(id)}`);
}

export interface Runtime {
  conn: Conn;
  client: Client;
  loading: boolean;
  online: boolean;
  error: string;
  info: RuntimeInfo | null;
  config: UiConfig | null;
  bots: Bot[];
  threads: Thread[];
  routines: Routine[];
  plugins: PluginInfo[];
  spend: Spend | null;
  status: StatusSnapshot;
  reload: () => Promise<void>;
  subscribe: (fn: (e: ServerEvent) => void) => () => void;
}

const empty = {
  loading: true,
  online: false,
  error: '',
  info: null as RuntimeInfo | null,
  config: null as UiConfig | null,
  bots: [] as Bot[],
  threads: [] as Thread[],
  routines: [] as Routine[],
  plugins: [] as PluginInfo[],
  spend: null as Spend | null,
  ticketAt: 0,
  status: { bots: {}, threads: [] } as StatusSnapshot,
};

/** Live view of one runtime (local or remote): data + a server-sent event stream. */
export function useRuntime(conn: Conn): Runtime {
  const client = useMemo(() => new Client(conn), [conn.url, conn.token]);
  const [state, setState] = useState(empty);
  const subs = useRef(new Set<(e: ServerEvent) => void>());
  const alive = useRef(client);
  alive.current = client;

  const reload = useCallback(async () => {
    try {
      const [info, config, bots, threads, routines, plugins, spend] = await Promise.all([
        client.get<RuntimeInfo>('/api/info'),
        client.get<UiConfig>('/api/config'),
        client.get<Bot[]>('/api/bots'),
        client.get<Thread[]>('/api/threads'),
        client.get<Routine[]>('/api/routines'),
        client.get<PluginInfo[]>('/api/plugins').catch(() => []), // a remote runtime can be older than this UI
        client.get<Spend>('/api/spend'),
        client.freshTicket(),
      ]);
      if (alive.current === client) setState((s) => ({ ...s, loading: false, online: true, error: '', info, config, bots, threads, routines, plugins, spend }));
    } catch (e: any) {
      if (alive.current === client) setState((s) => ({ ...s, loading: false, online: false, error: e.message }));
    }
  }, [client]);

  useEffect(() => {
    setState(empty);
    void reload();
    // Keep file-link tickets fresh; the state change re-renders images with the new ticket.
    const tick = setInterval(() => {
      client.freshTicket().then(() => alive.current === client && setState((s) => ({ ...s, ticketAt: Date.now() })), () => {});
    }, 60_000);
    let wasDown = false;
    const stop = client.events((e) => {
      if (e.type === 'status') {
        setState((s) => ({ ...s, status: e.status }));
        // Runs starting and finishing are when spending changes; cheap enough to refetch then.
        client.get<Spend>('/api/spend').then((spend) => alive.current === client && setState((s) => ({ ...s, spend })), () => {});
      }
      else if (e.type === 'changed') void reload();
      subs.current.forEach((f) => f(e));
    }, (up) => {
      if (up) {
        if (wasDown) void reload();
        wasDown = false;
      } else {
        wasDown = true;
        setState((s) => ({ ...s, online: false, error: s.error || `Lost connection to ${client.conn.url}` }));
      }
    });
    return () => {
      stop();
      clearInterval(tick);
    };
  }, [client, reload]);

  const subscribe = useCallback((fn: (e: ServerEvent) => void) => {
    subs.current.add(fn);
    return () => void subs.current.delete(fn);
  }, []);

  return { conn, client, ...state, reload, subscribe };
}

export const PRESETS: { label: string; kind: Provider['kind']; baseUrl: string; models: string[]; keyHint: string }[] = [
  { label: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', models: [], keyHint: 'xai-…' },
  { label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', models: [], keyHint: 'sk-…' },
  { label: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'], keyHint: 'sk-ant-…' },
  { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', models: [], keyHint: 'sk-or-…' },
  { label: 'GitHub Copilot CLI', kind: 'copilot', baseUrl: '', models: [], keyHint: 'not needed after copilot login' },
  { label: 'Ollama (local models)', kind: 'openai', baseUrl: 'http://localhost:11434/v1', models: [], keyHint: 'not needed' },
  { label: 'LM Studio (local models)', kind: 'openai', baseUrl: 'http://localhost:1234/v1', models: [], keyHint: 'not needed' },
  { label: 'Custom OpenAI-compatible', kind: 'openai', baseUrl: '', models: [], keyHint: 'if required' },
  { label: 'Custom Anthropic-compatible', kind: 'anthropic', baseUrl: '', models: [], keyHint: 'if required' },
];

// Shared with the eval suite (eval/solo), so evaluated teammates match what users get.
export const TEMPLATES: { name: string; role: string; instructions: string; tools?: Partial<Bot['tools']> }[] = templates;

/** A length of time; a step that still runs is counted in whole seconds. */
export const took = (ms: number, running = false) => {
  const s = Math.floor(ms / 1000);
  if (s < 10 && !running) return ms < 100 ? '<0.1s' : `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${two(s % 60)}s` : `${Math.floor(s / 3600)}h ${two(Math.floor(s / 60) % 60)}m`;
};
export const usd = (n: number) => (n === 0 ? '$0' : n < 0.01 ? '<$0.01' : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`);
