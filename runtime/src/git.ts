// How Crew itself runs git. It never asks anything, and what it says of an error holds no password or token.
import { execFile } from 'node:child_process';
import { childEnv, publicSource } from './store';

export const git = (args: string[], env: NodeJS.ProcessEnv = childEnv(), timeout = 180_000) =>
  new Promise<string>((resolve, reject) => {
    const late = () => reject(new Error(`git did not finish in ${timeout / 1000} seconds.`));
    // One that waits for a drive that is gone cannot be killed, and then its end never comes.
    const timer = setTimeout(late, timeout + 1000).unref();
    execFile('git', args, { timeout, maxBuffer: 64e6, windowsHide: true, env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } }, (err, out, stderr) => {
      clearTimeout(timer);
      if (!err) return resolve(out.trim());
      if (err.killed) return late();
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error('git is not installed on this runtime. Install it and try again.'));
      reject(new Error(`git failed: ${publicSource(stderr.trim().slice(-600) || err.message)}`));
    });
  });
