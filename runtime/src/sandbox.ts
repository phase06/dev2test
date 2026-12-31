// Per-bot container isolation. Each isolated bot gets one long-lived container (Docker or Podman)
// with only its own workspace, the folders of its projects and (read-only) the installed plugins mounted, and its shell commands run there via `exec`.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { Bot } from './types';
import { HOME, db, wsDir } from './store';
import { foldersOf } from './folders';
import { folderMounts, type Mount } from './worktrees';
import { CONTAINER_PLUGINS, PLUGINS_DIR } from './plugins';

let engine: string | null = null;
let version = '';
let checked = 0;
let looking: Promise<void> = Promise.resolve();
/** The containers that a crash of this runtime left running are stopped. */
let cleared: Promise<void> | undefined;

const sh = (cmd: string, args: string[], timeout = 60000) =>
  new Promise<{ ok: boolean; out: string }>((resolve) =>
    execFile(cmd, args, { timeout, maxBuffer: 4e6 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim() }),
    ),
  );
const eng = (args: string[], timeout?: number) => sh(engine!, args, timeout);

/**
 * Look for a working container engine. Cheap to call often: results are cached for 15 s. The first
 * time it finds one, it also ends what a crash left running, so nothing may run in a container before.
 */
export function detectEngine(force = false): Promise<void> {
  if (force || Date.now() - checked >= 15000) {
    checked = Date.now();
    looking = lookForEngine();
  }
  return looking;
}

async function lookForEngine() {
  const candidates = process.env.CREW_CONTAINER_ENGINE ? [process.env.CREW_CONTAINER_ENGINE] : ['docker', 'podman'];
  for (const c of candidates) {
    const r = await sh(c, ['version', '--format', '{{.Server.Version}}'], 8000);
    // Docker on Windows can be set to run Windows containers, and Crew's are Linux ones.
    if (r.ok && r.out && (await sh(c, ['version', '--format', '{{.Server.Os}}'], 8000)).out !== 'windows') {
      engine = c;
      version = r.out.split('\n')[0];
      return (cleared ??= stopLeftovers());
    }
  }
  engine = null;
  version = '';
}

export const sandboxInfo = () => ({ available: !!engine, engine: engine || '', version });

const rtLabel = crypto.createHash('sha1').update(HOME).digest('hex').slice(0, 12);
export const containerName = (botId: string) => `crew-${botId}`;
const LIST_RUNNING = ['ps', '-q', '--filter', `label=crew.rt=${rtLabel}`];
const STOP = ['stop', '-t', '1'];

/** Otherwise a command from before the crash works beside the run that goes on, on the same files. */
async function stopLeftovers() {
  const ids = (await eng(LIST_RUNNING, 5000)).out.match(/^[0-9a-f]{12,}$/gm); // the output can hold warnings too
  if (ids) await eng([...STOP, ...ids], 20000);
}

/**
 * What this runtime tracks per isolated bot. Its container and its network are both named
 * `crew-<botId>`, and the settings the container was built from are on its `crew.cfg` label, so
 * only what the engine cannot tell us is kept here.
 */
type Box = {
  /** Commands running in the container now. A settings change never rebuilds it under them. */
  running: number;
  /** Chains this bot's create, rebuild and remove steps so they never overlap. */
  lock: Promise<unknown>;
};
const boxes = new Map<string, Box>();

function serial<T>(botId: string, step: (box: Box) => Promise<T>): Promise<T> {
  let box = boxes.get(botId);
  if (!box) boxes.set(botId, (box = { running: 0, lock: Promise.resolve() }));
  const p = box.lock.then(() => step(box));
  box.lock = p.catch(() => {});
  return p;
}

/** The home folder in a container. */
export const containerHome = () => (!db.config.sandbox.asRoot && process.getuid ? '/tmp' : '/root');

/**
 * Make sure the bot's container exists, matches the current settings and is running.
 * When the settings changed while commands still run in it, it is kept until it is idle: commands
 * started meanwhile run in the old container too, and the first one after that rebuilds it.
 */
async function prepare(bot: Bot, box: Box): Promise<string> {
  await detectEngine();
  if (!engine)
    // Fail closed: an isolated bot must never silently fall back to the host.
    throw new Error(
      `${bot.name} is set to run in its own container, but no container engine (Docker or Podman, with Linux containers) is running on this runtime. Start one, or switch ${bot.name} to "Host" in its profile.`,
    );
  const cfg = db.config.sandbox;
  const ws = wsDir(bot.id);
  const name = containerName(bot.id);
  const network = cfg.network ? name : 'none';
  const plugins = `${PLUGINS_DIR}:${CONTAINER_PLUGINS}:ro`;
  // Unlike -v, --mount takes any path, and does not create a folder that is gone. It reads the fields as CSV.
  const field = (s: string) => (/[",]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
  const mount = ({ source, target, readonly }: Mount) => (source ? `type=bind,${field(`source=${source}`)},target=${target}${readonly ? ',readonly' : ''}` : `type=tmpfs,target=${target},tmpfs-mode=1777`);
  const { mounts, env, made } = folderMounts(bot, foldersOf(bot));
  const folders = [...mounts.flatMap((m) => ['--mount', mount(m)]), ...env.flatMap((e) => ['-e', e])];
  const hash = crypto.createHash('sha1').update(JSON.stringify([cfg.image, network, cfg.asRoot, ws, plugins, ...folders, ...made])).digest('hex').slice(0, 12);

  const ins = await eng(['inspect', '-f', '{{index .Config.Labels "crew.cfg"}} {{.State.Running}}', name]);
  if (ins.ok) {
    const [h, running] = ins.out.split(' ');
    if (h === hash || box.running) {
      if (running !== 'true') {
        const s = await eng(['start', name]);
        if (!s.ok) throw new Error(`Could not start ${bot.name}'s container: ${s.out}`);
      }
      return name;
    }
    await eng(['rm', '-f', name]); // settings changed: rebuild (the workspace and the folders are mounts, so nothing in them is lost)
  }

  // Each bot gets its own bridge so bots cannot reach each other's servers. Docker isolates
  // separate bridges by default; Podman only with `isolate`.
  if (!cfg.network) await eng(['network', 'rm', name]);
  else if (!(await eng(['network', 'inspect', name])).ok) {
    const podman = /podman/i.test((await eng(['--version'])).out);
    const n = await eng(['network', 'create', ...(podman ? ['--opt', 'isolate=true'] : []), '--label', `crew.bot=${bot.id}`, '--label', `crew.rt=${rtLabel}`, name]);
    if (!n.ok) throw new Error(`Could not create ${bot.name}'s network: ${n.out}`);
  }

  const args = [
    'run', '-d', '--name', name, '--init',
    '--label', `crew.bot=${bot.id}`, '--label', `crew.cfg=${hash}`, '--label', `crew.rt=${rtLabel}`,
    '-v', `${ws}:/workspace`, '-v', plugins, ...folders, '-w', '/workspace', '--network', network,
    '--security-opt', 'no-new-privileges', '--pids-limit', '1024',
  ];
  if (!cfg.asRoot && process.getuid) args.push('--user', `${process.getuid()}:${process.getgid!()}`, '-e', `HOME=${containerHome()}`);
  args.push(cfg.image, 'sleep', 'infinity');
  const r = await eng(args, 15 * 60000); // the first run may pull the image
  if (!r.ok) throw new Error(`Could not create ${bot.name}'s container from image "${cfg.image}": ${r.out.slice(-600)}`);
  return name;
}

/**
 * Start a command inside the bot's container. `setsid -w` runs it in its own process group and
 * passes its exit code through; the group id and the waiting setsid's pid go to a pid file so
 * `kill()` can stop everything it spawned. Killing the local `exec` client alone would leave it
 * running inside the container. With `own`, it gets a stdin, and a working directory and environment
 * of its own; a `lasting` one does not hold up a rebuild.
 */
export async function execInContainer(bot: Bot, command: string, own?: { cwd: string; env: Record<string, string>; lasting: boolean }): Promise<{ child: ChildProcess; kill: () => void }> {
  const { name, box } = await serial(bot.id, async (box) => {
    const name = await prepare(bot, box);
    if (!own?.lasting) box.running++;
    return { name, box };
  });
  const rid = crypto.randomBytes(5).toString('hex');
  const child = spawn(
    engine!,
    ['exec', ...(own ? ['-i'] : []), '-w', own?.cwd ?? '/workspace', ...Object.entries({ CREW_BOT: bot.name, ...own?.env }).flatMap(([k, v]) => ['-e', `${k}=${v}`]), name, 'setsid', '-w', 'bash', '-c', 'echo "$$ $PPID" > /tmp/crew-$0.pid; exec bash -lc "$1"', rid, command],
    { stdio: [own ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
  );
  let done = !!own?.lasting;
  const release = () => {
    if (!done) box.running--;
    done = true;
  };
  child.on('close', release).on('error', release);
  // The waiting setsid dies first, or it prints "did not exit normally" into the output. Its pid
  // reads as 0 if setsid did not have to fork, and `kill 0` would kill this kill command instead.
  const kill = () => {
    void eng(['exec', name, 'bash', '-c', `read g w < /tmp/crew-${rid}.pid; [ "$w" -gt 1 ] && kill -9 $w; kill -9 -- -$g`], 10000).then(() => child.kill());
  };
  return { child, kill };
}

/** Run a step while nothing in the bot's container can change a file. What runs there goes on after it. */
export async function frozen(botId: string, step: () => Promise<void>) {
  await detectEngine();
  if (!engine) throw new Error('No container engine is running.'); // a container may go on without it
  const name = containerName(botId);
  await serial(botId, async () => {
    const { ok } = await eng(['pause', name]);
    if (!ok && (await eng(['inspect', '-f', '{{.State.Running}}', name])).out === 'true') throw new Error('Could not pause the container.');
    try {
      await step();
    } finally {
      if (ok) await eng(['unpause', name]);
    }
  });
}

/** Remove a bot's container; with `having`, only one that has a mount there. */
export async function removeContainer(botId: string, having?: string) {
  if (!engine) return;
  const name = containerName(botId);
  await serial(botId, async () => {
    if (having && !(await eng(['inspect', '-f', '{{range .Mounts}}{{println .Destination}}{{end}}', name])).out.split(/\r?\n/).includes(having)) return;
    await eng(['rm', '-f', name]);
    await eng(['network', 'rm', name]);
  });
  boxes.delete(botId);
}

/** Stop this runtime's containers on shutdown (they restart on demand). */
export function stopContainers() {
  if (!engine) return;
  try {
    const ids = execFileSync(engine, LIST_RUNNING, { timeout: 5000 }).toString().split('\n').filter(Boolean);
    if (ids.length) execFileSync(engine, [...STOP, ...ids], { timeout: 20000 });
  } catch {
    /* best effort */
  }
}
