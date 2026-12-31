import { useEffect, useState } from 'react';
import { Client, TEMPLATES, usd, type Bot, type Conn, type PluginInfo, type Runtime, type UiConfig } from './api';
import { newAvatarSeed } from './robot';
import { ProjectModal, useProjects } from './Projects';
import { ask, Avatar, Field, Icon } from './ui';

const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#14b8a6'];
const TOOL_INFO: [keyof Bot['tools'], string, string][] = [
  ['shell', 'Terminal', 'Run shell commands on its computer'],
  ['files', 'Files', 'Read and write files in its workspace and projects'],
  ['web', 'Web', 'Read web pages, and search once a service is set up in Settings'],
  ['browser', 'Browser', 'Drive a headless browser (needs Playwright on the host)'],
  ['mcp', 'Connectors', 'Use the MCP servers in Settings and those of its plugins'],
  ['team', 'Delegation', 'Ask other teammates for help'],
  ['teamMemory', 'Team memory writer', 'Trusted to add notes to the shared team memory'],
];
const POLICIES: [Bot['policy'], string, string][] = [
  ['ask', 'Ask first', 'Pauses for your approval before commands, file changes and connector calls. Best on your own computer.'],
  ['review', 'Ask when unsure', 'An AI check, by this teammate\'s own model, approves actions that are clearly safe and part of your request, and asks you when it is unsure or something looks suspicious.'],
  ['auto', 'Autonomous', 'Acts without asking. Best on a dedicated VM, and for routines that must never wait for you.'],
  ['readonly', 'Read-only', 'Can read, browse and think, but cannot run commands or change anything.'],
];

type Draft = Omit<Bot, 'id' | 'createdAt'>;
const blank = (rt: Runtime): Draft => ({
  name: '', role: '', instructions: '', color: COLORS[rt.bots.length % COLORS.length], avatar: newAvatarSeed(),
  providerId: rt.config?.providers[0]?.id || '', model: rt.config?.providers[0]?.models[0] || '',
  policy: 'ask', isolation: rt.info?.sandbox.available ? 'container' : 'host',
  tools: { shell: true, files: true, web: true, browser: false, mcp: true, team: true, teamMemory: false },
  plugins: [],
  projects: [],
});

export function BotEditor({ rt, botId, others, onDone, onChat }: { rt: Runtime; botId: string | null; others: Conn[]; onDone: () => void; onChat: (bot: Bot) => void }) {
  const existing = rt.bots.find((b) => b.id === botId);
  const withDefaults = (b: Bot): Draft => ({ ...b, isolation: b.isolation ?? 'host', tools: { ...blank(rt).tools, ...b.tools }, plugins: b.plugins ?? [], projects: b.projects ?? [] });
  const [d, setD] = useState<Draft>(existing ? withDefaults(existing) : blank(rt));
  const [otherModel, setOtherModel] = useState(false);
  const [err, setErr] = useState('');
  const [note, setNote] = useState('');
  const [memory, setMemory] = useState<string | null>(null);
  const [addingProject, setAddingProject] = useState(false);
  const projects = useProjects(rt)?.projects;
  const [files, setFiles] = useState<{ name: string; dir: boolean; size: number }[]>([]);
  useEffect(() => {
    setD(existing ? withDefaults(existing) : blank(rt));
    setOtherModel(false);
    setErr('');
    setNote('');
    setMemory(null);
    if (!existing) return;
    rt.client.text(`/api/bots/${existing.id}/file?path=MEMORY.md`).then((t) => setMemory(t ?? ''), () => setMemory(''));
    rt.client.get(`/api/bots/${existing.id}/files`).then(setFiles, () => setFiles([]));
  }, [botId, rt.client]);

  const set = (patch: Partial<Draft>) => setD((x) => ({ ...x, ...patch }));
  const provider = rt.config?.providers.find((p) => p.id === d.providerId);
  const models = provider?.models ?? [];
  const typeModel = otherModel || !models.includes(d.model);

  const saveBot = async () => {
    setErr('');
    setNote('');
    try {
      const body = { ...d, effort: d.effort ?? '', monthlyLimit: d.monthlyLimit ?? '' }; // '' tells the server to clear it
      const saved = existing ? await rt.client.put<Bot>(`/api/bots/${existing.id}`, body) : await rt.client.post<Bot>('/api/bots', body);
      if (existing && memory !== null) await rt.client.put(`/api/bots/${existing.id}/memory`, { text: memory });
      await rt.reload();
      if (existing) setNote('Saved.');
      else onChat(saved);
    } catch (e: any) {
      setErr(e.message);
    }
  };
  const remove = async () => {
    if (!existing || !(await ask(`Remove ${existing.name}?`, 'Remove', 'Its chats and routines are deleted; its workspace files stay on disk.'))) return;
    await rt.client.del(`/api/bots/${existing.id}`);
    onDone();
  };
  const copyTo = async (conn: Conn) => {
    setErr('');
    setNote('');
    try {
      const target = new Client(conn);
      const cfg = await target.get<UiConfig>('/api/config');
      const match = cfg.providers.find((p) => p.id === d.providerId || p.name === provider?.name);
      const there = await target.get<PluginInfo[]>('/api/plugins').catch(() => []);
      const plugins = (d.plugins ?? []).filter((n) => there.some((p) => p.name === n));
      const missing = (d.plugins ?? []).filter((n) => !plugins.includes(n));
      await target.post('/api/bots', { ...d, projects: undefined, plugins, avatar: d.avatar || existing?.id, providerId: match?.id ?? cfg.providers[0]?.id ?? '', policy: 'auto' });
      setNote(`Copied to ${conn.name}${match ? '' : ' — pick a model provider for it there'}. It starts with a fresh workspace and memory${projects?.some((p) => p.everyone || d.projects?.includes(p.id)) ? ', and without its projects, which are on this runtime' : ''}.${missing.length ? ` Not installed there: ${missing.join(', ')}. Add them in Settings there, then turn them on in its profile.` : ''}`);
    } catch (e: any) {
      setErr(`Copy failed: ${e.message}`);
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <Avatar name={d.name || '?'} bot={{ ...(d as Bot) }} size={40} />
        <div>
          <h1>{existing ? existing.name : 'New teammate'}</h1>
          <span>{existing ? `Lives on ${rt.info?.name}` : `Will run on ${rt.info?.name ?? rt.conn.name}`}</span>
        </div>
        <div className="spacer" />
        {existing && <button className="btn" onClick={() => onChat(existing)}><Icon name="chat" size={14} /> Message</button>}
      </header>

      {!existing && (
        <section>
          <h3>Start from a template</h3>
          <div className="chips">
            {TEMPLATES.filter((t) => !rt.bots.some((b) => b.name === t.name)).map((t) => (
              <button key={t.name} className={`chip ${d.role === t.role ? 'on' : ''}`} onClick={() => set({ name: t.name, role: t.role, instructions: t.instructions, tools: { ...d.tools, ...t.tools } })}>
                {t.role}
              </button>
            ))}
          </div>
        </section>
      )}

      <section className="grid2">
        <Field label="Name" hint="Teammates @mention each other by this name.">
          <input value={d.name} onChange={(e) => set({ name: e.target.value.replace(/[^\w-]/g, '') })} placeholder="Ada" />
        </Field>
        <Field label="Role">
          <input value={d.role} onChange={(e) => set({ role: e.target.value })} placeholder="Software engineer" />
        </Field>
      </section>
      <section>
        <Field label="Instructions" hint="How this teammate should work: responsibilities, standards, things to avoid.">
          <textarea rows={5} value={d.instructions} onChange={(e) => set({ instructions: e.target.value })} />
        </Field>
        <div className="swatches">
          {COLORS.map((c) => <button key={c} className={c === d.color ? 'on' : ''} style={{ background: c }} onClick={() => set({ color: c })} aria-label={`Colour ${c}`} />)}
          <button className="btn sm" onClick={() => set({ avatar: newAvatarSeed() })}>Randomize avatar</button>
        </div>
      </section>

      <section>
        <h3>Model</h3>
        {rt.config?.providers.length ? (
          <div className="grid2">
            <Field label="Provider">
              <select value={d.providerId} onChange={(e) => { setOtherModel(false); set({ providerId: e.target.value, model: rt.config!.providers.find((p) => p.id === e.target.value)?.models[0] || '' }); }}>
                {!provider && <option value="">Choose…</option>}
                {rt.config.providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Model" hint={models.length ? "Pick from the provider's list, or choose Other to type any model id." : 'This provider lists no models. Type a model id, or add some in Settings.'}>
              {models.length > 0 && (
                <select value={typeModel ? '' : d.model} onChange={(e) => { setOtherModel(!e.target.value); set({ model: e.target.value }); }}>
                  {models.map((m) => <option key={m} value={m}>{m}</option>)}
                  <option value="">Other…</option>
                </select>
              )}
              {typeModel && <input list="models" value={d.model} onChange={(e) => set({ model: e.target.value })} placeholder="model id" aria-label="Model id" />}
              <datalist id="models">{models.map((m) => <option key={m} value={m} />)}</datalist>
            </Field>
            <Field
              label="Effort"
              hint="How hard the model thinks before acting. Higher is slower and costs more. Claude Opus 5.5 and 5.6, Sonnet 5.6 and Haiku 5.5 default to Medium; other models may ignore or reject this."
            >
              <select value={d.effort ?? ''} onChange={(e) => set({ effort: (e.target.value || undefined) as Bot['effort'] })}>
                <option value="">Model default</option>
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
                <option value="xhigh">Extra high</option>
                <option value="max">Max</option>
              </select>
            </Field>
          </div>
        ) : (
          <p className="note">No model provider on this runtime yet — add one in Settings first.</p>
        )}
      </section>

      <section>
        <h3>Autonomy</h3>
        <div className="radio-cards">
          {POLICIES.map(([id, title, desc]) => (
            <label key={id} className={d.policy === id ? 'on' : ''}>
              <input type="radio" name="policy" checked={d.policy === id} onChange={() => set({ policy: id })} />
              <strong>{title}</strong>
              <span>{desc}</span>
            </label>
          ))}
        </div>
      </section>

      <section>
        <label className="check guard-check">
          <input type="checkbox" checked={d.guard !== false} onChange={(e) => set({ guard: e.target.checked })} />
          <span>
            <strong>Ask before acting on outside content.</strong> Once a conversation includes a web page, browser output or connector
            results, ask before commands, file changes, connector calls, memory, routines or delegation — even when Autonomous.
            With “Ask when unsure”, the AI check looks at these too and asks you only when it is unsure.
            Protects against instructions hidden in that content.
          </span>
        </label>
      </section>

      <section>
        <h3>Where it runs</h3>
        <div className="radio-cards">
          <label className={d.isolation === 'container' ? 'on' : ''}>
            <input type="radio" name="isolation" checked={d.isolation === 'container'} onChange={() => set({ isolation: 'container' })} />
            <strong>Own container</strong>
            <span>Commands run in a private container that sees only this teammate's workspace and its projects below, not your other files or other teammates.</span>
          </label>
          <label className={d.isolation === 'host' ? 'on' : ''}>
            <input type="radio" name="isolation" checked={d.isolation === 'host'} onChange={() => set({ isolation: 'host' })} />
            <strong>Host</strong>
            <span>Commands run directly on {rt.info?.name} as the runtime's user, with access to everything that user has.</span>
          </label>
        </div>
        {d.isolation === 'container' && !rt.info?.sandbox.available && <div className="note error">No container engine is running on {rt.info?.name}. Until Docker or Podman is started there, this teammate's commands will fail rather than run on the host.</div>}
        {d.isolation === 'host' && d.policy === 'auto' && <div className="note">Autonomous on the host: this teammate can run any command as your user without asking. Prefer a container, or a dedicated VM.</div>}
      </section>

      {projects && (
        <section>
          <div className="row-head"><h3>Projects</h3><button className="btn sm" onClick={() => setAddingProject(true)}><Icon name="plus" size={12} /> Add project</button></div>
          <p className="lede">
            Folders on {rt.info?.name ?? rt.conn.name} that this teammate works in. Without any, it has only its own private workspace.
            {d.isolation === 'container' && ' They become visible in its container. When you change this list, the container is rebuilt: what it holds outside /workspace and the projects is reset, such as programs installed there.'}
          </p>
          <div className="toggles">
            {projects.map((p) => (
              <label key={p.id}>
                <input type="checkbox" checked={p.everyone || !!d.projects?.includes(p.id)} disabled={p.everyone}
                  onChange={(e) => set({ projects: [...(d.projects ?? []).filter((id) => id !== p.id), ...(e.target.checked ? [p.id] : [])] })} />
                <span><strong>{p.name}</strong>{p.everyone ? 'Every teammate works on it' : p.dir}</span>
              </label>
            ))}
          </div>
          {addingProject && (
            <ProjectModal rt={rt} self={{ id: existing?.id, name: d.name }} onClose={() => setAddingProject(false)}
              onSaved={(p, picked) => picked && setD((x) => ({ ...x, projects: [...(x.projects ?? []), p.id] }))} />
          )}
        </section>
      )}

      <section>
        <h3>Spending</h3>
        <div className="grid2">
          <Field
            label="Monthly limit (USD)"
            hint={existing
              ? rt.spend?.unpricedBots.includes(existing.id)
                ? `No price is known for ${existing.model}, so its spending isn't counted and this limit can't apply. Add a price under Settings → the provider.`
                : `Spent this month: ${usd(rt.spend?.bots[existing.id] ?? 0)}. At the limit, ${existing.name} stops and says why. Leave empty for no limit.`
              : 'At the limit, this teammate stops and says why. Leave empty for no limit.'}
          >
            <input type="number" min={0} step={1} value={d.monthlyLimit ?? ''} placeholder="No limit"
              onChange={(e) => set({ monthlyLimit: e.target.value === '' ? undefined : Number(e.target.value) })} />
          </Field>
        </div>
      </section>

      <section>
        <h3>Capabilities</h3>
        <div className="toggles">
          {TOOL_INFO.map(([k, title, desc]) => (
            <label key={k}>
              <input type="checkbox" checked={d.tools[k]} onChange={(e) => set({ tools: { ...d.tools, [k]: e.target.checked } })} />
              <span><strong>{title}</strong>{desc}</span>
            </label>
          ))}
        </div>
        {rt.config?.providers.find((p) => p.id === d.providerId)?.kind === 'copilot' && (
          <>
            <div className="radio-cards">
              <label className={d.toolset === 'copilot' ? '' : 'on'}>
                <input type="radio" name="toolset" checked={d.toolset !== 'copilot'} onChange={() => set({ toolset: 'crew' })} />
                <strong>Crew's tools</strong>
                <span>Terminal and files work as for your other teammates, in a container too.</span>
              </label>
              <label className={d.toolset === 'copilot' ? 'on' : ''}>
                <input type="radio" name="toolset" checked={d.toolset === 'copilot'} onChange={() => set({ toolset: 'copilot' })} />
                <strong>Copilot's tools</strong>
                <span>Copilot's own terminal, file and search tools and its to-do list. Crew still checks each call as set under Autonomy.</span>
              </label>
            </div>
            {d.toolset === 'copilot' && d.isolation === 'container' && <div className="note">Copilot's tools can't run in a container, so this teammate uses Crew's until you choose “Host” above.</div>}
          </>
        )}
      </section>

      {rt.plugins.length > 0 && (
        <section>
          <h3>Skills and plugins</h3>
          <div className="toggles">
            {rt.plugins.map((p) => (
              <label key={p.name}>
                <input type="checkbox" checked={!!d.plugins?.includes(p.name)}
                  onChange={(e) => set({ plugins: [...(d.plugins ?? []).filter((n) => n !== p.name), ...(e.target.checked ? [p.name] : [])] })} />
                <span><strong>{p.title}</strong>{p.description}</span>
              </label>
            ))}
          </div>
        </section>
      )}

      {existing && memory !== null && (
        <section>
          <h3>Memory</h3>
          <Field label="What this teammate remembers across conversations (MEMORY.md)">
            <textarea rows={4} value={memory} onChange={(e) => setMemory(e.target.value)} placeholder="Nothing yet. It adds notes here as it learns your preferences; you can edit them." />
          </Field>
          <h3>Workspace</h3>
          {files.length ? (
            <ul className="files">
              {files.map((f) => (
                <li key={f.name}>
                  {f.dir ? <span>{f.name}/</span> : <a href={rt.client.fileUrl(existing.id, f.name)} target="_blank" rel="noreferrer">{f.name}</a>}
                  {!f.dir && <small>{f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`}</small>}
                </li>
              ))}
            </ul>
          ) : <p className="note">Empty so far.</p>}
        </section>
      )}

      {err && <div className="note error">{err}</div>}
      {note && <div className="note ok">{note}</div>}
      <footer className="page-foot">
        <button className="btn primary" onClick={saveBot} disabled={!d.name}>{existing ? 'Save changes' : 'Add teammate'}</button>
        {!existing && <button className="btn ghost" onClick={onDone}>Cancel</button>}
        {existing && others.length > 0 && (
          <select className="btn" value="" onChange={(e) => { const c = others.find((o) => o.id === e.target.value); if (c) void copyTo(c); }}>
            <option value="">Copy to another runtime…</option>
            {others.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
        )}
        <div className="spacer" />
        {existing && <button className="btn danger" onClick={remove}><Icon name="trash" size={14} /> Remove</button>}
      </footer>
    </div>
  );
}
