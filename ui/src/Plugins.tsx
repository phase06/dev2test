import { useState } from 'react';
import type { PluginInfo, PluginInstall, Runtime } from './api';
import { Field, Icon, Modal } from './ui';

const SUGGESTED = [
  { name: 'pstack', title: 'pstack', note: "poteto's skills for building and reviewing software", source: 'https://github.com/cursor/plugins/tree/main/pstack' },
  { name: 'cursor-team-kit', title: 'Cursor Team Kit', note: 'pstack uses some of its skills', source: 'https://github.com/cursor/plugins/tree/main/cursor-team-kit' },
];

const contents = (p: PluginInfo) =>
  ([[p.skills.length, 'skill'], [p.agents.length, 'subagent'], [p.rules.length, 'rule']] as const)
    .filter(([n]) => n > 0)
    .map(([n, what]) => `${n} ${what}${n === 1 ? '' : 's'}`)
    .join(', ') || 'Nothing Crew can use';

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
      {err && <div className="note error">{err}</div>}
      <footer className="page-foot"><button className="btn primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Done'}</button></footer>
    </Modal>
  );
}

export function Plugins({ rt }: { rt: Runtime }) {
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (p: PluginInfo, doing: 'update' | 'remove', fn: () => Promise<string>) => {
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
      return now.commit && now.commit === p.commit ? `${p.title} is up to date.` : `${p.title} was updated.`;
    });
  const remove = (p: PluginInfo) => {
    if (!confirm(`Remove ${p.title}? Teammates that use it lose its skills, subagents and rules.`)) return;
    void run(p, 'remove', async () => {
      await rt.client.del(`/api/plugins/${encodeURIComponent(p.name)}`);
      return `${p.title} was removed.`;
    });
  };
  return (
    <section>
      <div className="row-head"><h3>Plugins</h3><button className="btn sm" onClick={() => setAdding(true)}><Icon name="plus" size={12} /> Add plugin</button></div>
      <p className="lede">Skills, subagents and rules for teammates, in the Cursor plugin format. Turn a plugin on for each teammate that should use it.</p>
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
              </div>
              <button className="btn sm" disabled={!!busy} onClick={() => update(p)} aria-label={`Update ${p.title}`}>{busy === p.name ? 'Working…' : 'Update'}</button>
              <button className="icon-btn" disabled={!!busy} onClick={() => remove(p)} aria-label={`Remove ${p.title}`}><Icon name="trash" size={14} /></button>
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
