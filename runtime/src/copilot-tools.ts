// Copilot CLI's own tools, for a teammate that is set to use them. Copilot carries them out, but each call is one of the
// run like any other, with the same switches, approvals, plugin hooks and history. Files stay confined to the workspace and the teammate's folders.
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Bot } from './types';
import { db, safePath, wsDir } from './store';
import { locate, nameIn } from './folders';
import { ownCall } from './copilot';
import { pluginFile } from './plugins';
import { coversOutside, fetches, GUIDE, guidesFor, IMAGE_TYPES, inOutside, MAX_IMAGE_BYTES, type Tool, type ToolCtx } from './tools';

/** A teammate in a container can't have them: Copilot runs on the host, and so would its tools. */
export const usesCopilotTools = (bot: Bot) =>
  bot.toolset === 'copilot' && bot.isolation !== 'container' && db.config.providers.find((p) => p.id === bot.providerId)?.kind === 'copilot';

/** The files a patch is about, in the lines that name them. */
const PATCHED = /^(\*\*\* (?:Add File|Update File|Delete File|Move to): )(.+?)[ \t]*$/gm;
/** The same lines written in a way that Copilot might still take. */
const LIKE_PATCHED = /^\s*\*\*\*\s*(?:Add File|Update File|Delete File|Move to)\s*:/gim;
export const patchedFiles = (patch: unknown) => [...String(patch).matchAll(PATCHED)].map((m) => m[2]);

type Find = (p: unknown) => string;
interface Spec {
  names: string[];
  needs?: 'shell' | 'files';
  risky?: true;
  does: string;
  /** What it takes, by Copilot's names. */
  takes: string[];
  untrusted?: Tool['untrusted'];
  /** The input for Copilot, with every path through `find`, which throws when it is not the teammate's to use. */
  input?: (a: any, find: Find, at: { ws: string; name: string; commands?: string }) => object | string;
  /** The files that the result is about. Unset: it is a command, which may use any. */
  files?: (a: any) => unknown[];
}

const SH = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const PS = (s: string) => `'${s.replaceAll("'", "''")}'`;
const SHELLS = process.platform === 'win32' ? ['powershell', 'bash'] : ['bash'];
const all = (prefix: string) => SHELLS.map((s) => `${prefix}_${s}`);
const pathsOf = (a: any): unknown[] => [a.paths ?? a.path ?? '.'].flat();
const searchIn = (a: any, find: Find) => ({ ...a, path: undefined, paths: pathsOf(a).map(find) });
/** Runs whose commands fetched something, which what they print later may hold. */
const fetched = new WeakSet<ToolCtx>();

const SPECS: Spec[] = [
  {
    names: SHELLS,
    needs: 'shell',
    risky: true,
    does: 'Run a shell command on the computer, starting in the workspace.',
    takes: ['command', 'description', 'shellId', 'mode', 'initial_wait', 'detach'],
    untrusted: (a, ctx) => fetches(a, ctx) && !!fetched.add(ctx),
    input: (a, _, { ws, name, commands }) => {
      if (a.detach) throw new Error('A command can\'t outlive your reply here. Use mode "async" without detach.');
      const enter = name === 'powershell' ? `Set-Location -LiteralPath ${PS(ws)} -ErrorAction Stop` : `: > ${SH(`${commands}/`)}$$; cd ${SH(ws)} || exit`;
      return { ...a, command: `${enter}\n${a.command}` };
    },
  },
  { names: all('read'), needs: 'shell', does: 'Read what a running command has printed.', takes: ['shellId', 'delay'], untrusted: (_, ctx) => fetched.has(ctx) },
  { names: all('stop'), needs: 'shell', does: 'Stop a running command.', takes: ['shellId'] },
  { names: all('list'), needs: 'shell', does: 'List the running commands.', takes: [] },
  {
    names: ['view'],
    needs: 'files',
    does: 'Read a file, or list a folder.',
    takes: ['path', 'view_range', 'forceReadLargeFiles'],
    untrusted: (a, ctx) => !pluginFile(ctx.bot, String(a.path)) && inOutside(ctx.bot, a.path),
    input: (a, find) => ({ ...a, path: find(a.path) }),
    files: (a) => [a.path],
  },
  {
    names: ['rg', 'grep'],
    needs: 'files',
    does: 'Search the text of files in the workspace.',
    takes: ['pattern', 'paths', 'path', 'output_mode', 'glob', 'type', '-i', '-A', '-B', '-C', '-n', 'head_limit', 'multiline'],
    untrusted: (a, ctx) => pathsOf(a).some((p) => !pluginFile(ctx.bot, String(p)) && coversOutside(ctx.bot, p)),
    input: searchIn,
    files: pathsOf,
  },
  {
    names: ['glob'],
    needs: 'files',
    does: 'Find files of the workspace by name.',
    takes: ['pattern', 'paths', 'path'],
    input: searchIn,
    files: pathsOf,
  },
  {
    names: ['create'],
    needs: 'files',
    risky: true,
    does: 'Create a text file.',
    takes: ['path', 'file_text'],
    input: (a, find) => ({ ...a, path: find(a.path) }),
    files: (a) => [a.path],
  },
  {
    names: ['edit'],
    needs: 'files',
    risky: true,
    does: 'Replace exact text in a file.',
    takes: ['path', 'old_str', 'new_str'],
    input: (a, find) => ({ ...a, path: find(a.path) }),
    files: (a) => [a.path],
  },
  {
    names: ['apply_patch'],
    needs: 'files',
    risky: true,
    does: 'Create, change, move and delete files by a patch.',
    takes: ['patch'],
    input: (a, find) => {
      const patch = String(a.patch);
      if (patch.match(LIKE_PATCHED)?.length !== patchedFiles(patch).length) throw new Error('Write each line that names a file exactly like "*** Update File: path", from the start of the line.');
      return patch.replace(PATCHED, (_, what, file) => what + find(file));
    },
    files: (a) => patchedFiles(a.patch),
  },
  { names: ['sql'], does: "Keep the session's to-do list, in a small database of its own.", takes: ['description', 'query'] },
];

/** Give a path its place in the workspace or a folder, and refuse one that is outside. What only reads may also use plugins, and output that Copilot put aside. */
const finder = (ctx: ToolCtx, reads: boolean, tmp?: string): Find => (p) => {
  const file = path.resolve(ctx.ws, String(p ?? '.'));
  if (reads && tmp && file.startsWith(tmp + path.sep)) return safePath(tmp, file);
  return (reads && pluginFile(ctx.bot, file)) || locate(ctx.bot, file).file;
};
const works = (find: Find, p: unknown) => {
  try {
    return !!find(p);
  } catch {
    return false;
  }
};

/** What Crew's own file tools give with a result too: a project's instructions, and an image to keep in the conversation. */
async function extras(ctx: ToolCtx, files: unknown[], viewed: boolean) {
  const own = files.filter((p) => works((f) => locate(ctx.bot, f).file, p));
  const guides = own.map((p) => guidesFor(ctx, p)).join('');
  const images: string[] = [];
  for (const at of viewed ? own.map((p) => locate(ctx.bot, p)) : [])
    if (IMAGE_TYPES[path.extname(at.file).toLowerCase()] && (await fs.stat(at.file)).size <= MAX_IMAGE_BYTES) images.push(nameIn(at, at.file));
  return { guides, images };
}

export function copilotTools(bot: Bot): Tool[] {
  const cwd = wsDir(bot.id);
  return SPECS.flatMap((s) =>
    s.names.map((name): Tool => ({
      beside: 'own',
      risky: s.risky,
      needs: s.needs,
      untrusted: s.untrusted,
      def: { name, description: s.does, parameters: { type: 'object', properties: Object.fromEntries(s.takes.map((k) => [k, {}])) }, builtIn: { cwd } },
      settle: (ctx, id, text) => ownCall(ctx.runId, id).settle(text),
      run: async (a, ctx, _, id) => {
        const call = ownCall(ctx.runId, id);
        const find = finder(ctx, !s.risky, call.tmp);
        const text = await call.carryOut(s.input ? s.input(a, find, { ws: ctx.ws, name, commands: call.commands }) : a, ctx.signal, s.files && ((file) => works(find, file)));
        const { guides, images } = await extras(ctx, s.files?.(a) ?? [], name === 'view');
        const guideRead = !s.risky && s.files?.(a).some((p) => path.basename(String(p)) === GUIDE);
        return { text: text + guides, images, outside: !!guides || guideRead };
      },
    })),
  );
}
