// The git worktrees that teammates work in, so that nobody overwrites anybody: worktrees/<project>/<teammate>
// under the data dir. What is in one may be nowhere else, so Crew deletes only through git and never with force.
import fs from 'node:fs';
import path from 'node:path';
import type { Bot, KeptWorktree, Project, ProjectInfo, Worktree } from './types';
import { HOME, childEnv, db, emit } from './store';
import { isThere, projectsOf, type Folder } from './folders';
import { git } from './git';
import { detectEngine, frozen, removeContainer } from './sandbox';

const ROOT = path.join(fs.realpathSync(HOME), 'worktrees');
export const worktreeDir = (project: string, bot: string) => path.join(ROOT, project, bot);
/** Is there while a worktree is being made. Nobody has worked in it then, so after a crash it can be filled again. */
const unfinished = (dir: string) => `${dir}.new`;
/** What its container gets in place of the worktree's .git, and the user's settings for git there. */
const sideFiles = (dir: string) => ({ link: `${dir}.git`, settings: `${dir}.gitconfig` });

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
        if (bot.isolation === 'container') await writeSettings(p, dir);
      }),
    ),
  );

async function ready(project: Project, bot: Bot, dir: string, alone: () => boolean): Promise<string | undefined> {
  const { common, head } = await repoOf(project.dir);
  if (!isThere(project.dir)) throw new Error(NOT_THERE);
  const repo = real(common);
  if (fs.existsSync(dir) && !fs.existsSync(unfinished(dir)) && (await commonOf(dir)) !== repo) {
    if (movedTo(repo, dir)) await run(project.dir, ['worktree', 'repair', dir]);
    else
      await drop(dir, bot.id, alone).catch((e) => {
        throw new Error(`Your worktree in ${dir} is not of this repository, and Crew can't replace it: ${e.message}`);
      });
  }
  if (!fs.existsSync(dir) || fs.existsSync(unfinished(dir))) await make(project, bot, dir, head, repo);

  const [at, name] = (await run(dir, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD'])).split('\n');
  const branch = name === 'HEAD' ? undefined : name;
  // One that cannot be brought up to date is still good to work in.
  if (branch?.startsWith('crew/') && at !== head && (await isIn(dir, at, head))) await works(forward(bot, dir, head, alone));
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
async function forward(bot: Bot, dir: string, head: string, alone: () => boolean) {
  const step = async () => {
    if (!alone() || (await stateOf(dir)).uncommitted) return;
    if (linksOf(dir).length) return;
    await run(dir, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', head], LONG);
  };
  await (bot.isolation === 'container' ? frozen(bot.id, step) : step());
}

/**
 * Links where git keeps a worktree's state. It has none itself, but a container can put them there, and git on the
 * host then writes to where they lead: with `git commit`, a message of the teammate's choice.
 */
const linksOf = (dir: string) => fs.readdirSync(adminOf(dir), { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => path.join(adminOf(dir), e.name));

// ---------- worktrees that nobody needs any more ----------

const files = (n: number) => `${n} ${n === 1 ? 'file is' : 'files are'} not committed.`;

/** Remove a worktree and its branch, if all that is in them is also somewhere else. Throws with the reason when it stays. */
async function drop(dir: string, botId: string, free: () => boolean) {
  const repo = await commonOf(dir);
  if (fs.existsSync(unfinished(dir))) {
    if (!repo) return clear(dir);
    await fill(dir);
  }
  if (!repo) throw new Error('Its git repository is not there, or git cannot read it.');
  await detectEngine();
  if (!free()) throw new Error('The teammate is at work.');
  // From here on nothing changes it but the user, who may commit what is left in it.
  await removeContainer(botId, inContainer(path.basename(path.dirname(dir))));
  for (const l of linksOf(dir)) fs.unlinkSync(l);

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
            ? await drop(dir, id, () => !busy(id)).then(() => undefined, async (e: Error) => ({ dir, branch: (await stateOf(dir).catch(() => undefined))?.branch, why: e.message }))
            : undefined;
          if (now) kept.set(dir, now);
          else kept.delete(dir);
          if (!at && !now) for (const f of [unfinished(dir), ...Object.values(sideFiles(dir))]) fs.rmSync(f, { force: true });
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

// ---------- in a container ----------

/** A part of the container's files. Without a source it is an empty place, for as long as the container runs. */
export interface Mount {
  source?: string;
  target: string;
  readonly?: true;
}

const inContainer = (project: string) => `/crew/git/${project}`;

/** Write a file only when that changes it: git in a container may be reading it. */
function put(file: string, text: string) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text);
}

/** Write down the settings of the user, not of the repository, that commits in the container need. */
async function writeSettings(project: Project, dir: string) {
  const set = await run(project.dir, ['config', '-z', '--get-regexp', '^(user\\.(name|email)|core\\.autocrlf)$']).catch(() => ''); // none is set
  const lines = set.split('\0').filter(Boolean).map((l) => l.split('\n')).map(([key, value = '']) => `[${key.split('.')[0]}]\n\t${key.split('.')[1]} = "${value.replace(/["\\]/g, '\\$&')}"\n`);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  put(sideFiles(dir).settings, lines.join(''));
}

/**
 * How a teammate's folders are in its container: the mounts, and settings for git there.
 *
 * With a worktree it can commit, fetch and push, but not make git run anything on the user's computer. Git runs
 * the hooks and the programs that a repository's config names, and takes both from wherever a `commondir` file
 * says. So the repository is read-only, except for what those commands write. Also closed, because of what git on
 * the host does with them:
 * - logs: it writes through a link there, so a commit message could end up in the user's .bashrc.
 * - the user's branches and refs/stash: git shows them as the user's own work.
 * - COMMIT_EDITMSG: it writes the message there, and a file that is mounted can't be made a link.
 * - objects/pack and objects/info: it takes what they hold over the loose objects, without a check. So a fetch
 *   must not write a pack.
 */
export function folderMounts(bot: Bot, folders: Folder[]) {
  const mounts: Mount[] = folders.map((f) => ({ source: f.dir, target: f.as }));
  const config: [string, string][] = folders.length ? [['safe.directory', '*'], ['gc.auto', '0'], ['fetch.unpackLimit', '1000000000']] : [];
  /** A mount stays with the folder it was made for, also when another has taken its place. These tell them apart. */
  const made: string[] = [];
  for (const { project, as } of folders) {
    const dir = worktreeDir(project.id, bot.id);
    const { link, settings } = sideFiles(dir);
    const git = inContainer(project.id);
    if (fs.existsSync(settings)) {
      mounts.push({ source: settings, target: `${git}.gitconfig`, readonly: true });
      config.push([`includeIf.gitdir:${project.worktrees ? git : as}/.path`, `${git}.gitconfig`]);
    }
    if (!project.worktrees) continue;

    const admin = adminOf(dir);
    const repo = path.dirname(path.dirname(admin));
    const own = `worktrees/${path.basename(admin)}`;
    const refs = fs.existsSync(path.join(repo, 'reftable')) ? ['reftable'] : ['refs/heads/crew', 'refs/remotes', 'refs/tags'];
    const open = ['objects', ...refs, ...(fs.existsSync(path.join(repo, 'lfs')) ? ['lfs'] : []), own, `${own}/COMMIT_EDITMSG`];
    const closed = ['objects/info', 'objects/pack', `${own}/commondir`, `${own}/gitdir`, `${own}/config.worktree`];
    // What is not there cannot be mounted, and nothing can be made in a mount that is read-only.
    for (const d of [...refs, 'logs', 'objects/info', 'objects/pack', `${own}/logs`]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    for (const f of ['config.worktree', 'COMMIT_EDITMSG']) fs.appendFileSync(path.join(admin, f), '');
    put(link, `gitdir: ${git}/${own}\n`);
    mounts.push(
      { source: link, target: `${as}/.git`, readonly: true },
      { source: repo, target: git, readonly: true },
      ...open.map((p) => ({ source: path.join(repo, p), target: `${git}/${p}` })),
      ...closed.map((p) => ({ source: path.join(repo, p), target: `${git}/${p}`, readonly: true as const })),
      { target: `${git}/logs` },
      { target: `${git}/${own}/logs` },
    );
    // Git deletes refs/heads/crew when it packs what is in it. The next one can get the same inode number.
    for (const d of [dir, path.join(repo, refs[0])]) {
      const { ino, birthtimeNs } = fs.statSync(d, { bigint: true });
      made.push(`${ino} ${birthtimeNs}`);
    }
  }
  const env = config.flatMap(([key, value], i) => [`GIT_CONFIG_KEY_${i}=${key}`, `GIT_CONFIG_VALUE_${i}=${value}`]);
  return { mounts, env: env.length ? [`GIT_CONFIG_COUNT=${config.length}`, ...env] : [], made };
}
