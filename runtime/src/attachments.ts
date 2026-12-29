// Files that the user adds to messages. Crew keeps its own copy with the thread, and each teammate gets
// one in its workspace when it is about to see the message: also a teammate who is invited later.
import fs from 'node:fs';
import path from 'node:path';
import { HOME, newId, safePath } from './store';
import { IMAGE_TYPES, MAX_IMAGE_BYTES } from './tools';
import type { Attachment } from './types';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 10; // per message
const FOLDER = 'attachments';

/** Where Crew keeps a thread's files, each under its id. */
export const attachmentsDir = (threadId: string) => path.join(HOME, FOLDER, threadId);
export const dropAttachments = (threadId: string) => fs.rmSync(attachmentsDir(threadId), { recursive: true, force: true });

const SIGNATURES: [ext: string, test: (d: Buffer) => boolean][] = [
  ['.png', (d) => d.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))],
  ['.jpg', (d) => d.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))],
  ['.gif', (d) => d.subarray(0, 4).toString('latin1') === 'GIF8'],
  ['.webp', (d) => d.subarray(0, 4).toString('latin1') === 'RIFF' && d.subarray(8, 12).toString('latin1') === 'WEBP'],
];

/** A name that is safe in every file system and shell, and has an image's extension only if the data is that image. */
function nameFor(given: string, data: Buffer) {
  const clean = given.normalize('NFC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '');
  const ext = path.extname(clean);
  const stem = [...clean.slice(0, clean.length - ext.length)].slice(0, 50).join('') || 'file';
  const short = [...ext].slice(0, 9).join('');
  const image = SIGNATURES.find(([, test]) => test(data))?.[0];
  const type = IMAGE_TYPES[short.toLowerCase()];
  if (image) return type === IMAGE_TYPES[image] ? stem + short : stem + image;
  // A model refuses a request with a broken image, and Crew would take that for a model that cannot see.
  return type ? `${stem}${short}.bin` : stem + short;
}

const ID = /^(file|paste)_[0-9a-f]{12}-[\p{L}\p{N}._-]+$/u;

/** `pasted`: a picture from the user's clipboard, which counts as their own words. Whatever else they attach, someone else may have written. */
export function saveAttachment(threadId: string, name: string, data: Buffer, pasted: boolean): Attachment {
  const id = `${newId(pasted ? 'paste' : 'file')}-${nameFor(name, data)}`;
  const dir = attachmentsDir(threadId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (IMAGE_TYPES[path.extname(id).toLowerCase()] && data.length > MAX_IMAGE_BYTES) throw new Error(`${name} is ${(data.length / 1048576).toFixed(1)} MB. An image can have up to ${MAX_IMAGE_BYTES / 1048576} MB.`);
  fs.writeFileSync(path.join(dir, id), data, { mode: 0o600 });
  return findAttachment(threadId, id)!;
}

export function findAttachment(threadId: string, id: string): Attachment | undefined {
  if (!ID.test(id)) return undefined;
  const size = fs.statSync(path.join(attachmentsDir(threadId), id), { throwIfNoEntry: false })?.size;
  if (size === undefined) return undefined;
  const mediaType = IMAGE_TYPES[path.extname(id).toLowerCase()];
  return { id, name: id.slice(id.indexOf('-') + 1), size, ...(mediaType ? { mediaType } : {}) };
}

export const fromOutside = (f: Attachment) => f.id.startsWith('file_');

/** Put files into a teammate's workspace. One that is there stays as it is: the teammate may have changed it. */
export function placeAttachments(threadId: string, files: Attachment[], ws: string) {
  for (const f of files) {
    const to = safePath(ws, path.join(FOLDER, f.id));
    if (fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, fs.readFileSync(path.join(attachmentsDir(threadId), f.id)), { flag: 'wx' });
  }
}

/** What a model reads about a message's files. */
export const filesNote = (files: Attachment[] = []) =>
  files.length ? `[Attached, in your workspace: ${files.map((f) => `${FOLDER}/${f.id} (${f.size < 1024 ? `${f.size} bytes` : `${Math.round(f.size / 1024)} KB`})`).join(', ')}]` : '';
