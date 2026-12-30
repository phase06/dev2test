// The folders of the user's computer that a teammate works in, besides its own workspace: which there are, and the paths it knows them by.
import fs from 'node:fs';
import path from 'node:path';
import type { Bot, Project } from './types';
import { current, db, safePath, wsDir } from './store';

export interface Folder {
  project: Project;
  /** On the runtime's computer, without links: the project's folder. */
  dir: string;
  /** As the teammate's shell and tools see it. */
  as: string;
}
interface Located {
  /** The folder the file is in, or the workspace. */
  root: string;
  file: string;
  /** The root's path as the teammate writes it, without a "/" at the end. '' in the workspace, where paths are relative. */
  as: string;
}

/** Whether a path is another one, or in it. */
export const within = (dir: string, p: string, lib: path.PlatformPath = path) => {
  const rel = lib.relative(dir, p);
  return rel !== '..' && !rel.startsWith(`..${lib.sep}`) && !lib.isAbsolute(rel);
};

/** A link put in a folder's place later would lead a teammate somewhere the user did not choose. */
export const isThere = (dir: string) => {
  try {
    return fs.realpathSync(dir) === dir && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

/** The projects a teammate works on, as the user has them now. */
export const projectsOf = (bot: Bot) => db.projects.filter((p) => p.everyone || current(bot).projects?.includes(p.id));

const all = (bot: Bot) => {
  const taken = new Set<string>();
  return projectsOf(bot).map((project) => {
    const { dir } = project;
    const name = path.basename(project.dir).replace(/[^\w.-]/g, '-') || 'folder';
    let as = bot.isolation === 'container' ? `/folders/${name}` : dir;
    for (let n = 2; taken.has(as); n++) as = `/folders/${name}-${n}`;
    taken.add(as);
    return { project, dir, as, why: isThere(dir) ? undefined : 'The folder is not there now.' };
  });
};

/** The folders of a teammate's projects, without those it cannot use now. */
export const foldersOf = (bot: Bot) => all(bot).filter((f) => !f.why);
/** The projects it cannot use now, and why. */
export const missingProjects = (bot: Bot) => all(bot).filter((f) => f.why);

/** Find the file that a teammate means by a path. Throws when it is in neither its workspace nor its folders, also when a link leads there. */
export function locate(bot: Bot, p: unknown): Located {
  const container = bot.isolation === 'container';
  const lib = container ? path.posix : path;
  const ws = wsDir(bot.id);
  const asked = String(p || '.');
  const full = lib.resolve(container ? '/workspace' : ws, asked);
  const folder = foldersOf(bot).find((f) => within(f.as, full, lib));
  const root = fs.realpathSync(folder?.dir ?? ws);
  return { root, file: folder ? safePath(root, lib.relative(folder.as, full)) : safePath(root, asked), as: folder?.as.replace(/[\\/]+$/, '') ?? '' };
}

/** The path that a teammate's tools take for a file in such a root, with "/". '' is the workspace itself. */
export const nameIn = ({ root, as }: Located, file: string) => [as, path.relative(root, file).split(path.sep).join('/')].filter(Boolean).join('/');
