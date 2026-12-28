// Updates of the desktop app. Its shell looks for them and installs them (desktop/updater.cjs); this shows them.
import { useEffect, useState } from 'react';
import { Icon } from './ui';

type UpdateState =
  | { kind: 'off' | 'idle' | 'checking' | 'current' }
  | { kind: 'downloading' | 'ready' | 'available'; version: string }
  | { kind: 'failed'; message: string };

export interface Updates {
  get: () => Promise<UpdateState>;
  onChange: (fn: (state: UpdateState) => void) => () => void;
  check: () => void;
  apply: () => void;
}

function useUpdates(): UpdateState {
  const [state, setState] = useState<UpdateState>({ kind: 'off' });
  useEffect(() => {
    void window.crew?.updates.get().then(setState);
    return window.crew?.updates.onChange(setState);
  }, []);
  return state;
}

export function UpdateButton() {
  const state = useUpdates();
  if (state.kind !== 'ready' && state.kind !== 'available') return null;
  const ready = state.kind === 'ready';
  return (
    <button className="update" onClick={window.crew!.updates.apply} title={ready ? `Installs Crew ${state.version}. Work in progress goes on after the restart.` : `Opens the download page of Crew ${state.version}. Work in progress goes on after the restart.`}>
      <Icon name="download" /> {ready ? 'Restart to update' : `Get Crew ${state.version}`}
    </button>
  );
}

function status(state: UpdateState): string {
  switch (state.kind) {
    case 'off': return '';
    case 'idle': return 'Not checked yet.';
    case 'checking': return 'Looking for a new version…';
    case 'current': return 'Crew is up to date.';
    case 'downloading': return `Downloading Crew ${state.version}…`;
    case 'ready': return `Crew ${state.version} is ready. It installs when you restart or quit. Work in progress goes on after the restart.`;
    case 'available': return `Crew ${state.version} is out. Download it and replace the app.`;
    case 'failed': return `Could not get an update: ${state.message}`;
  }
}

export function UpdateSettings() {
  const state = useUpdates();
  if (state.kind === 'off') return null;
  const { check, apply } = window.crew!.updates;
  return (
    <section>
      <h3>Updates</h3>
      <p className="lede">Crew looks for a new version on GitHub when it starts and every 4 hours. This is about the app on this computer. Runtimes on other machines are updated there.</p>
      <div className="page-foot">
        {state.kind === 'ready' ? <button className="btn sm primary" onClick={apply}>Restart to update</button>
          : state.kind === 'available' ? <button className="btn sm primary" onClick={apply}>Download</button>
          : <button className="btn sm" disabled={state.kind === 'checking' || state.kind === 'downloading'} onClick={check}>Check for updates</button>}
        <small>{status(state)}</small>
      </div>
    </section>
  );
}
