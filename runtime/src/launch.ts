// Runs a plugin's own commands for a teammate, with a stdin and a way to end everything they started.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Bot } from './types';
import { childEnv, wsDir } from './store';
import { execInContainer } from './sandbox';
import { asSeen } from './plugins';

export interface Proc {
  child: ChildProcess;
  /** End its whole process tree. `out` is what it has printed so far. */
  kill: (out: string) => void;
  /** Its first line of output is its process group, not the command's. */
  group?: boolean;
}

/** End a process and everything it started. Elsewhere than on Windows it must lead a process group (`detached`). */
export function endTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL') {
  if (process.platform === 'win32') execFile('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true }, () => {});
  else process.kill(-child.pid!, signal);
}

/** Paths as the teammate's own computer has them, with "/". */
export function place(bot: Bot) {
  const container = bot.isolation === 'container';
  const lib = container ? path.posix : path;
  const slash = (p: string) => (container ? p : p.split(path.sep).join('/'));
  const ws = container ? '/workspace' : slash(wsDir(bot.id));
  return {
    ws,
    plugin: (name: string) => slash(asSeen(bot, name)),
    full: (p: unknown) => slash(lib.resolve(ws, String(p))),
    /** Back to a path the file tools take: relative when it is in the workspace. */
    short: (p: unknown) => {
      const rel = lib.relative(ws, lib.resolve(ws, String(p)));
      return rel === '..' || rel.startsWith(`..${lib.sep}`) || lib.isAbsolute(rel) ? String(p) : slash(rel) || '.';
    },
  };
}
export type Place = ReturnType<typeof place>;

/** What every command of a plugin finds in its environment. */
export function pluginEnv(bot: Bot, plugin: string): Record<string, string> {
  const at = place(bot);
  const root = at.plugin(plugin);
  return { CURSOR_PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root, CURSOR_PROJECT_DIR: at.ws, CLAUDE_PROJECT_DIR: at.ws, CREW_BOT: bot.name };
}

let bashP: Promise<string | undefined> | undefined;
/** The bash that comes with Git for Windows. The one on the PATH can be WSL's, which has other paths and programs. */
export const gitBash = () =>
  (bashP ??= new Promise((resolve) =>
    execFile('git', ['--exec-path'], { windowsHide: true, env: childEnv() }, (err, out) => {
      let found: string | undefined;
      if (!err) for (let d = path.resolve(out.trim()); !found && d !== path.dirname(d); d = path.dirname(d)) if (fs.existsSync(path.join(d, 'bin', 'bash.exe'))) found = path.join(d, 'bin', 'bash.exe');
      resolve(found);
    }),
  ));

const POWERSHELL_FILE = /^("[^"]+|'[^']+|[^\s"']+)\.(ps1|bat|cmd)(?=["'\s]|$)/i;

/** Start a plugin's command where the teammate's shell runs: in its container, or on this computer. `lasting`: it goes on between runs. */
export async function launch(bot: Bot, command: string, cwd: string, env: Record<string, string>, lasting = false): Promise<Proc> {
  if (bot.isolation === 'container') return execInContainer(bot, command, { cwd, env, lasting });
  const opts = { cwd, env: { ...childEnv(), ...env }, windowsHide: true };
  if (process.platform !== 'win32') {
    const child = spawn('bash', ['-lc', command], { ...opts, detached: true });
    return { child, kill: () => endTree(child) };
  }
  const bash = POWERSHELL_FILE.test(command) ? undefined : await gitBash();
  if (bash) {
    const child = spawn(bash, ['-c', 'echo $$; eval "$1"', 'bash', command], opts);
    // Windows loses track of which program bash started: its process group has them all.
    const kill = (out: string) => {
      const group = /^\d+/.exec(out)?.[0] ?? 'none';
      const script = `w="/PID ${child.pid}"; for p in /proc/[0-9]*; do [ "$(<$p/pgid)" = "${group}" ] && w="$w /PID $(<$p/winpid)"; done; taskkill /F /T $w`;
      execFile(bash, ['-c', script], { windowsHide: true, env: { ...childEnv(), MSYS_NO_PATHCONV: '1' } }, () => {});
    };
    return { child, kill, group: true };
  }
  const names = new RegExp(`\\$\\{(${Object.keys(env).join('|')})\\}`, 'g');
  const script = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $input | & ${command.replace(names, '${env:$1}')}; if ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], opts);
  return { child, kill: () => endTree(child) };
}
