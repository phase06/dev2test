// Searches a folder's files by content or by name. In a worker, because a pattern can take a regular expression forever.
import { Worker } from 'node:worker_threads';

export interface Query {
  /** The folder or file to search, as a real path. */
  root: string;
  /** What to put before the paths in the result, so that they are paths the file tools take. */
  prefix: string;
  /** A regular expression. Unset: list the files. */
  pattern?: string;
  glob?: string;
  ignoreCase?: boolean;
  /** Folders to leave out, relative to the root, with "/". */
  skip: string[];
}
interface Found {
  lines: string[];
  /** There is more than `lines`. */
  more: boolean;
  /** Files too large to search. */
  large: string[];
}

const SECONDS = 20;

/** Runs in the worker from its source text, so it can use nothing from this module. `load` is the worker's own require: the bundler would replace that name. */
function work(load: NodeRequire) {
  const fs: typeof import('node:fs') = load('node:fs');
  const path: typeof import('node:path') = load('node:path');
  const { parentPort, workerData }: typeof import('node:worker_threads') = load('node:worker_threads');
  const { root, prefix, pattern, glob, ignoreCase, skip } = workerData as Query;
  const MAX_LINES = pattern ? 200 : 500;
  const MAX_SIZE = 4e6;
  const LINE = 300;

  const globRe = (g: string) => {
    let braces = 0;
    const re = g.replace(/\*\*\/|\*\*|[*?{},]|[\\^$.|+()[\]]/g, (t) => {
      if (t === '**/') return '(?:.*/)?';
      if (t === '**') return '.*';
      if (t === '*') return '[^/]*';
      if (t === '?') return '[^/]';
      if (t === '{') return braces++, '(?:';
      if (t === '}' && braces) return braces--, ')';
      if (t === ',' && braces) return '|';
      return `\\${t}`;
    });
    return new RegExp(`^${re}${')'.repeat(braces)}$`);
  };
  const named = glob ? globRe(glob.replace(/^\.?\//, '')) : null;
  const wanted = (rel: string) => !named || named.test(glob!.includes('/') ? rel : rel.slice(rel.lastIndexOf('/') + 1));
  const re = pattern ? new RegExp(pattern, ignoreCase ? 'i' : '') : null;
  const found: Found = { lines: [], more: false, large: [] };
  const full = () => found.lines.length >= MAX_LINES && (found.more = true);

  const file = (abs: string, shown: string) => {
    if (!re) return void (full() || found.lines.push(shown));
    let text: string;
    try {
      if (fs.statSync(abs).size > MAX_SIZE) return void found.large.push(shown);
      const data = fs.readFileSync(abs);
      if (data.subarray(0, 8000).includes(0)) return; // not text
      text = data.toString();
    } catch {
      return; // gone, or not readable
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i].search(re);
      if (at < 0) continue;
      if (full()) return;
      const from = lines[i].length > LINE ? Math.max(0, at - LINE / 3) : 0;
      const part = lines[i].slice(from, from + LINE);
      found.lines.push(`${shown}:${i + 1}: ${from ? '…' : ''}${part}${from + LINE < lines[i].length ? '…' : ''}`);
    }
  };
  const folder = (abs: string, rel: string) => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    // Links are left alone: they can lead out of the workspace.
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (found.more) return;
      const r = rel + e.name;
      if (e.isDirectory()) e.name === '.git' || e.name === 'node_modules' || skip.includes(r.toLowerCase()) || folder(path.join(abs, e.name), `${r}/`);
      else if (e.isFile() && wanted(r)) file(path.join(abs, e.name), prefix + r);
    }
  };
  if (fs.statSync(root).isDirectory()) folder(root, '');
  else file(root, prefix.replace(/\/$/, ''));
  parentPort!.postMessage(found);
}

export function search(query: Query, signal: AbortSignal): Promise<Found> {
  if (query.pattern) new RegExp(query.pattern); // says what is wrong with it
  return new Promise((resolve, reject) => {
    const worker = new Worker(`(${work})(require)`, { eval: true, workerData: query });
    const end = (settle: () => void) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      void worker.terminate();
      settle();
    };
    const fail = (why: string) => end(() => reject(new Error(why)));
    const timer = setTimeout(() => fail(`The search took longer than ${SECONDS} seconds. Search a smaller folder, or use a simpler pattern.`), SECONDS * 1000);
    const onAbort = () => fail('Stopped by the user.');
    signal.addEventListener('abort', onAbort);
    worker.on('message', (found: Found) => end(() => resolve(found)));
    worker.on('error', (e) => fail(e.message));
  });
}
