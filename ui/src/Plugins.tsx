import { Fragment, useId, useState } from 'react';
import type { PluginInfo, PluginInstall, Runtime } from './api';
import { ask, Field, Icon, Modal } from './ui';

const SUGGESTED = [
  { name: 'pstack', title: 'pstack', note: "poteto's skills for building and reviewing software", source: 'https://github.com/cursor/plugins/tree/main/pstack' },
  { name: 'cursor-team-kit', title: 'Cursor Team Kit', note: 'pstack uses some of its skills', source: 'https://github.com/cursor/plugins/tree/main/cursor-team-kit' },
];

/** Signing in to one of a plugin's servers. The user sees where they will sign in, and who gets the access, before they go there. */
function SignIn({ rt, plugin, server }: { rt: Runtime; plugin: PluginInfo; server: PluginInfo['servers'][number] }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [go, setGo] = useState<{ url: string; site: string; server: string } | null>(null);
  const path = `/api/plugins/${encodeURIComponent(plugin.name)}/servers/${encodeURIComponent(server.name)}/sign-in`;
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr('');
    try {
      await fn();
    } catch (e: any) {
      setErr(e.message);
    }
    setBusy(false);
  };
  const start = () => run(async () => setGo(await rt.client.post(path, { at: new URL(rt.conn.url, location.href).href })));
  const signOut = () => run(async () => { await rt.client.del(path); await rt.reload(); });
  const label = server.signIn === 'again' ? 'Sign in again' : 'Sign in';
  return (
    <div className="sign-in">
      <div>
        <span>{server.name}: {server.signIn === 'out' ? 'not signed in' : server.signIn === 'again' ? 'wants more access' : 'signed in'}</span>
        {server.signIn !== 'in' && !go && <button className="btn sm" disabled={busy} onClick={start} aria-label={`${label} to ${server.name}`}>{busy ? 'Preparing…' : label}</button>}
        {server.signIn !== 'out' && <button className="btn sm" disabled={busy} onClick={signOut} aria-label={`Sign out of ${server.name}`}>Sign out</button>}
      </div>
      {go && (
        <div className="note">
          <p>You sign in at <strong>{go.site}</strong>, in your browser. <strong>{go.server}</strong> then gets the access you allow there, for every teammate that uses this plugin.</p>
          <a className="btn sm primary" href={go.url} target="_blank" rel="noopener noreferrer">Go to {go.site}</a>
          <button className="btn sm" onClick={() => setGo(null)}>Cancel</button>
        </div>
      )}
      {err && <small className="wrap bad" role="alert">{err}</small>}
    </div>
  );
}

/** What a plugin runs or calls, and only once the user lets it. */
const KINDS = [
  {
    key: 'hooksOn', one: 'hook', title: 'Hooks', allow: 'Let these hooks run',
    list: (p: PluginInfo) => p.hooks.map((h) => [h.event, h.command]),
    about: "These are the plugin's own commands, and updating the plugin can change them. Crew runs them on the computer of every teammate that uses the plugin, without asking each time. For a teammate set to Host, that is this runtime's computer.",
  },
  {
    key: 'serversOn', one: 'MCP server', title: 'MCP servers', allow: 'Let these servers run',
    list: (p: PluginInfo) => (p.servers ?? []).map((s) => [s.name, s.runs]), // a remote runtime can be older than this UI
    about: "These give teammates more tools, and updating the plugin can change them. Crew runs a command on the computer of every teammate that uses the plugin. For a teammate set to Host, that is this runtime's computer. A URL gets whatever the teammate sends it.",
  },
] as const;
type Kind = (typeof KINDS)[number];
const kindsOf = (p: PluginInfo) => KINDS.filter((k) => k.list(p).length > 0);

const contents = (p: PluginInfo) =>
  ([[p.skills.length, 'skill'], [p.agents.length, 'subagent'], [p.rules.length, 'rule'], ...KINDS.map((k) => [k.list(p).length, k.one] as const)] as const)
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}${n === 1 ? '' : 's'}`)
    .join(', ') || 'Nothing Crew can use';

/** Everything of a kind that a plugin runs or calls, what allowing it means, and the switch that does. */
function Allow({ plugin, kind, on, onChange }: { plugin: PluginInfo; kind: Kind; on: boolean; onChange: (on: boolean) => void }) {
  const about = useId();
  return (
    <div className="allow">
      <dl>{kind.list(plugin).map(([name, runs], i) => <Fragment key={i}><dt>{name}</dt><dd><code>{runs}</code></dd></Fragment>)}</dl>
      <p className="lede" id={about}>{kind.about}</p>
      <label className="check"><input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} aria-describedby={about} />{kind.allow}</label>
    </div>
  );
}

type Step = { at: 'source' } | { at: 'choose'; source: string; from: { name: string; description: string }[] } | { at: 'installed'; plugin: PluginInfo };

function PluginModal({ rt, onClose }: { rt: Runtime; onClose: () => void }) {
  const [step, setStep] = useState<Step>({ at: 'source' });
  const [source, setSource] = useState('');
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const install = async (src: string, entry?: string) => {
    setBusy(entry ?? src);
    setErr('');
    try {
      const r = await rt.client.post<PluginInstall>('/api/plugins', { source: src, entry });
      if ('choose' in r) setStep({ at: 'choose', source: src, from: r.choose });
      else {
        await rt.reload();
        setStep({ at: 'installed', plugin: r.installed });
      }
    } catch (e: any) {
      setErr(e.message === 'Not found' ? 'This runtime is too old for plugins. Update it first.' : e.message);
    }
    setBusy('');
  };
  if (step.at === 'installed') return <EnableModal rt={rt} plugin={step.plugin} onClose={onClose} />;
  const error = err && <div className="note error">{err}</div>;
  if (step.at === 'choose') {
    const q = filter.trim().toLowerCase();
    const named = step.from.filter((p) => p.name.toLowerCase().includes(q));
    const shown = [...named, ...step.from.filter((p) => !named.includes(p) && p.description.toLowerCase().includes(q))];
    return (
      <Modal title="Choose a plugin" onClose={onClose}>
        <Field label={`This source has ${step.from.length} plugins`}><input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter by name or description" autoFocus /></Field>
        {error}
        <ul className="list pick-list">
          {shown.map((p) => (
            <li key={p.name}>
              <div><strong>{p.name}</strong><small title={p.description}>{p.description}</small></div>
              <button className="btn sm" disabled={!!busy} onClick={() => install(step.source, p.name)} aria-label={`Install ${p.name}`}>{busy === p.name ? 'Installing…' : 'Install'}</button>
            </li>
          ))}
          {!shown.length && <li className="empty">No plugins match.</li>}
        </ul>
        <footer className="page-foot"><button className="btn" disabled={!!busy} onClick={() => { setErr(''); setFilter(''); setStep({ at: 'source' }); }}>Back</button></footer>
      </Modal>
    );
  }
  const src = source.trim();
  return (
    <Modal title="Add a plugin" onClose={onClose}>
      <p className="lede">A plugin's instructions steer the teammates that use it, so install only ones you trust.</p>
      <Field label="Source" hint="A GitHub link, owner/repo, any git URL, or a folder on the runtime's computer.">
        <div className="token-row">
          <input value={source} onChange={(e) => setSource(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && src && !busy && void install(src)} placeholder="https://github.com/owner/repo" autoFocus />
          <button className="btn primary" disabled={!src || !!busy} onClick={() => install(src)}>{busy && busy === src ? 'Installing…' : 'Install'}</button>
        </div>
      </Field>
      {error}
      <span className="field-label">Suggested</span>
      <ul className="list">
        {SUGGESTED.map((s) => {
          const have = rt.plugins.some((p) => p.name === s.name);
          return (
            <li key={s.name}>
              <div><strong>{s.title}</strong><small>{s.note}</small></div>
              <button className="btn sm" disabled={have || !!busy} onClick={() => install(s.source)} aria-label={`Install ${s.title}`}>{have ? 'Installed' : busy === s.source ? 'Installing…' : 'Install'}</button>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

function EnableModal({ rt, plugin, onClose }: { rt: Runtime; plugin: PluginInfo; onClose: () => void }) {
  const uses = (id: string) => !!rt.bots.find((b) => b.id === id)?.plugins?.includes(plugin.name);
  const [picked, setPicked] = useState(() => rt.bots.map((b) => b.id).filter(uses));
  const [allowed, setAllowed] = useState({ hooksOn: !!plugin.hooksOn, serversOn: !!plugin.serversOn });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      for (const b of rt.bots) {
        const on = picked.includes(b.id);
        if (on === uses(b.id)) continue;
        const others = (b.plugins ?? []).filter((n) => n !== plugin.name);
        await rt.client.put(`/api/bots/${b.id}`, { plugins: on ? [...others, plugin.name] : others });
      }
      for (const { key } of KINDS) if (allowed[key] !== !!plugin[key]) await rt.client.put(`/api/plugins/${encodeURIComponent(plugin.name)}`, { [key]: allowed[key] });
      await rt.reload();
      onClose();
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`${plugin.title} is installed`} onClose={onClose}>
      <p className="lede">{contents(plugin)}. No teammate uses a plugin until you turn it on, here or in the teammate's profile. Then type / in its chat to pick a skill.</p>
      <span className="field-label">Turn it on for</span>
      <div className="toggles">
        {rt.bots.map((b) => (
          <label key={b.id}>
            <input type="checkbox" checked={picked.includes(b.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />
            <span><strong>{b.name}</strong>{b.role}</span>
          </label>
        ))}
      </div>
      {!rt.bots.length && <p className="note">No teammates on this runtime yet.</p>}
      {kindsOf(plugin).map((k) => <Fragment key={k.key}><span className="field-label">{k.title}</span><Allow plugin={plugin} kind={k} on={allowed[k.key]} onChange={(on) => setAllowed({ ...allowed, [k.key]: on })} /></Fragment>)}
      {err && <div className="note error">{err}</div>}
      <footer className="page-foot"><button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Done'}</button></footer>
    </Modal>
  );
}

export function Plugins({ rt }: { rt: Runtime }) {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState('');
  const [shown, setShown] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (p: PluginInfo, doing: 'update' | 'change' | 'remove', fn: () => Promise<string>) => {
    setBusy(p.name);
    setNote(null);
    try {
      const text = await fn();
      await rt.reload();
      setNote({ ok: true, text });
    } catch (e: any) {
      setNote({ ok: false, text: `Could not ${doing} ${p.title}: ${e.message}` });
    }
    setBusy('');
  };
  const update = (p: PluginInfo) =>
    run(p, 'update', async () => {
      const now = await rt.client.post<PluginInfo>(`/api/plugins/${encodeURIComponent(p.name)}/update`);
      if (now.commit && now.commit === p.commit) return `${p.title} is up to date.`;
      const changed = KINDS.filter((k) => now[k.key] && JSON.stringify(k.list(now)) !== JSON.stringify(k.list(p)));
      return `${p.title} was updated.${changed.map((k) => ` Its ${k.one}s changed and are still on.`).join('')}`;
    });
  const allow = (p: PluginInfo, kind: Kind, on: boolean) =>
    run(p, 'change', async () => {
      await rt.client.put(`/api/plugins/${encodeURIComponent(p.name)}`, { [kind.key]: on });
      return `${kind.title} of ${p.title} are ${on ? 'on' : 'off'}.`;
    });
  const remove = async (p: PluginInfo) => {
    if (!(await ask(`Remove ${p.title}?`, 'Remove', 'Teammates that use it lose its skills, subagents, rules, hooks and MCP servers.'))) return;
    void run(p, 'remove', async () => {
      await rt.client.del(`/api/plugins/${encodeURIComponent(p.name)}`);
      return `${p.title} was removed.`;
    });
  };
  return (
    <section>
      <div className="row-head"><h3>Plugins</h3><button className="btn sm" onClick={() => setAdding(true)}><Icon name="plus" size={12} /> Add plugin</button></div>
      <p className="lede">Skills, subagents, rules, hooks and MCP servers for teammates, in the Cursor plugin format. Turn a plugin on for each teammate that should use it. Its hooks and MCP servers stay off until you let them run here.</p>
      <ul className="list">
        {rt.plugins.map((p) => {
          const from = p.entry ? `${p.source} · ${p.entry}` : p.source;
          return (
            <li key={p.name}>
              <div>
                <strong>{p.title}{p.version && <small> v{p.version.replace(/^v/, '')}</small>}</strong>
                <small className="wrap">{contents(p)}</small>
                <small title={from}>{from}</small>
                {p.ignored.length > 0 && <small className="wrap">Not used by Crew: {p.ignored.join(', ')}</small>}
                {p.hookError && <small className="wrap bad">Last hook failure: {p.hookError}</small>}
                {p.servers?.map((s) => s.error && <small key={s.name} className="wrap bad">MCP server {s.name}: {s.error}</small>)}
                {p.serversOn && p.servers.map((s) => s.signIn && <SignIn key={`${s.name} ${s.signIn}`} rt={rt} plugin={p} server={s} />)}
                <div className="allow-btns">
                  {kindsOf(p).map((k) => {
                    const [id, on] = [`${p.name} ${k.key}`, p[k.key] ? 'on' : 'off'];
                    return <button key={id} className="btn sm" onClick={() => setShown(shown === id ? '' : id)} aria-expanded={shown === id} aria-label={`${k.title} of ${p.title}: ${on}`}><span className={`chev ${shown === id ? 'open' : ''}`}><Icon name="chevron" size={12} /></span>{k.title} {on}</button>;
                  })}
                </div>
              </div>
              <button className="btn sm" disabled={!!busy} onClick={() => update(p)} aria-label={`Update ${p.title}`}>{busy === p.name ? 'Working…' : 'Update'}</button>
              <button className="icon-btn" disabled={!!busy} onClick={() => remove(p)} aria-label={`Remove ${p.title}`}><Icon name="trash" size={14} /></button>
              {kindsOf(p).map((k) => shown === `${p.name} ${k.key}` && <Allow key={k.key} plugin={p} kind={k} on={!!p[k.key]} onChange={(on) => { if (!busy) void allow(p, k, on); }} />)}
            </li>
          );
        })}
        {!rt.plugins.length && <li className="empty">No plugins yet.</li>}
      </ul>
      {note && <div className={`note ${note.ok ? 'ok' : 'error'}`}>{note.text}</div>}
      {adding && <PluginModal rt={rt} onClose={() => setAdding(false)} />}
    </section>
  );
}
