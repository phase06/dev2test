// The git worktrees that teammates work in, so that nobody overwrites anybody: worktrees/<project>/<teammate>
// under the data dir. What is in one may be nowhere else, so Crew deletes only through git and never with force.
import fs from 'node:fs';
import path from 'node:path';
import type { Bot, KeptWorktree, Project, ProjectInfo, Worktree } from './types';
import { HOME, childEnv, db, emit } from './store';
import { isThere, projectsOf } from './folders';
import { git } from './git';

const ROOT = path.join(fs.realpathSync(HOME), 'worktrees');
export const worktreeDir = (project: string, bot: string) => path.join(ROOT, project, bot);
/** Is there while a worktree is being made. Nobody has worked in it then, so after a crash it can be filled again. */
const unfinished = (dir: string) => `${dir}.new`;

const QUICK = 20_000;
/** A large project takes a while to write. */
const LONG = 15 * 60_000;
/** How long the list of projects waits for git. */
const PATIENCE = 5000;

/**
 * Run git in a folder without letting the repository run anything: a teammate may have written there. It
 * looks for the repository in this folder alone, because the data dir may itself be in one.
 */
function run(dir: string, args: string[], timeout = QUICK) {
  const env = Object.fromEntries(Object.entries(childEnv()).filter(([k]) => !/^GIT_/i.test(k)));
  const set = ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'submodule.recurse=false', 'status.showUntrackedFiles=all'].flatMap((c) => ['-c', c]);
  return git(['-C', dir, ...set, ...args], { ...env, LC_ALL: 'C', GIT_CEILING_DIRECTORIES: path.dirname(dir), GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: 'none' }, timeout);
}
const works = (p: Promise<unknown>) => p.then(() => true, () => false);

const NOT_THERE = 'The folder is not there now.';
const REASONS: [RegExp, string][] = [
  [/cannot change to/, NOT_THERE],
  [/not a git repository/, 'It is not the top folder of a git repository.'],
  [/unknown revision/, 'Its git repository has no commits yet.'],
];
/** The repository of a project, and the commit the user has checked out. Throws with the reason when nobody can have a worktree of it. */
async function repoOf(dir: string) {
  const out = await run(dir, ['rev-parse', '--is-inside-work-tree', '--git-common-dir', '--show-prefix', 'HEAD^{commit}']).catch((e) => {
    throw new Error(REASONS.find(([re]) => re.test(e.message))?.[1] ?? e.message);
  });
  const [inside, common, prefix, head] = out.split('\n');
  if (inside !== 'true' || prefix) throw new Error(REASONS[1][1]);
  return { common: path.resolve(dir, common), head };
}
/** Why teammates cannot have worktrees of a folder, or undefined. */
export const noWorktrees = (dir: string) => repoOf(dir).then(() => undefined, (e: Error) => e.message);

const real = fs.realpathSync.native;
/** The repository a worktree belongs to, or '' when git cannot tell. */
const commonOf = (dir: string) => run(dir, ['rev-parse', '--git-common-dir']).then((c) => real(path.resolve(dir, c)), () => '');
/** The folder in the repository that git keeps a worktree's own state in. */
const adminOf = (dir: string) => path.resolve(dir, fs.readFileSync(path.join(dir, '.git'), 'utf8').replace(/^gitdir: |\n$/g, ''));
/** Whether a worktree is one of a repository that the user has moved. Git only goes by the name of the entry, and another worktree may have it. */
function movedTo(repo: string, dir: string) {
  try {
    return real(fs.readFileSync(path.join(repo, 'worktrees', path.basename(adminOf(dir)), 'gitdir'), 'utf8').trim()) === real(path.join(dir, '.git'));
  } catch {
    return false;
  }
}
const isIn = (dir: string, commit: string, head: string) => works(run(dir, ['merge-base', '--is-ancestor', commit, head]));

async function stateOf(dir: string) {
  const lines = (await run(dir, ['status', '--porcelain=v2', '--branch', '--ignore-submodules=all'])).split('\n');
  const field = (name: string) => lines.find((l) => l.startsWith(`# branch.${name} `))?.slice(`# branch.${name} `.length);
  const branch = field('head');
  return { commit: field('oid')!, branch: branch === '(detached)' ? undefined : branch, uncommitted: lines.filter((l) => l && !l.startsWith('#')).length };
}

const queues = new Map<string, Promise<unknown>>();
/** One change to a project's worktrees at a time. */
function serial<T>(project: string, step: () => Promise<T>): Promise<T> {
  const next = (queues.get(project) ?? Promise.resolve()).then(step);
  queues.set(project, next.catch(() => {}));
  return next;
}

/** How it went when a teammate's last run asked for its worktree. */
const outcomes = new Map<string, { branch?: string; why?: string }>();
/** A teammate's worktree: its branch, or why it cannot be used. */
export const worktreeOf = (project: string, bot: string) => outcomes.get(worktreeDir(project, bot)) ?? { why: 'Your worktree of it is made when your next run starts.' };

/**
 * Get a teammate's projects ready for a run. One that cannot be used counts as missing: the user's own checkout is
 * never used instead. `alone` says whether the teammate has no other run going.
 */
export const readyProjects = (bot: Bot, alone: () => boolean) =>
  Promise.all(
    projectsOf(bot).map((p) =>
      serial(p.id, async () => {
        const dir = worktreeDir(p.id, bot.id);
        if (p.worktrees)
          outcomes.set(dir, await ready(p, bot, dir, alone).then((branch) => ({ branch }), (e: Error) => ({ why: e.message })));
      }),
    ),
  );

async function ready(project: Project, bot: Bot, dir: string, alone: () => boolean): Promise<string | undefined> {
  if (bot.isolation === 'container') throw new Error('Teammates with a container of their own cannot have a git worktree yet.');
  const { common, head } = await repoOf(project.dir);
  if (!isThere(project.dir)) throw new Error(NOT_THERE);
  const repo = real(common);
  if (fs.existsSync(dir) && !fs.existsSync(unfinished(dir)) && (await commonOf(dir)) !== repo) {
    if (movedTo(repo, dir)) await run(project.dir, ['worktree', 'repair', dir]);
    else
      await drop(dir, alone).catch((e) => {
        throw new Error(`Your worktree in ${dir} is not of this repository, and Crew can't replace it: ${e.message}`);
      });
  }
  if (!fs.existsSync(dir) || fs.existsSync(unfinished(dir))) await make(project, bot, dir, head, repo);

  const [at, name] = (await run(dir, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])).split('\n');
  const branch = name === 'HEAD' ? undefined : name;
  // One that cannot be brought up to date is still good to work in.
  if (branch?.startsWith('crew/') && at !== head && (await isIn(dir, at, head))) await works(forward(dir, head, alone));
  return branch;
}

const slug = (bot: Bot) => bot.name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || bot.id;

async function make(project: Project, bot: Bot, dir: string, head: string, repo: string) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.writeFileSync(unfinished(dir), '');
  try {
    if ((await commonOf(dir)) !== repo) {
      if (fs.existsSync(dir)) clear(dir);
      // The user deleted the folder, or a crash came early: git may still have it on record.
      await works(run(project.dir, ['worktree', 'unlock', dir]));
      await works(run(project.dir, ['worktree', 'remove', dir]));
      const taken = (await run(project.dir, ['worktree', 'list', '--porcelain'])).split('\n');
      const first = `crew/${slug(bot)}`;
      let branch = first;
      for (let n = 2; taken.includes(`branch refs/heads/${branch}`); n++) branch = `${first}-${n}`;
      const old = await works(run(project.dir, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]));
      await run(project.dir, ['worktree', 'add', '--no-checkout', ...(old ? [dir, branch] : ['-b', branch, dir, head])]);
    }
    await fill(dir);
    await works(run(dir, ['worktree', 'lock', '--reason', `Crew: ${bot.name}`, dir]));
  } finally {
    if (!fs.existsSync(dir)) fs.rmSync(unfinished(dir), { force: true });
  }
}

/** Delete the folder of a worktree that a crash left without files. Throws when there are any. */
function clear(dir: string) {
  fs.rmSync(path.join(dir, '.git'), { force: true });
  fs.rmdirSync(dir);
}

/** Write the files of a worktree that nobody has worked in, also when a crash cut that off before. */
async function fill(dir: string) {
  fs.rmSync(path.resolve(dir, await run(dir, ['rev-parse', '--git-path', 'index.lock'])), { force: true });
  await run(dir, ['reset', '--hard', '--quiet'], LONG);
  fs.rmSync(unfinished(dir));
}

/** Bring a worktree without work of its own up to what the user has checked out. */
async function forward(dir: string, head: string, alone: () => boolean) {
  if (!alone() || (await stateOf(dir)).uncommitted) return;
  await run(dir, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', head], LONG);
}

// ---------- worktrees that nobody needs any more ----------

const files = (n: number) => `${n} ${n === 1 ? 'file is' : 'files are'} not committed.`;

/** Remove a worktree and its branch, if all that is in them is also somewhere else. Throws with the reason when it stays. */
async function drop(dir: string, free: () => boolean) {
  const repo = await commonOf(dir);
  if (fs.existsSync(unfinished(dir))) {
    if (!repo) return clear(dir);
    await fill(dir);
  }
  if (!repo) throw new Error('Its git repository is not there, or git cannot read it.');
  const { commit, branch, uncommitted } = await stateOf(dir);
  if (uncommitted) throw new Error(files(uncommitted));
  // Changes in files that git was told not to look at: neither status nor remove sees them.
  const unseen = (await run(dir, ['ls-files', '-v', '-z'])).split('\0').filter((l) => /^[a-z]/.test(l) || (/^S/.test(l) && fs.existsSync(path.join(dir, l.slice(2)))));
  if (unseen.length) throw new Error(files(unseen.length));
  const merged = await isIn(repo, commit, 'HEAD');
  if (!branch && !merged) throw new Error('It has commits that are on no branch.');

  if (!free()) throw new Error('The teammate is at work.');
  await works(run(repo, ['worktree', 'unlock', dir]));
  try {
    await run(repo, ['worktree', 'remove', dir], LONG);
  } catch (e) {
    await works(run(repo, ['worktree', 'lock', '--reason', 'Crew: it has work that is nowhere else', dir]));
    throw e;
  }
  if (merged && branch?.startsWith('crew/')) await works(run(repo, ['branch', '-d', branch]));
}

/** What the last look found in worktrees that nobody needs. */
const kept = new Map<string, KeptWorktree>();
export const keptWorktrees = () => [...kept.values()].filter((k) => fs.existsSync(k.dir));

const namesIn = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

/**
 * Remove the worktrees that nobody needs. It compares what is on disk with what is wanted, so it also ends
 * what a crash cut off. Those of a teammate that is `busy` wait for the end of its run.
 */
export async function tidyWorktrees(busy: (botId: string) => boolean) {
  await Promise.all(
    namesIn(ROOT).map((project) =>
      serial(project, async () => {
        const place = path.join(ROOT, project);
        for (const id of new Set(namesIn(place).map((name) => name.split('.')[0]))) {
          const dir = worktreeDir(project, id);
          const bot = db.bots.find((b) => b.id === id);
          const at = bot && projectsOf(bot).find((p) => p.id === project);
          const idle = !at?.worktrees && fs.existsSync(dir);
          if (idle && busy(id)) continue;
          const was = kept.get(dir);
          const now = idle
            ? await drop(dir, () => !busy(id)).then(() => undefined, async (e: Error) => ({ dir, branch: (await stateOf(dir).catch(() => undefined))?.branch, why: e.message }))
            : undefined;
          if (now) kept.set(dir, now);
          else kept.delete(dir);
          if (!at && !now) fs.rmSync(unfinished(dir), { force: true });
          if ((idle && !now) || JSON.stringify(was) !== JSON.stringify(now)) emit({ type: 'changed', what: 'projects' });
        }
        if (!namesIn(place).length) fs.rmdirSync(place);
      }),
    ),
  );
}

// ---------- what the user sees ----------

async function lookAt(p: Project): Promise<ProjectInfo> {
  const repo = await repoOf(p.dir).catch((e: Error) => e);
  if (repo instanceof Error) return { ...p, noWorktrees: repo.message, copies: [] };
  const copies = db.bots
    .filter((b) => p.worktrees && projectsOf(b).includes(p))
    .map(async (b): Promise<Worktree[]> => {
      const dir = worktreeDir(p.id, b.id);
      if (!fs.existsSync(dir) || fs.existsSync(unfinished(dir))) return [];
      const { commit, branch, uncommitted } = await stateOf(dir);
      return [{ botId: b.id, branch, uncommitted, ahead: Number(await run(dir, ['rev-list', '--count', `${repo.head}..${commit}`])) }];
    });
  return { ...p, copies: (await Promise.all(copies.map((c) => c.catch(() => [])))).flat() };
}

/** Projects on a drive that does not answer. They are not asked again until it does. */
const slow = new Set<string>();
/** A project with what git says about it now. */
export async function projectInfo(p: Project): Promise<ProjectInfo> {
  const late: ProjectInfo = { ...p, noWorktrees: 'git did not answer in time.', copies: [] };
  if (slow.has(p.dir)) return late;
  const asked = lookAt(p);
  let timer: NodeJS.Timeout;
  const patience = new Promise<ProjectInfo>((resolve) => {
    timer = setTimeout(() => {
      slow.add(p.dir);
      void asked.finally(() => slow.delete(p.dir));
      resolve(late);
    }, PATIENCE);
  });
  return Promise.race([asked, patience]).finally(() => clearTimeout(timer));
}
