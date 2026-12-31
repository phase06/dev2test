import { useEffect, useState } from 'react';
import type { Project, ProjectInfo, ProjectList, Runtime } from './api';
import { ask, Field, Icon, Modal } from './ui';

/** The projects of a runtime, kept up to date. Unset while they load, and for a runtime that is older than they are. */
export function useProjects({ client, online, subscribe }: Runtime) {
  const [list, setList] = useState<ProjectList>();
  useEffect(() => setList(undefined), [client]);
  useEffect(() => {
    if (!online) return;
    let last = 0;
    const load = () => {
      const at = ++last;
      client.get<ProjectList>('/api/projects').then((l) => at === last && setList(l), () => {});
    };
    load();
    const stop = subscribe((e) => {
      if (e.type === 'status' || (e.type === 'changed' && (e.what === 'projects' || e.what === 'bots'))) load();
    });
    return () => (last++, stop());
  }, [client, online, subscribe]);
  return list;
}

const count = (n: number, one: string, rest: string) => (n ? `${n} ${one}${n === 1 ? '' : 's'} ${rest}` : '');

/** Add or change a project. `self` is the teammate whose profile this is opened from; it has no id until it is saved. */
export function ProjectModal({ rt, project, self, onClose, onSaved }: { rt: Runtime; project?: ProjectInfo; self?: { id?: string; name: string }; onClose: () => void; onSaved?: (p: Project, picked: boolean) => void }) {
  const [dir, setDir] = useState(project?.dir ?? '');
  const [name, setName] = useState(project?.name ?? '');
  const [everyone, setEveryone] = useState(!!project?.everyone);
  const people = [...(self && !self.id ? [{ id: '', name: self.name || 'This teammate', role: '' }] : []), ...rt.bots];
  const [picked, setPicked] = useState(() => (project ? rt.bots.filter((b) => b.projects?.includes(project.id)).map((b) => b.id) : self ? [self.id ?? ''] : []));
  const [own, setOwn] = useState(project ? !!project.worktrees : true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const cannot = project && !project.worktrees && dir === project.dir ? project.noWorktrees : undefined;
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      // Left out for a new project, the runtime gives each its own copy if the folder is a git repository.
      const body = { dir, name, everyone, bots: picked.filter(Boolean), worktrees: own ? (project ? true : undefined) : false };
      const saved = project ? await rt.client.put<Project>(`/api/projects/${project.id}`, body) : await rt.client.post<Project>('/api/projects', body);
      await rt.reload();
      onSaved?.(saved, picked.includes(self?.id ?? ''));
      onClose();
    } catch (e: any) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <Modal title={project ? `Edit ${project.name}` : 'Add a project'} onClose={onClose}>
      <Field label="Folder" hint={`Its full path on ${rt.info?.name ?? rt.conn.name}.`}>
        <input className="path" value={dir} onChange={(e) => setDir(e.target.value)} placeholder={/^win/.test(rt.info?.platform ?? '') ? 'C:\\code\\my-app' : '/home/me/my-app'} spellCheck={false} autoFocus={!project} />
      </Field>
      <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="The folder's name" /></Field>
      <span className="field-label">Who works on it</span>
      <label className="check"><input type="checkbox" checked={everyone} onChange={(e) => setEveryone(e.target.checked)} /> Every teammate, also ones you add later</label>
      {!everyone && (
        <div className="toggles">
          {people.map((b) => (
            <label key={b.id}>
              <input type="checkbox" checked={picked.includes(b.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, b.id] : picked.filter((x) => x !== b.id))} />
              <span><strong>{b.name}</strong>{b.role}</span>
            </label>
          ))}
        </div>
      )}
      <span className="field-label">Where they work</span>
      <div className="radio-cards">
        <label className={own && !cannot ? 'on' : ''}>
          <input type="radio" name="worktrees" checked={own && !cannot} disabled={!!cannot} onChange={() => setOwn(true)} />
          <strong>Each teammate gets its own copy (git worktree)</strong>
          <span>Nobody overwrites anybody, and your folder changes only when you merge a teammate's branch. {cannot ? `Not possible here: ${cannot}` : !project && 'This needs a git repository with a commit; in any other folder, all work in the folder itself.'}</span>
        </label>
        <label className={own && !cannot ? '' : 'on'}>
          <input type="radio" name="worktrees" checked={!own || !!cannot} onChange={() => setOwn(false)} />
          <strong>All work in the folder itself</strong>
          <span>You see every change at once, but teammates can overwrite each other's work, and yours.</span>
        </label>
      </div>
      {err && <div className="note error" role="alert">{err}</div>}
      <footer className="page-foot"><button className="btn primary" disabled={!dir.trim() || busy} onClick={save}>{busy ? 'Saving…' : project ? 'Save project' : 'Add project'}</button></footer>
    </Modal>
  );
}

export function Projects({ rt }: { rt: Runtime }) {
  const list = useProjects(rt);
  const [editing, setEditing] = useState<ProjectInfo | 'new' | null>(null);
  const [err, setErr] = useState('');
  if (!list) return null;
  const nameOf = (id: string) => rt.bots.find((b) => b.id === id)?.name ?? '';
  const who = (p: ProjectInfo) => (p.everyone ? 'Every teammate' : rt.bots.filter((b) => b.projects?.includes(p.id)).map((b) => b.name).join(', ') || 'Nobody yet');
  const remove = async (p: ProjectInfo) => {
    const copies = "Teammates' own copies of it are deleted, along with files that git ignores there, but not a copy with changes that are not committed. Branches with commits to merge stay.";
    if (!(await ask(`Remove ${p.name}?`, 'Remove', `The folder ${p.dir} itself is not touched. ${p.worktrees ? copies : 'Teammates just stop working in it.'}`))) return;
    setErr('');
    await rt.client.del(`/api/projects/${p.id}`).catch((e) => setErr(`Could not remove ${p.name}: ${e.message}`));
  };
  return (
    <section>
      <div className="row-head"><h3>Projects</h3><button className="btn sm" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> Add project</button></div>
      <p className="lede">Folders on {rt.info?.name ?? rt.conn.name} that teammates work in together. In a git repository, each can have its own copy, on a branch named after it. To take over a teammate's work, merge its branch in your folder, such as <code>git merge crew/ada</code>.</p>
      <ul className="list">
        {list.projects.map((p) => (
          <li key={p.id}>
            <div>
              <strong>{p.name}</strong>
              <small title={p.dir}>{p.dir}</small>
              <small className="wrap">{who(p)} · {p.worktrees ? 'each in its own copy' : 'in the folder itself'}</small>
              {p.worktrees && p.noWorktrees && <small className="wrap bad">Teammates can't work on it now. {p.noWorktrees}</small>}
              {p.copies.map((c) => (
                <small key={c.botId} className="wrap">{[`${nameOf(c.botId)}: ${c.branch ?? 'on no branch'}`, count(c.ahead, 'commit', 'to merge'), count(c.uncommitted, 'file', 'not committed')].filter(Boolean).join(' · ')}</small>
              ))}
            </div>
            <button className="btn sm" onClick={() => setEditing(p)} aria-label={`Edit project ${p.name}`}>Edit</button>
            <button className="icon-btn" onClick={() => remove(p)} aria-label={`Remove project ${p.name}`}><Icon name="trash" size={14} /></button>
          </li>
        ))}
        {!list.projects.length && <li className="empty">No projects yet.</li>}
      </ul>
      {err && <div className="note error" role="alert">{err}</div>}
      {list.kept.length > 0 && (
        <>
          <span className="field-label kept">Copies kept on disk</span>
          <p className="lede">Nobody works in these any more, but they hold work that is nowhere else. Crew deletes one once its changes are committed or undone.</p>
          <ul className="list">
            {list.kept.map((k) => (
              <li key={k.dir}><div><strong>{k.branch ?? 'On no branch'}</strong><small className="wrap">{k.dir}</small><small className="wrap">{k.why}</small></div></li>
            ))}
          </ul>
        </>
      )}
      {editing && <ProjectModal rt={rt} project={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </section>
  );
}
