import { useEffect, useState } from 'react';
import { Client, PRESETS, usd, type Conn, type McpServerCfg, type Price, type Provider, type Runtime, type SearchCfg } from './api';
import { alertState, setAlerts } from './alerts';
import { ask, Field, Icon, Modal } from './ui';
import { Plugins } from './Plugins';
import { Projects } from './Projects';
import { MODES, THEMES, useTheme } from './theme';
import { UpdateSettings } from './updates';

const BACKEND_URL = {
  azure: 'The address of your Azure resource, without a path.',
  openai: 'The URL that /responses or /chat/completions is appended to — usually ends in /v1.',
  anthropic: 'The host that /v1/messages is appended to.',
};

function ProviderModal({ rt, initial, onClose }: { rt: Runtime; initial: Provider | null; onClose: () => void }) {
  const [p, setP] = useState<Provider>(initial ?? { id: '', name: 'xAI', kind: PRESETS[0].kind, baseUrl: PRESETS[0].baseUrl, apiKey: '', models: [] });
  const [preset, setPreset] = useState(0);
  const [models, setModels] = useState(p.models.join(', '));
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState('');
  const modelList = models.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  const [builtin, setBuiltin] = useState<Record<string, Price>>({});
  useEffect(() => {
    rt.client.get<Record<string, Price>>('/api/prices').then(setBuiltin, () => {});
  }, [rt.client]);
  const copilot = p.kind === 'copilot';
  const backend = copilot ? p.backend : undefined;
  const plan = copilot && !backend;
  const ready = plan || !!p.baseUrl;
  const known = (m: string) => (plan ? ({} as typeof builtin) : builtin)[m.split('/').pop()!.replace(/^anthropic\./, '')];
  const setPrice = (m: string, k: 'input' | 'output', v: string) => {
    const prices = { ...(p.prices ?? {}) };
    const cur = prices[m] ?? { input: NaN, output: NaN };
    const next = { ...cur, [k]: v === '' ? NaN : Number(v) };
    if (Number.isNaN(next.input) && Number.isNaN(next.output)) delete prices[m];
    else prices[m] = next;
    setP({ ...p, prices });
  };
  const current = (): Provider => {
    // Keep only complete prices for models still listed.
    const prices = Object.fromEntries(Object.entries(p.prices ?? {}).filter(([m, v]) => modelList.includes(m) && v.input >= 0 && v.output >= 0));
    return { ...p, backend, models: modelList, prices };
  };

  const run = async (label: string, fn: () => Promise<string>) => {
    setBusy(label);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
    } catch (e: any) {
      setMsg({ ok: false, text: e.message });
    }
    setBusy('');
  };
  const fetchModels = () =>
    run('models', async () => {
      const r = await rt.client.post<{ models: string[] }>('/api/providers/models', { provider: current() });
      setModels(r.models.join(', '));
      return `Found ${r.models.length} models.`;
    });
  const test = () =>
    run('test', async () => {
      const model = current().models[0];
      if (!model) throw new Error('Add at least one model id to test.');
      const r = await rt.client.post<{ reply: string }>('/api/providers/test', { provider: current(), model });
      return `${model} replied: “${r.reply.trim() || '(empty)'}”`;
    });
  const saveIt = async () => {
    const list = rt.config!.providers.filter((x) => x.id !== p.id);
    await rt.client.put('/api/config', { providers: [...list, current()] });
    await rt.reload();
    onClose();
  };

  return (
    <Modal title={initial ? `Edit ${initial.name}` : 'Add model provider'} onClose={onClose}>
      {!initial && (
        <Field label="Provider">
          <select value={preset} onChange={(e) => { const i = Number(e.target.value); const x = PRESETS[i]; setPreset(i); setP({ ...p, name: x.label.replace(/ \(.*/, ''), kind: x.kind, baseUrl: x.baseUrl, backend: undefined }); setModels(x.models.join(', ')); }}>
            {PRESETS.map((x, i) => <option key={x.label} value={i}>{x.label}</option>)}
          </select>
        </Field>
      )}
      <div className="grid2">
        <Field label="Name"><input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} /></Field>
        <Field label="API format">
          <select value={p.kind} onChange={(e) => setP({ ...p, kind: e.target.value as Provider['kind'] })}>
            <option value="openai">OpenAI-compatible (chat completions)</option>
            <option value="anthropic">Anthropic Messages</option>
            <option value="copilot">GitHub Copilot CLI</option>
          </select>
        </Field>
      </div>
      {copilot && (
        <>
          <p className="lede">Copilot CLI does the thinking; every action still goes through Crew's approvals and history. A teammate's profile sets whether it uses Crew's tools or Copilot's. It must be installed on “{rt.info?.name}”: <code>npm install -g @github/copilot</code></p>
          <div className="grid2">
            <Field label="Models come from">
              <select value={backend?.type ?? ''} onChange={(e) => setP({ ...p, backend: e.target.value ? { wireApi: 'responses', ...backend, type: e.target.value as NonNullable<Provider['backend']>['type'] } : undefined })}>
                <option value="">Your GitHub Copilot plan</option>
                <option value="azure">Azure OpenAI, with your key</option>
                <option value="openai">OpenAI-compatible, with your key</option>
                <option value="anthropic">Anthropic, with your key</option>
              </select>
            </Field>
            {backend && backend.type !== 'anthropic' && (
              <Field label="Wire API">
                <select value={backend.wireApi} onChange={(e) => setP({ ...p, backend: { ...backend, wireApi: e.target.value as 'completions' | 'responses' } })}>
                  <option value="responses">Responses (GPT-5 and later)</option>
                  <option value="completions">Chat completions</option>
                </select>
              </Field>
            )}
          </div>
        </>
      )}
      {!plan && <Field label="Base URL" hint={backend ? BACKEND_URL[backend.type] : p.kind === 'openai' ? 'The URL that /chat/completions is appended to — usually ends in /v1.' : 'The host that /v1/messages is appended to.'}>
        <input value={p.baseUrl} onChange={(e) => setP({ ...p, baseUrl: e.target.value })} placeholder={backend?.type === 'azure' ? 'https://your-resource.openai.azure.com' : 'https://your-gateway.example.com/v1'} />
      </Field>}
      <Field label={plan ? 'GitHub token (optional)' : 'API key'} hint={`${plan ? 'Leave blank to use the account that “copilot login” signed in on that computer. Otherwise a fine-grained token with the “Copilot Requests” permission. ' : ''}Stored only on the runtime “${rt.info?.name}”, never sent back to this app. Or enter env:VARIABLE_NAME to read it from the runtime's environment, so it's never written to disk.`}>
        <input type="password" value={p.apiKey || ''} onChange={(e) => setP({ ...p, apiKey: e.target.value })} placeholder={p.hasKey ? 'Saved — leave blank to keep' : backend ? 'the key of that service' : PRESETS[preset].keyHint} autoComplete="off" />
      </Field>
      {!plan && <Field label="Key header" hint="Leave blank for the standard header. Azure-style gateways (“missing subscription key” errors) usually want api-key; the key is then sent as-is.">
        <input value={p.keyHeader || ''} onChange={(e) => setP({ ...p, keyHeader: e.target.value })} placeholder={copilot ? 'the usual one for that service' : p.kind === 'openai' ? 'Authorization: Bearer …' : 'x-api-key'} />
      </Field>}
      <Field label="Models" hint="Model ids offered when configuring a teammate, separated by commas or new lines.">
        <textarea rows={2} value={models} onChange={(e) => setModels(e.target.value)} placeholder="model-id-1, model-id-2" />
      </Field>
      {modelList.length > 0 && (
        <div className="prices">
          <span className="field-label">Prices, USD per million tokens</span>
          <span className="field-hint">Used for spending limits. Leave empty to use the built-in price (shown greyed out) where there is one; models without any price aren't counted.</span>
          <div className="price-row head"><span>Model</span><span>Input</span><span>Output</span></div>
          {modelList.map((m) => (
            <div className="price-row" key={m}>
              <code>{m}</code>
              <input type="number" min={0} step="any" aria-label={`${m} input price`} placeholder={known(m) ? `${known(m).input} in` : 'input'}
                value={Number.isNaN(p.prices?.[m]?.input ?? NaN) ? '' : p.prices![m].input} onChange={(e) => setPrice(m, 'input', e.target.value)} />
              <input type="number" min={0} step="any" aria-label={`${m} output price`} placeholder={known(m) ? `${known(m).output} out` : 'output'}
                value={Number.isNaN(p.prices?.[m]?.output ?? NaN) ? '' : p.prices![m].output} onChange={(e) => setPrice(m, 'output', e.target.value)} />
            </div>
          ))}
        </div>
      )}
      {!copilot && <label className="check"><input type="checkbox" checked={p.stream !== false} onChange={(e) => setP({ ...p, stream: e.target.checked })} /> Stream responses <small>(turn off for gateways with broken tool-call streaming)</small></label>}
      {p.kind === 'anthropic' && (
        <label className="check">
          <input type="checkbox" checked={p.fallbacks ?? /^https:\/\/api\.anthropic\.com/.test(p.baseUrl.trim())} onChange={(e) => setP({ ...p, fallbacks: e.target.checked })} />
          Retry declined requests on a fallback model <small>(Claude API only; the reply then comes from another Claude model)</small>
        </label>
      )}
      {msg && <div className={`note ${msg.ok ? 'ok' : 'error'}`}>{msg.text}</div>}
      <footer className="page-foot">
        <button className="btn primary" onClick={saveIt} disabled={!p.name || !ready}>Save</button>
        <button className="btn" onClick={fetchModels} disabled={!!busy || !ready || !!backend}>{busy === 'models' ? 'Fetching…' : 'Fetch models'}</button>
        <button className="btn" onClick={test} disabled={!!busy || !ready}>{busy === 'test' ? 'Testing…' : 'Test'}</button>
      </footer>
    </Modal>
  );
}

function RuntimeModal({ onAdd, onClose }: { onAdd: (c: Conn) => Promise<void>; onClose: () => void }) {
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [err, setErr] = useState('');
  const add = async () => {
    setErr('');
    try {
      // Accept the "Open:" link the runtime prints (http://host:4780/#token=…) as well as a bare URL.
      const m = /^(.*?)\/?#token=(.+)$/.exec(url.trim());
      const conn = { id: 'c' + Date.now().toString(36), name: '', url: (m ? m[1] : url).trim().replace(/\/+$/, ''), token: (m ? m[2] : token).trim() };
      const info = await new Client(conn).get('/api/info');
      await onAdd({ ...conn, name: info.name });
      onClose();
    } catch (e: any) {
      setErr(e.message);
    }
  };
  return (
    <Modal title="Connect a remote runtime" onClose={onClose}>
      <p className="lede">Run the Crew runtime on any VM or server, then paste the link it prints. Teammates you create there keep working when this computer is asleep.</p>
      <pre className="code">{`# on the VM (Node 20+): keep it on 127.0.0.1\nnode crew-runtime.mjs --name my-vm\n\n# and tunnel from here\nssh -N -L 4781:127.0.0.1:4780 user@my-vm\n\n# or serve HTTPS directly\nnode crew-runtime.mjs --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem`}</pre>
      <Field label="Runtime URL or the full “Open:” link"><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:4781" autoFocus /></Field>
      {!url.includes('#token=') && <Field label="Access token" hint="Printed at startup, or run: node crew-runtime.mjs --token"><input type="password" value={token} onChange={(e) => setToken(e.target.value)} /></Field>}
      {err && <div className="note error">{err}</div>}
      <footer className="page-foot"><button className="btn primary" onClick={add} disabled={!url.trim()}>Connect</button></footer>
    </Modal>
  );
}

type Rotation = { step: 'confirm'; error?: string } | { step: 'busy' } | { step: 'done'; token: string; warning?: string };

/** Rotate a runtime's access token: confirm, then show the new token once so other devices can be updated. */
export function RotateTokenModal({ conn, name, onRotated, onClose }: { conn: Conn; name: string; onRotated: (token: string) => Promise<void>; onClose: () => void }) {
  const [state, setState] = useState<Rotation>({ step: 'confirm' });
  const [copied, setCopied] = useState(false);
  const rotate = async () => {
    setState({ step: 'busy' });
    let token: string;
    try {
      token = (await new Client(conn).post<{ token: string }>('/api/token/rotate')).token;
    } catch (e: any) {
      return setState({ step: 'confirm', error: e.message });
    }
    try {
      await onRotated(token);
      setState({ step: 'done', token });
    } catch (e: any) {
      setState({ step: 'done', token, warning: `The token was rotated, but this app could not save it (${e.message}). Copy it and reconnect.` });
    }
  };
  if (state.step === 'done')
    return (
      <Modal title="New access token" onClose={onClose}>
        <p className="lede">The new token for “{name}”, shown only this once. Copy it now to update other browsers, devices and apps connected to this runtime. This app already uses it.</p>
        <div className="token-row">
          <input readOnly value={state.token} aria-label="New access token" onFocus={(e) => e.target.select()} />
          <button className="btn" onClick={() => navigator.clipboard.writeText(state.token).then(() => setCopied(true), () => setCopied(false))}>{copied ? 'Copied' : 'Copy'}</button>
        </div>
        {state.warning && <div className="note error">{state.warning}</div>}
        <footer className="page-foot"><button className="btn primary" onClick={onClose}>Done</button></footer>
      </Modal>
    );
  return (
    <Modal title="Rotate access token" onClose={onClose}>
      <p className="lede">The current token for “{name}” stops working right away, along with its file links and live connections. Other browsers and connected apps that use it will need the new token.</p>
      <p className="lede">{conn.id === 'home' ? 'This app switches to the new token by itself.' : `This app saves the new token in its connection to “${name}”.`}</p>
      {state.step === 'confirm' && state.error && <div className="note error">{state.error}</div>}
      <footer className="page-foot">
        <button className="btn primary" disabled={state.step === 'busy'} onClick={rotate}>{state.step === 'busy' ? 'Rotating…' : 'Rotate token'}</button>
        <button className="btn" onClick={onClose}>Cancel</button>
      </footer>
    </Modal>
  );
}

function Appearance() {
  const [pref, setPref, mode] = useTheme();
  return (
    <section>
      <h3>Appearance</h3>
      <p className="lede">Saved on this device only.</p>
      <div className="radio-cards">
        {THEMES.map((t) => (
          <label key={t.id} className={pref.theme === t.id ? 'on' : ''}>
            <input type="radio" name="theme" checked={pref.theme === t.id} onChange={() => setPref({ ...pref, theme: t.id })} />
            <span className="theme-swatch" data-theme={t.id} data-mode={mode}><i /><i /><i /><i /><i /></span>
            <strong>{t.name}</strong>
            <span>{t.note}</span>
          </label>
        ))}
      </div>
      <div className="chips" style={{ marginTop: 12 }}>
        {MODES.map((m) => (
          <button key={m.id} className={`chip ${pref.mode === m.id ? 'on' : ''}`} aria-pressed={pref.mode === m.id} onClick={() => setPref({ ...pref, mode: m.id })}>{m.name}</button>
        ))}
      </div>
    </section>
  );
}

function Notifications() {
  const [state, setState] = useState(alertState);
  return (
    <section>
      <h3>Notifications</h3>
      <p className="lede">A teammate that waits for your approval does nothing until you answer. Covers every connected runtime while Crew is open{window.crew ? ' or in the tray' : ' in a tab'}. Saved on this device only. Everything below is stored on the runtime.</p>
      <label className="check"><input type="checkbox" checked={state === 'on'} disabled={state === 'blocked' || state === 'unsupported'} onChange={(e) => void setAlerts(e.target.checked).then(setState)} /> Notify me when a teammate needs my approval</label>
      {state === 'blocked' && <div className="note">This browser blocks notifications from Crew. Allow them in the browser's settings for this site, then reload.</div>}
      {state === 'unsupported' && <div className="note">This browser can't show notifications here. They need HTTPS or this computer's own address.</div>}
    </section>
  );
}

type Service = SearchCfg['service'] | '';
const KEY_FROM = { tavily: 'Free from app.tavily.com, for 1,000 searches a month. Without one, only a few searches at a time work.', brave: 'From api-dashboard.search.brave.com.' };

function WebSearch({ rt }: { rt: Runtime }) {
  const saved = rt.config?.search;
  const [s, setS] = useState<{ service: Service; url: string; apiKey: string }>({ service: '', url: '', apiKey: '' });
  const [note, setNote] = useState('');
  useEffect(() => setS({ service: saved?.service ?? '', url: saved?.url ?? '', apiKey: saved?.apiKey ?? '' }), [rt.conn.id, saved?.service, saved?.url, saved?.apiKey]);
  const hasKey = !!saved?.hasKey && saved.service === s.service;
  const ready = !s.service || s.service === 'tavily' || (s.service === 'searxng' ? !!s.url.trim() : hasKey || !!s.apiKey.trim());
  const run = (work: Promise<string>, doing: string) => (setNote(doing), work.then(setNote, (e) => setNote(e.message)));
  const save = async () => {
    await rt.client.put('/api/config', { search: s.service ? s : null });
    await rt.reload();
    return s.service ? 'Saved. Teammates with “Web” on can search from their next reply.' : 'Saved. Teammates can no longer search.';
  };
  const test = async () => {
    const { results } = await rt.client.post<{ results: { title: string }[] }>('/api/search/test', { search: s });
    return results.length ? `Works. First result: ${results[0].title}` : 'It answered, but found nothing.';
  };
  return (
    <section>
      <h3>Web search</h3>
      <p className="lede">Lets teammates with “Web” on look things up. What they search for goes to the service you choose. If it charges you, that is not part of Crew's spending.</p>
      <div className="grid2">
        <Field label="Search with">
          <select value={s.service} onChange={(e) => (setNote(''), setS({ ...s, service: e.target.value as Service, apiKey: '' }))}>
            <option value="">Off</option>
            <option value="tavily">Tavily (works without a key)</option>
            <option value="brave">Brave Search</option>
            <option value="searxng">SearXNG (your own server)</option>
          </select>
        </Field>
        {s.service === 'searxng' && (
          <Field label="Server address" hint="Its settings.yml must list json under search.formats.">
            <input value={s.url} onChange={(e) => setS({ ...s, url: e.target.value })} placeholder="http://localhost:8080" />
          </Field>
        )}
        {(s.service === 'tavily' || s.service === 'brave') && (
          <Field label={s.service === 'tavily' ? 'Search API key (optional)' : 'Search API key'} hint={`${KEY_FROM[s.service]} Or env:NAME to read it from the runtime's environment.`}>
            <input type="password" autoComplete="off" value={s.apiKey} onChange={(e) => setS({ ...s, apiKey: e.target.value })} placeholder={hasKey ? 'Saved — leave blank to keep' : s.service === 'tavily' ? 'none' : 'required'} />
          </Field>
        )}
      </div>
      <div className="page-foot">
        <button className="btn sm primary" disabled={!ready} onClick={() => run(save(), 'Saving…')}>Save web search</button>
        {s.service && <button className="btn sm" disabled={!ready} onClick={() => run(test(), 'Searching…')}>Test search</button>}
        <small>{note}</small>
      </div>
    </section>
  );
}

export function Settings({ rt, remotes, saveRemotes, homeId, onRotateToken }: { rt: Runtime; remotes: Conn[]; saveRemotes: (l: Conn[]) => Promise<void>; homeId: string; onRotateToken: () => void }) {
  const [editing, setEditing] = useState<Provider | null | 'new'>(null);
  const [adding, setAdding] = useState(false);
  const [mcp, setMcp] = useState<McpServerCfg[]>(rt.config?.mcpServers ?? []);
  const [mcpNote, setMcpNote] = useState('');
  const [name, setName] = useState(rt.info?.name ?? '');
  const [sb, setSb] = useState(rt.config?.sandbox);
  const [sbNote, setSbNote] = useState('');
  const [budget, setBudget] = useState(String(rt.config?.contextTokens ?? ''));
  const [budgetNote, setBudgetNote] = useState('');
  const [limit, setLimit] = useState(String(rt.config?.monthlyLimit ?? ''));
  const [limitNote, setLimitNote] = useState('');
  const [thinkingNote, setThinkingNote] = useState('');
  const [keep, setKeep] = useState(String(rt.config?.historyMonths ?? ''));
  const [keepNote, setKeepNote] = useState('');
  useEffect(() => {
    setMcp(rt.config?.mcpServers ?? []);
    setName(rt.info?.name ?? '');
    setSb(rt.config?.sandbox);
    setBudget(String(rt.config?.contextTokens ?? ''));
  }, [rt.conn.id, rt.config?.mcpServers.length, rt.info?.name, rt.config?.sandbox.image]);
  if (!rt.config) return <div className="page"><p className="note error">{rt.error || 'Loading…'}</p></div>;

  const removeProvider = async (p: Provider) => {
    if (!(await ask(`Remove provider ${p.name}?`, 'Remove'))) return;
    await rt.client.put('/api/config', { providers: rt.config!.providers.filter((x) => x.id !== p.id) });
    await rt.reload();
  };
  const keepValid = keep === '' || (Number.isInteger(Number(keep)) && Number(keep) >= 0);
  const saveKeep = async () => {
    const n = Number(keep);
    const shrinks = n > 0 && (!rt.config!.historyMonths || rt.config!.historyMonths > n);
    if (shrinks && !(await ask(`Delete run history older than ${n} month${n > 1 ? 's' : ''} now?`, 'Delete', "This can't be undone."))) return;
    rt.client.put('/api/config', { historyMonths: n }).then(() => (setKeepNote('Saved.'), rt.reload()), (e) => setKeepNote(e.message));
  };
  const saveMcp = async () => {
    setMcpNote('Starting servers…');
    try {
      await rt.client.put('/api/config', { mcpServers: mcp.filter((m) => m.name && m.command) });
      await rt.reload();
      setMcpNote('Saved.');
    } catch (e: any) {
      setMcpNote(e.message);
    }
  };

  return (
    <div className="page">
      <header className="page-head"><div><h1>Settings</h1><span>For the runtime “{rt.info?.name}” · {rt.info?.platform} · v{rt.info?.version}</span></div></header>

      <Appearance />
      <UpdateSettings />
      <Notifications />

      <section>
        <div className="row-head"><h3>Model providers</h3><button className="btn sm" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> Add provider</button></div>
        <p className="lede">Any OpenAI-compatible or Anthropic-compatible endpoint works — hosted APIs, your company gateway, or local models — and so does GitHub Copilot CLI. Each teammate picks its own provider and model.</p>
        <ul className="list">
          {rt.config.providers.map((p) => (
            <li key={p.id}>
              <div><strong>{p.name}</strong><small>{p.kind === 'copilot' ? `GitHub Copilot CLI · ${p.backend ? p.baseUrl : 'your Copilot plan'}` : p.baseUrl} · {p.models.length ? `${p.models.length} models` : 'no models listed'}{p.hasKey || (p.kind === 'copilot' && !p.backend) ? '' : ' · no key'}</small></div>
              <button className="btn sm" onClick={() => setEditing(p)}>Edit</button>
              <button className="icon-btn" onClick={() => removeProvider(p)} aria-label={`Remove ${p.name}`}><Icon name="trash" size={14} /></button>
            </li>
          ))}
          {!rt.config.providers.length && <li className="empty">No providers yet.</li>}
        </ul>
      </section>

      <section>
        <div className="row-head"><h3>Runtimes</h3><button className="btn sm" onClick={() => setAdding(true)}><Icon name="plus" size={12} /> Connect remote</button></div>
        <p className="lede">A runtime is the computer teammates work on. This app ships with a local one; add remote VMs for always-on teammates. Switch between them in the top-left menu.</p>
        <ul className="list">
          <li><div><strong>{homeId === rt.conn.id ? rt.info?.name : 'Built-in runtime'}</strong><small>{location.origin} · built in</small></div></li>
          {remotes.map((c) => (
            <li key={c.id}>
              <div><strong>{c.name}</strong><small>{c.url}</small></div>
              <button className="icon-btn" onClick={async () => (await ask(`Disconnect ${c.name}?`, 'Disconnect', 'Its teammates keep running there.')) && saveRemotes(remotes.filter((x) => x.id !== c.id))} aria-label={`Disconnect ${c.name}`}><Icon name="trash" size={14} /></button>
            </li>
          ))}
        </ul>
        <div className="grid2" style={{ marginTop: 12 }}>
          <Field label="Name of this runtime">
            <input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== rt.info?.name && rt.client.put('/api/config', { name }).then(rt.reload)} />
          </Field>
        </div>
      </section>

      <section>
        <h3>Access token</h3>
        <p className="lede">Anyone with the token for “{rt.info?.name}” can use it. If it may have leaked (a screenshot of the “Open:” link, shell history, a copied config file), rotate it. There is one token per runtime, with no separate users or roles.</p>
        <div className="page-foot"><button className="btn sm" onClick={onRotateToken}>Rotate access token</button></div>
      </section>

      <section>
        <h3>Spending</h3>
        <p className="lede">
          This month on “{rt.info?.name}”: <strong>{usd(rt.spend?.total ?? 0)}</strong>
          {rt.config.monthlyLimit ? ` of a ${usd(rt.config.monthlyLimit)} limit` : ''}. Costs are estimated from token counts and the prices set on each provider.
          Teammates and routines can have their own limits too.
        </p>
        {rt.spend && Object.keys(rt.spend.unpriced).length > 0 && (
          <div className="note">Not counted this month (no price set): {Object.keys(rt.spend.unpriced).join(', ')}. Add prices in the provider to include them.</div>
        )}
        {rt.spend?.unmetered && Object.keys(rt.spend.unmetered).length > 0 && (
          <div className="note">Not counted this month (the provider reported no token usage): {Object.keys(rt.spend.unmetered).join(', ')}. Limits can't see these calls.</div>
        )}
        <div className="grid2">
          <Field label="Monthly limit for this runtime (USD)" hint="Every teammate stops at this total until next month. Leave empty for no limit.">
            <input type="number" min={0} step={1} value={limit} placeholder="No limit" onChange={(e) => setLimit(e.target.value)} />
          </Field>
        </div>
        <div className="page-foot">
          <button className="btn sm primary" onClick={() => rt.client.put('/api/config', { monthlyLimit: limit === '' ? null : Number(limit) }).then(() => (setLimitNote('Saved.'), rt.reload()), (e) => setLimitNote(e.message))}>Save spending limit</button>
          <small>{limitNote}</small>
        </div>
      </section>

      <WebSearch rt={rt} />

      <section>
        <h3>Context</h3>
        <p className="lede">When a conversation, or a single long task, grows past this many tokens, teammates summarise older parts so they can keep going. Lower saves cost and suits small local models; higher keeps more detail. When a model says that a request is too long, Crew shortens it, tries again, and summarises sooner for that model until it restarts. Full history always stays visible here.</p>
        <div className="grid2">
          <Field label="Context budget (tokens)" hint="Estimated at about 4 characters per token. Default 32,000.">
            <input type="number" min={1000} step={1000} value={budget} onChange={(e) => setBudget(e.target.value)} />
          </Field>
        </div>
        <div className="page-foot">
          <button className="btn sm primary" disabled={Number(budget) < 1000} onClick={() => rt.client.put('/api/config', { contextTokens: Number(budget) }).then(() => (setBudgetNote('Saved.'), rt.reload()), (e) => setBudgetNote(e.message))}>Save context budget</button>
          <small>{budgetNote}</small>
        </div>
      </section>

      <section>
        <h3>Thinking</h3>
        <p className="lede">Teammates' thinking appears folded in the conversation, as far as the model's provider shows it: often a summary, sometimes nothing. It is kept with the conversation and can repeat parts of your files. It is not proof of what a teammate did; its tool calls are.</p>
        <label className="check"><input type="checkbox" checked={rt.config?.showThinking !== false} onChange={(e) => rt.client.put('/api/config', { showThinking: e.target.checked }).then(() => (setThinkingNote(''), rt.reload()), (x) => setThinkingNote(x.message))} /> Show thinking <small>(from the next reply on)</small></label>
        {thinkingNote && <small>{thinkingNote}</small>}
      </section>

      <section>
        <h3>History</h3>
        <p className="lede">Every run and settings change is logged in monthly files on this runtime, including the start of each tool call's arguments, which can hold sensitive data. Months outside this window are deleted.</p>
        <div className="grid2">
          <Field label="Keep run history for N months" hint="Empty keeps everything. 1 keeps only the current month.">
            <input type="number" min={0} step={1} value={keep} placeholder="Everything" onChange={(e) => setKeep(e.target.value)} />
          </Field>
        </div>
        <div className="page-foot">
          <button className="btn sm primary" disabled={!keepValid} onClick={saveKeep}>Save history retention</button>
          <small>{keepNote}</small>
        </div>
      </section>

      {sb && (
        <section>
          <div className="row-head"><h3>Containers</h3><small className={rt.info?.sandbox.available ? '' : 'bad'}>{rt.info?.sandbox.available ? `${rt.info.sandbox.engine} ${rt.info.sandbox.version} is running` : 'No Docker or Podman found on this runtime'}</small></div>
          <p className="lede">Teammates set to “Own container” each get a private container with only their workspace, their projects and, read-only, the installed plugins mounted. Changes here rebuild containers on next use; workspaces are kept.</p>
          <Field label="Image" hint="Needs bash and coreutils. Anything installed outside /workspace is lost when the container is rebuilt, so bake tools into the image.">
            <input value={sb.image} onChange={(e) => setSb({ ...sb, image: e.target.value })} />
          </Field>
          <label className="check"><input type="checkbox" checked={sb.network} onChange={(e) => setSb({ ...sb, network: e.target.checked })} /> Allow network access from containers</label>
          <label className="check"><input type="checkbox" checked={sb.asRoot} onChange={(e) => setSb({ ...sb, asRoot: e.target.checked })} /> Run as root inside the container <small>(lets teammates install system packages)</small></label>
          <div className="page-foot"><button className="btn sm primary" onClick={() => rt.client.put('/api/config', { sandbox: sb }).then(() => (setSbNote('Saved.'), rt.reload()), (e) => setSbNote(e.message))}>Save container settings</button><small>{sbNote}</small></div>
        </section>
      )}

      <Projects rt={rt} />

      <Plugins rt={rt} />

      <section>
        <div className="row-head"><h3>Connectors (MCP servers)</h3><button className="btn sm" onClick={() => setMcp([...mcp, { name: '', command: '', enabled: true }])}><Icon name="plus" size={12} /> Add server</button></div>
        <p className="lede">Stdio MCP servers started on this runtime. Their tools become available to teammates with “Connectors” enabled.</p>
        {mcp.map((m, i) => {
          const live = rt.info?.mcp.find((x) => x.name === m.name);
          const edit = (patch: Partial<McpServerCfg>) => setMcp(mcp.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div className="mcp-row" key={i}>
              <input type="checkbox" checked={m.enabled} onChange={(e) => edit({ enabled: e.target.checked })} aria-label="Enabled" />
              <input value={m.name} onChange={(e) => edit({ name: e.target.value.replace(/[^\w-]/g, '') })} placeholder="name" />
              <input value={m.command} onChange={(e) => edit({ command: e.target.value })} placeholder="npx -y @modelcontextprotocol/server-filesystem /data" />
              <small className={live?.status === 'error' ? 'bad' : ''} title={live?.error}>{live ? (live.status === 'ready' ? `${live.tools} tools` : live.status) : ''}</small>
              <button className="icon-btn" onClick={() => setMcp(mcp.filter((_, j) => j !== i))} aria-label="Remove"><Icon name="x" size={14} /></button>
            </div>
          );
        })}
        {(mcp.length > 0 || rt.config.mcpServers.length > 0) && <div className="page-foot"><button className="btn sm primary" onClick={saveMcp}>Save connectors</button><small>{mcpNote}</small></div>}
      </section>

      {editing && <ProviderModal rt={rt} initial={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      {adding && <RuntimeModal onClose={() => setAdding(false)} onAdd={(c) => saveRemotes([...remotes, c])} />}
    </div>
  );
}
