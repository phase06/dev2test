import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { took, usd, type AutoSource, type Bot, type Message, type Part, type Runtime, type ServerEvent, type SkillInfo, type Thread } from './api';
import { DraftFiles, MessageFiles, droppedFiles, pastedFiles, refusal, type DraftFile } from './attach';
import { Markdown } from './md';
import { Avatar, Icon } from './ui';

type ToolPart = Extract<Part, { type: 'tool' }>;

function describe(p: ToolPart): { label: string; detail: string } {
  let a: any = {};
  try {
    a = JSON.parse(p.args || '{}');
  } catch {
    /* show raw below */
  }
  switch (p.name) {
    case 'shell': return { label: a.run_in_background ? 'Shell in background' : 'Shell', detail: a.command || '' };
    case 'shell_output': return { label: a.stop ? 'Stop command' : a.wait ? 'Wait for command' : 'Command output', detail: a.id || '' };
    case 'search': return { label: 'Search', detail: [a.pattern, a.glob, a.path && `in ${a.path}`].filter(Boolean).join(' · ') };
    case 'read_file': return { label: 'Read file', detail: a.path || '' };
    case 'write_file': return { label: 'Write file', detail: a.path || '' };
    case 'edit_file': return { label: 'Edit file', detail: a.path || '' };
    case 'list_dir': return { label: 'List files', detail: a.path || '.' };
    case 'todo': return { label: 'To-do list', detail: todoLine(todosOf(p)) };
    // Copilot's own
    case 'bash': case 'powershell': return { label: a.mode === 'async' ? 'Shell in background' : 'Shell', detail: a.command || '' };
    case 'read_bash': case 'read_powershell': return { label: 'Command output', detail: a.shellId || '' };
    case 'stop_bash': case 'stop_powershell': return { label: 'Stop command', detail: a.shellId || '' };
    case 'list_bash': case 'list_powershell': return { label: 'List commands', detail: '' };
    case 'view': return { label: 'View', detail: a.path || '' };
    case 'create': return { label: 'Write file', detail: a.path || '' };
    case 'edit': return { label: 'Edit file', detail: a.path || '' };
    case 'apply_patch': return { label: 'Change files', detail: (a.patch || '').match(/(?<=^\*\*\* (?:Add|Update|Delete) File: ).+/gm)?.join(', ') || '' };
    case 'rg': case 'grep': case 'glob': return { label: p.name === 'glob' ? 'Find files' : 'Search', detail: [a.pattern, a.glob, a.paths && `in ${a.paths}`].filter(Boolean).join(' · ') };
    case 'sql': return { label: 'To-do list', detail: a.description || '' };
    case 'web_search': return { label: 'Search the web', detail: a.query || '' };
    case 'web_fetch': return { label: 'Fetch page', detail: a.url || '' };
    case 'browser': return { label: `Browser · ${a.action}`, detail: a.url || a.selector || '' };
    case 'ask_teammate': return { label: `Ask ${a.teammate}`, detail: a.message || '' };
    case 'remember': return { label: 'Remember', detail: a.note || '' };
    case 'start_thread': return { label: 'New thread', detail: a.title || '' };
    case 'save_routine': return { label: 'Save routine', detail: `${a.name || ''}${a.cron ? ` · ${a.cron}` : ''}` };
    case 'skill': return { label: 'Skill', detail: a.name || '' };
    case 'task': return { label: a.resume ? 'Continue subagent' : 'Subagent', detail: `${a.description || ''}${a.subagent_type ? ` · ${a.subagent_type}` : ''}` };
    default: return { label: p.name.replace(/^mcp__/, '').replace(/__/g, ' · '), detail: p.args.length > 2 ? p.args : '' };
  }
}

type Todo = { content?: string; status?: string };
/** Empty while the model is still writing the call. */
function todosOf(p: ToolPart): Todo[] {
  try {
    const { todos } = JSON.parse(p.args);
    return Array.isArray(todos) ? todos.filter((t) => t && typeof t === 'object') : [];
  } catch {
    return [];
  }
}
const todoLine = (list: Todo[]) => [`${list.filter((t) => t.status === 'completed').length} of ${list.length} done`, list.find((t) => t.status === 'in_progress')?.content].filter(Boolean).join(' · ');
const TODO_WORD: Record<string, string> = { completed: 'Done', in_progress: 'Doing' };
const Todos = ({ list }: { list: Todo[] }) => (
  <ul className="todos">
    {list.map((t, i) => (
      <li key={i} className={t.status}><span className="todo-box" role="img" aria-label={TODO_WORD[t.status ?? ''] ?? 'To do'} />{String(t.content)}</li>
    ))}
  </ul>
);

const STATUS_TEXT: Record<ToolPart['status'], string> = {
  pending: 'queued', approval: 'needs approval', running: 'running…', done: '', error: 'failed', denied: 'denied',
};

/** How long a step took or, until it has ended, has been running. */
function Elapsed({ from, to }: { from: number; to?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (to) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [to]);
  return <span className="elapsed">{took(Math.max(0, (to ?? now) - from), !to)}</span>; // a remote runtime's clock may be ahead
}

function CardTop({ open, onToggle, label, detail, time, status, sub, onOpenThread }: { open: boolean; onToggle: () => void; label: string; detail: string; time?: ReactNode; status: string; sub?: Thread; onOpenThread: (id: string) => void }) {
  return (
    <div className="tool-top">
      <button className="tool-head" onClick={onToggle} aria-expanded={open}>
        <span className={`chev ${open ? 'open' : ''}`}><Icon name="chevron" size={12} /></span>
        <span className="tool-label">{label}</span>
        <span className="tool-detail">{detail}</span>
        {time}
        {status && <span className="tool-status">{status}</span>}
      </button>
      {sub && <button className="btn sm" onClick={() => onOpenThread(sub.id)} title={`Open “${sub.title}”`}>Open</button>}
    </div>
  );
}

/** `latest`: no later call in the message replaces this to-do list. */
function ToolCard({ part, latest, rt, botId, onOpenThread }: { part: ToolPart; latest?: boolean; rt: Runtime; botId?: string; onOpenThread: (id: string) => void }) {
  const todos = part.name === 'todo' && part.status === 'done' ? todosOf(part) : undefined;
  const [opened, setOpen] = useState<boolean>();
  const open = opened ?? !!(latest && todos?.some((t) => t.status !== 'completed'));
  const { label, detail } = describe(part);
  const asking = part.status === 'approval';
  const sub = rt.threads.find((t) => t.id === part.threadId);
  // A call that started or continued a background subagent is done long before the subagent is.
  const inBackground = !!sub && part.status === 'done' && (!!sub.background || rt.status.threads.includes(sub.id));
  // Approvals are known per teammate, not per thread, so this can only say that the subagent may be the one waiting.
  const subMayAsk = !!sub && (part.status === 'running' || inBackground) && rt.status.bots[sub.members[0]] === 'approval';
  const hookBlocked = part.status === 'denied' && !!part.hook && !part.decision;
  const checking = part.status === 'pending' && part.review?.verdict === 'checking';
  const status = subMayAsk ? 'may need approval' : inBackground ? 'still working…' : hookBlocked ? 'blocked by plugin' : checking ? 'checking…' : STATUS_TEXT[part.status];
  const decide = (decision: string) => rt.client.post(`/api/approvals/${part.approvalId}`, { decision }).catch(() => {});
  return (
    <div className={`tool ${subMayAsk ? 'approval' : part.status}`}>
      <CardTop open={open || asking} onToggle={() => setOpen(!open)} label={label} detail={detail || sub?.title || ''} time={part.started && !inBackground && (part.ended || part.status === 'running') ? <Elapsed from={part.started} to={part.ended} /> : null} status={status} sub={sub} onOpenThread={onOpenThread} />
      {(open || asking) && (
        <div className="tool-body">
          {todos ? <Todos list={todos} /> : <pre>{part.name === 'shell' ? `$ ${detail}` : part.args}</pre>}
          {part.review?.verdict === 'approve' && <div className="review-note">Approved by the AI check{part.review.reason ? `: ${part.review.reason}` : '.'}</div>}
          {part.result !== undefined && !todos && <pre className="tool-result">{part.result}</pre>}
        </div>
      )}
      {botId && part.images?.map((p) => (
        <a key={p} href={rt.client.fileUrl(botId, p)} target="_blank" rel="noreferrer" title={p}>
          <img className="shot" src={rt.client.fileUrl(botId, p)} alt={`Image from ${part.name}: ${p}`} />
        </a>
      ))}
      {(asking || hookBlocked) && part.hook && <div className="guard-note">{asking ? 'A plugin asks you to check this: ' : 'A plugin blocked this: '}{part.hook}</div>}
      {asking && part.review && <div className="guard-note">The AI check wants you to look at this: {part.review.reason}</div>}
      {asking && part.guard && (
        <div className="guard-note">
          This conversation contains content from outside (a web page, the browser, a connector or an attached file), which could carry instructions
          planted for the teammate. Check this action is something you asked for.
        </div>
      )}
      {asking && (
        <div className="approve">
          <button className="btn primary sm" onClick={() => decide('approve')}>Approve</button>
          <button className="btn sm" onClick={() => decide('deny')}>Deny</button>
          {part.hook || part.review ? null : part.guard ? (
            <button className="btn ghost sm" onClick={() => decide('conversation')} title="Stop asking because of outside content in this conversation">Allow for this conversation</button>
          ) : (
            <button className="btn ghost sm" onClick={() => decide('always')} title="Switch this teammate to the Autonomous policy">Always allow for this teammate</button>
          )}
        </div>
      )}
    </div>
  );
}

const REPORT_STATUS = { done: 'done', error: 'failed', stopped: 'stopped' };

/** A background subagent's report. It can be very long, so only its first line (past any heading) shows until opened. */
function Report({ text, auto, rt, onOpenThread }: { text: string; auto: Extract<AutoSource, { by: 'subagent' }>; rt: Runtime; onOpenThread: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const lines = text.split('\n').filter((l) => /[\p{L}\p{N}]/u.test(l));
  const first = lines.find((l) => !l.startsWith('#')) ?? lines[0] ?? '';
  return (
    <div className={`tool ${auto.status}`}>
      <CardTop open={open} onToggle={() => setOpen(!open)} label="Report" detail={first.replace(/^[\s#>*-]+|\*\*|`/g, '')} status={REPORT_STATUS[auto.status]} sub={rt.threads.find((t) => t.id === auto.threadId)} onOpenThread={onOpenThread} />
      {open && <div className="tool-body"><Markdown text={text} /></div>}
    </div>
  );
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));

function UsageBadge({ u, cost }: { u: NonNullable<Message['usage']>; cost?: number }) {
  const totalIn = u.input + u.cacheRead + u.cacheWrite;
  if (!totalIn && !u.output) return null;
  const cached = totalIn ? Math.round((u.cacheRead / totalIn) * 100) : 0;
  return (
    <span className="usage" title={`${u.calls} model call${u.calls === 1 ? '' : 's'} · input ${u.input} · cache read ${u.cacheRead} · cache write ${u.cacheWrite} · output ${u.output} tokens`}>
      {fmtTokens(totalIn)} in{u.cacheRead > 0 ? ` (${cached}% cached)` : ''} · {fmtTokens(u.output)} out{cost !== undefined ? ` · ${usd(cost)}` : ''}
    </span>
  );
}

/** What `by` did with a message that came while it was writing a reply. `thinking`: a model call is under way, which can begin again with the message. */
type Mid = { by: string; read: boolean; thinking?: boolean };
function midReply(list: Message[]): Map<string, Mid> {
  const found = new Map<string, Mid>();
  list.forEach((reply, i) => {
    const by = reply.author.name;
    for (const j of reply.joined ?? []) found.set(j.id, { by, read: true });
    if (reply.status !== 'streaming') return;
    const thinking = !reply.parts.some((p) => p.type === 'tool' && ['pending', 'running', 'approval'].includes(p.status));
    for (const m of list.slice(i + 1)) if (m.author.type !== 'bot' && m.blocked === undefined && !found.has(m.id)) found.set(m.id, { by, read: false, thinking });
  });
  return found;
}

function MessageRow({ m, mid, rt, bot, onOpenThread }: { m: Message; mid?: Mid; rt: Runtime; bot?: Bot; onOpenThread: (id: string) => void }) {
  const working = m.status === 'streaming';
  const foldAt = m.runSummary?.upTo ?? m.clearedUpTo;
  const restart = <div className="divider small"><span>Continued after a restart</span></div>;
  // Since when the model has shown nothing. A running tool, thinking and an answer being written show that themselves.
  const last = m.parts.at(-1);
  const steps = m.parts.some((p) => p.type === 'tool' && ['pending', 'running'].includes(p.status));
  const quiet = steps || last?.type === 'text' || (last?.type === 'note' && last.thinking && !last.ended) ? undefined : Math.max(m.stepAt ?? 0, (last?.type === 'note' && last.ended) || 0);
  return (
    <div className={`msg ${m.author.type}`}>
      {m.author.type === 'bot' ? <Avatar bot={bot} name={m.author.name} /> : <Avatar name={m.author.type === 'user' ? 'You' : '↻'} />}
      <div className="msg-main">
        <div className="msg-meta">
          <strong>{m.author.name}</strong>
          {bot?.role && <span>{bot.role}</span>}
          {m.auto?.by === 'hook' && <span>Written by a plugin, not by you</span>}
          <time>{new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
          {mid && <span>{mid.read ? `Read by ${mid.by} during the reply above` : `Not read yet · ${mid.by} reads it at the next step`}</span>}
          {mid?.thinking && (
            <button className="btn sm" onClick={() => rt.client.post(`/api/threads/${m.threadId}/read-now`).catch(() => {})} title="Stops what the model is thinking or writing and starts this step again with the message. What it had not finished is lost, and its tokens still count.">Read now</button>
          )}
          {m.usage && <UsageBadge u={m.usage} cost={m.cost} />}
        </div>
        {m.files && <MessageFiles rt={rt} threadId={m.threadId} files={m.files} />}
        {m.auto?.by === 'subagent' ? <Report text={m.parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n')} auto={m.auto} rt={rt} onOpenThread={onOpenThread} /> : m.parts.map((p, i) => (
          <Fragment key={(p.type === 'tool' ? p.id : 't') + i}>
            {i === foldAt && i > 0 && (
              <div className="divider small">
                <span>{m.runSummary ? `${m.author.name} sees a summary of the steps above` : `Outputs above were cleared from ${m.author.name}'s context`}</span>
              </div>
            )}
            {m.restarts?.includes(i) && restart}
            {p.type === 'text' ? <Markdown text={p.text} /> : p.type === 'note' && p.thinking ? <Thinking note={p} live={working && i === m.parts.length - 1} /> : p.type === 'note' ? <div className="progress-note">{p.text}</div> : <ToolCard part={p} latest={p.name === 'todo' && !m.parts.slice(i + 1).some((x) => x.type === 'tool' && x.name === 'todo')} rt={rt} botId={m.author.id} onOpenThread={onOpenThread} />}
          </Fragment>
        ))}
        {m.restarts?.includes(m.parts.length) && restart}
        {m.blocked !== undefined && <div className="note error"><strong>Not sent to teammates.</strong> A plugin blocked this message{m.blocked ? `: ${m.blocked}` : '.'}</div>}
        {working && !m.parts.some((p) => p.type === 'tool' && p.status === 'approval') && <div className="typing"><i /><i /><i />{quiet && <Elapsed from={quiet} />}</div>}
        {m.status === 'stopped' && <div className="note">{m.cut ? 'Interrupted by a restart.' : 'Stopped.'}</div>}
        {m.status === 'error' && <div className={`note ${m.limited ? 'limited' : 'error'}`}>{m.refusal ? <strong>Declined. </strong> : null}{m.error}</div>}
      </div>
    </div>
  );
}

/** `insert` replaces what was typed, from the menu's `start` to the caret. */
type Option = { insert: string; label: string; note: string; bot?: Bot };
type Menu = { kind: 'mention' | 'skill'; start: number; options: Option[] };

function menuAt(text: string, caret: number, mentionable: Bot[], skills: SkillInfo[]): Menu | null {
  const before = text.slice(0, caret);
  const slash = /(^|\s)\/([^\s/]*)$/.exec(before);
  const m = slash ?? /(^|\s)@([^@\n]*)$/.exec(before);
  if (!m) return null;
  const start = m.index + m[1].length;
  const kind = slash ? 'skill' : 'mention';
  const q = m[2].toLowerCase();
  let options: Option[];
  if (kind === 'mention')
    options = mentionable
      .filter((b) => {
        const name = b.name.toLowerCase();
        return name.startsWith(q) || name.split(/\s+/).some((w) => w.startsWith(q));
      })
      .map((b) => ({ insert: '@' + b.name, label: b.name, note: b.role, bot: b }));
  else if (/^[^\s/]*\//.test(text.slice(caret))) return null; // the caret is inside a path
  else {
    const at = (s: SkillInfo) => (q.includes(':') ? `${s.plugin ?? ''}:${s.name}` : s.name).toLowerCase().indexOf(q);
    const shared = (s: SkillInfo) => skills.some((o) => o !== s && o.name === s.name);
    // A workspace skill that shares its name with a plugin's can't be called: /name loads the plugin's.
    const callable = skills.filter((s) => s.plugin || !shared(s));
    options = [...callable.filter((s) => at(s) === 0), ...callable.filter((s) => at(s) > 0)].map((s) => {
      const insert = shared(s) ? `/${s.plugin}:${s.name}` : `/${s.name}`;
      return { insert, label: insert, note: s.description };
    });
  }
  return options.length ? { kind, start, options } : null;
}

/** Skills `/` can load here: those of every member, without duplicates. */
function useSkills(rt: Runtime, thread: Thread, members: Bot[]): SkillInfo[] {
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const installed = useMemo(() => JSON.stringify(rt.plugins), [rt.plugins]);
  const enabled = JSON.stringify(members.map((b) => [b.id, b.plugins]));
  useEffect(() => {
    let live = true;
    if (thread.kind === 'internal') return setSkills([]);
    void Promise.all(members.map((b) => rt.client.get<SkillInfo[]>(`/api/bots/${b.id}/skills`).catch(() => []))).then((lists) => {
      const unique = new Map(lists.flat().map((s) => [`${s.plugin ?? ''}:${s.name}`, s]));
      if (live) setSkills([...unique.values()].sort((a, b) => a.name.localeCompare(b.name)));
    });
    return () => {
      live = false;
    };
  }, [rt.client, thread.id, installed, enabled]);
  return skills;
}

/** What the model thought, as far as its provider shows it. Plain text, so nothing in it can load or link to anything. */
function Thinking({ note, live }: { note: Extract<Part, { type: 'note' }>; live: boolean }) {
  const plain = note.text.replace(/\*\*(.+?)\*\*/g, '$1').trim(); // OpenAI's summaries have bold titles
  return (
    <details className="thinking">
      <summary><b>Thinking</b>{note.started && (note.ended || live) ? <Elapsed from={note.started} to={note.ended} /> : null}<span>{plain.split('\n', 1)}</span></summary>
      <div>{plain}</div>
    </details>
  );
}

function applyEvent(list: Message[], e: ServerEvent): Message[] {
  if (e.type === 'message') return list.some((x) => x.id === e.message.id) ? list.map((x) => (x.id === e.message.id ? e.message : x)) : [...list, e.message];
  if (e.type !== 'delta' && e.type !== 'thinking') return list;
  return list.map((x) => {
    if (x.id !== e.messageId) return x;
    const parts = [...x.parts];
    const last = parts[parts.length - 1];
    if (e.type === 'thinking') {
      if (!e.started && last?.type === 'note') parts[parts.length - 1] = { ...last, text: last.text + e.text };
      else parts.push({ type: 'note', thinking: true, text: e.text, started: e.started });
    } else if (last?.type === 'text') parts[parts.length - 1] = { ...last, text: last.text + e.text };
    else parts.push({ type: 'text', text: e.text });
    return { ...x, parts };
  });
}

/** A loaded list with the events that came while it loaded, which it may or may not hold already. */
function catchUp(list: Message[], events: ServerEvent[]): Message[] {
  const whole = new Set<string>(); // messages that came in full: only to those can text be added without doubling it
  return events.reduce((l, e) => {
    if (e.type === 'message') whole.add(e.message.id);
    return (e.type === 'delta' || e.type === 'thinking') && !whole.has(e.messageId) ? l : applyEvent(l, e);
  }, list);
}

export function Chat({ rt, thread, onEditBot, onOpenThread, onNewThread, onInvite }: { rt: Runtime; thread: Thread; onEditBot: (id: string) => void; onOpenThread: (id: string) => void; onNewThread: (botId: string) => Promise<void>; onInvite: () => void }) {
  const [msgs, setMsgs] = useState<Message[] | null>(null);
  const meanwhile = useRef<ServerEvent[] | null>(null); // events since the messages began to load
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [sending, setSending] = useState(false);
  const [dropping, setDropping] = useState(false);
  const [err, setErr] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const members = thread.members.map((id) => rt.bots.find((b) => b.id === id)).filter(Boolean) as Bot[];
  const busy = rt.status.threads.includes(thread.id);
  const [caret, setCaret] = useState(0);
  const [pick, setPick] = useState(0);
  const [closed, setClosed] = useState(false);
  const listId = useId();
  const caretAfter = useRef<number | null>(null);
  const skills = useSkills(rt, thread, members);
  const menu = closed ? null : menuAt(draft, caret, thread.kind === 'group' ? members : [], skills);
  const active = menu ? Math.min(pick, menu.options.length - 1) : 0;
  const parent = rt.threads.find((t) => t.id === thread.parentId);
  const subs = rt.threads.filter((t) => t.parentId === thread.id && t.background);
  const stop = <button className="btn sm" onClick={() => rt.client.post(`/api/threads/${thread.id}/stop`)}><Icon name="stop" size={12} /> {subs.length + Number(busy) > 1 ? 'Stop all' : 'Stop'}</button>;

  // Before the browser paints: otherwise the last conversation's messages show under this one's title for a moment.
  useLayoutEffect(() => {
    setMsgs(null);
    setErr('');
    stick.current = true;
    const off = rt.subscribe((e) => {
      if ((e.type === 'message' ? e.message.threadId : e.type === 'delta' || e.type === 'thinking' ? e.threadId : '') !== thread.id) return;
      meanwhile.current?.push(e);
      setMsgs((cur) => cur && applyEvent(cur, e));
    });
    input.current?.focus();
    return off;
  }, [rt.client, rt.subscribe, thread.id]);

  // Again after the connection was lost: messages may have changed meanwhile.
  useEffect(() => {
    if (!rt.online) return;
    let live = true;
    const since: ServerEvent[] = (meanwhile.current = []);
    rt.client.get<Message[]>(`/api/threads/${thread.id}/messages`).then((m) => live && setMsgs(catchUp(m, since)), (e) => live && setErr(e.message)).finally(() => {
      if (meanwhile.current === since) meanwhile.current = null;
    });
    return () => {
      live = false;
    };
  }, [rt.client, thread.id, rt.online]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs, subs.length]);

  // Images load after layout; keep the view pinned to the bottom when they do.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onLoad = () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    };
    el.addEventListener('load', onLoad, true);
    return () => el.removeEventListener('load', onLoad, true);
  }, []);

  const send = async () => {
    const text = draft.trim();
    if (sending || (!text && !files.length)) return;
    setDraft('');
    setFiles([]);
    setErr('');
    setSending(files.length > 0);
    stick.current = true;
    try {
      const sent = await Promise.all(files.map((f) => rt.client.attach(thread.id, f.file, f.pasted)));
      await rt.client.post(`/api/threads/${thread.id}/messages`, { text, files: sent.map((f) => f.id) });
    } catch (e: any) {
      setErr(e.message);
      setDraft((now) => now || text);
      setFiles((now) => [...files, ...now]);
    } finally {
      setSending(false);
    }
  };

  const attach = (more: DraftFile[] | null) => {
    const all = [...files, ...(more ?? [])];
    const why = more ? refusal(all) : 'A folder cannot be attached. Attach the files in it, or a zip of it.';
    setErr(why);
    if (!why) setFiles(all);
    input.current?.focus();
  };
  const readOnly = thread.kind === 'internal';
  const drop = {
    onDragOver: (e: DragEvent) => !readOnly && e.dataTransfer.types.includes('Files') && setDropping(true),
    onDragLeave: (e: DragEvent) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDropping(false),
    onDrop: (e: DragEvent) => {
      setDropping(false);
      if (!readOnly && e.dataTransfer.types.includes('Files')) attach(droppedFiles(e.dataTransfer));
    },
  };

  const insert = (o: Option) => {
    if (!menu) return;
    const at = menu.start + o.insert.length + 1;
    caretAfter.current = at;
    setDraft(draft.slice(0, menu.start) + o.insert + ' ' + draft.slice(caret));
    setCaret(at);
    input.current?.focus();
  };

  useLayoutEffect(() => {
    if (caretAfter.current === null) return;
    input.current?.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  }, [draft]);

  useEffect(() => {
    if (menu) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [listId, active, draft, !menu]);

  const mid = midReply(msgs ?? []);
  const kind = thread.parentId ? 'Subagent' : { dm: 'Direct message', chat: 'Thread', group: 'Group chat', routine: 'Routine runs', internal: 'Bot-to-bot delegation' }[thread.kind];
  return (
    <div className={`chat ${dropping ? 'dropping' : ''}`} {...drop}>
      <header className="chat-head">
        <div className="chat-title">
          <h1>{thread.title}</h1>
          <span>{kind} · runs on {rt.info?.name ?? rt.conn.name}</span>
          {thread.untrustedSince && (
            <span className="badge" title={`Since ${new Date(thread.untrustedSince).toLocaleString()}. Teammates ask, or let an AI check look, before acting on it${thread.guardOff ? ' (turned off for this conversation)' : ''}.`}>
              Contains outside content{thread.guardOff ? ' · checks off' : ''}
            </span>
          )}
        </div>
        <div className="members">
          {(thread.kind === 'dm' || thread.kind === 'chat') && (
            <button className="btn sm" onClick={() => onNewThread(thread.members[0]).catch((e) => setErr(e.message))} title={`Talk with ${members[0]?.name} about something else, with its own history`}><Icon name="plus" size={12} /> New thread</button>
          )}
          {(thread.kind === 'chat' || thread.kind === 'group') && (
            <button className="btn sm" disabled={!rt.bots.some((b) => !thread.members.includes(b.id))} onClick={onInvite} title={rt.bots.some((b) => !thread.members.includes(b.id)) ? 'Bring another teammate into this conversation' : 'All your teammates are here'}><Icon name="users" size={12} /> Invite</button>
          )}
          {parent && <button className="btn sm" onClick={() => onOpenThread(parent.id)} title={`Open “${parent.title}”`}>Parent chat</button>}
          {members.map((b) => (
            <button key={b.id} className="member" onClick={() => onEditBot(b.id)} title={`${b.name} — ${b.role}`}>
              <Avatar bot={b} size={24} status={rt.status.bots[b.id]} />
              {members.length < 4 && <span>{b.name}</span>}
            </button>
          ))}
        </div>
      </header>

      <div className="messages" ref={scroller} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {msgs?.length === 0 && (
          <div className="empty-chat">
            <Avatar bot={members[0]} size={48} />
            <p>{thread.kind === 'group'
              ? `Give the team a goal. ${members[0]?.name} leads by default; @mention anyone to pull them in.`
              : `Give ${members[0]?.name} something to do. It works on its own computer and reports back.`}</p>
          </div>
        )}
        {msgs?.map((m, i) => (
          <Fragment key={m.id}>
            {thread.summary?.count === i && i > 0 && <div className="divider"><span>Teammates see a summary of everything above this line</span></div>}
            <MessageRow m={m} mid={mid.get(m.id)} rt={rt} bot={rt.bots.find((b) => b.id === m.author.id)} onOpenThread={onOpenThread} />
          </Fragment>
        ))}
      </div>

      {readOnly ? (
        <div className="composer-note">{thread.parentId ? `This thread shows a subagent working for ${members[0]?.name ?? 'a teammate'}.` : 'This thread shows teammates delegating to each other.'} It's read-only.</div>
      ) : (
        <div className="composer">
          {err && <div className="note error">{err}</div>}
          {subs.length > 0 && (
            <div className="note subs">
              <span role="status">{subs.length} subagent{subs.length > 1 ? 's' : ''} working in the background{subs.some((t) => rt.status.bots[t.members[0]] === 'approval') && <b> · may need approval</b>}</span>
              <div>
                {subs.map((t) => <button key={t.id} className="chip" onClick={() => onOpenThread(t.id)} title={`Open “${t.title}”`}>{t.title}</button>)}
              </div>
              {stop}
            </div>
          )}
          <DraftFiles files={files} onRemove={(f) => setFiles(files.filter((x) => x !== f))} />
          <div className="composer-box">
            {menu && (
              <div className={`mention-menu ${menu.kind}`} role="listbox" id={listId} aria-label={menu.kind === 'mention' ? 'Teammates' : 'Skills'}>
                {menu.options.map((o, i) => (
                  <div key={o.insert} id={`${listId}-${i}`} role="option" aria-selected={i === active} className={i === active ? 'on' : ''} onMouseDown={(e) => e.preventDefault()} onMouseMove={() => setPick(i)} onClick={() => insert(o)}>
                    {o.bot && <Avatar bot={o.bot} size={20} />}
                    <span>{o.label}</span>
                    <small title={o.note}>{o.note}</small>
                  </div>
                ))}
              </div>
            )}
            <label className="btn ghost sm attach" title="Attach files. You can also drop them here, or paste a screenshot.">
              <Icon name="clip" size={16} />
              <input type="file" multiple aria-label="Attach files" onChange={(e) => {
                attach([...(e.target.files ?? [])].map((file) => ({ file, pasted: false })));
                e.target.value = ''; // so that the same file can be picked again
              }} />
            </label>
            <textarea
              ref={input}
              onPaste={(e) => {
                const pasted = pastedFiles(e.clipboardData);
                if (!pasted.length) return;
                e.preventDefault();
                attach(pasted);
              }}
              rows={1}
              value={draft}
              placeholder={busy ? `Message ${thread.kind === 'group' ? 'the team' : members[0]?.name ?? ''}: add something now, it is read at the next step` : thread.kind === 'group' ? 'Message the team — @mention to address someone' : `Message ${members[0]?.name ?? ''}`}
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={!!menu}
              aria-controls={menu ? listId : undefined}
              aria-activedescendant={menu ? `${listId}-${active}` : undefined}
              onChange={(e) => {
                setDraft(e.target.value);
                setCaret(e.target.selectionStart);
                setPick(0);
                setClosed(false);
              }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              onBlur={() => setClosed(true)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (menu) {
                  const n = menu.options.length;
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    setPick((active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
                    return;
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault();
                    insert(menu.options[active]);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setClosed(true);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            {busy && !subs.length && stop}
            <button className="btn primary sm" disabled={sending || !(draft.trim() || files.length)} onClick={send} aria-label="Send"><Icon name="send" size={14} /></button>
          </div>
        </div>
      )}
    </div>
  );
}
