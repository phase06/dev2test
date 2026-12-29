import { useEffect, useState } from 'react';
import type { Attachment, Runtime } from './api';
import { Icon } from './ui';

/** A file in the message box, not sent yet. `pasted`: a picture that the user made, such as a screenshot. */
export interface DraftFile {
  file: File;
  pasted: boolean;
}

// As in the runtime (attachments.ts), so that a file that is too large is refused before it is sent.
const MAX_FILES = 10;
const MAX_MB = 25;
const MAX_IMAGE_MB = 5;
const isImage = (f: File) => /^image\/(png|jpeg|gif|webp)$/.test(f.type);

/** Why these files cannot be attached, if so. */
export function refusal(files: DraftFile[]): string {
  if (files.length > MAX_FILES) return `A message can have up to ${MAX_FILES} files.`;
  const large = files.find(({ file }) => file.size > (isImage(file) ? MAX_IMAGE_MB : MAX_MB) * 1048576);
  return large ? `${large.file.name} is too large. ${isImage(large.file) ? `An image can have up to ${MAX_IMAGE_MB}` : `A file can have up to ${MAX_MB}`} MB.` : '';
}

/** Files on the clipboard. Office apps put a picture of the copied text beside it; the text is what the user wants then. */
export function pastedFiles(data: DataTransfer): DraftFile[] {
  if (data.types.includes('text/plain')) return [];
  // The browser names a picture without a file "image.png". One copied from a web page comes with HTML.
  return [...data.files].map((file) => ({ file, pasted: file.name === 'image.png' && !data.types.includes('text/html') }));
}

/** Dropped files, or null when a folder is among them. */
export function droppedFiles(data: DataTransfer): DraftFile[] | null {
  if ([...data.items].some((i) => i.webkitGetAsEntry?.()?.isDirectory)) return null;
  return [...data.files].map((file) => ({ file, pasted: false }));
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function Preview({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url ? <img src={url} alt="" /> : null;
}

export function DraftFiles({ files, onRemove }: { files: DraftFile[]; onRemove: (f: DraftFile) => void }) {
  if (!files.length) return null;
  return (
    <ul className="attached" aria-label="Attached files">
      {files.map((f, i) => (
        <li key={i}>
          {isImage(f.file) && <Preview file={f.file} />}
          <span title={f.file.name}>{f.pasted ? 'Pasted picture' : f.file.name}</span>
          <small>{size(f.file.size)}</small>
          <button className="icon-btn" onClick={() => onRemove(f)} aria-label={`Remove ${f.pasted ? 'pasted picture' : f.file.name}`}><Icon name="x" size={12} /></button>
        </li>
      ))}
    </ul>
  );
}

/** The files of a message. */
export function MessageFiles({ rt, threadId, files }: { rt: Runtime; threadId: string; files: Attachment[] }) {
  const others = files.filter((f) => !f.mediaType);
  return (
    <>
      {files.filter((f) => f.mediaType).map((f) => (
        <a key={f.id} className="picture" href={rt.client.attachmentUrl(threadId, f.id)} target="_blank" rel="noreferrer" title={f.name}>
          <img src={rt.client.attachmentUrl(threadId, f.id)} alt={f.name} />
        </a>
      ))}
      {others.length > 0 && (
        <ul className="attached">
          {others.map((f) => (
            <li key={f.id}><a href={rt.client.attachmentUrl(threadId, f.id)} target="_blank" rel="noreferrer">{f.name}</a><small>{size(f.size)}</small></li>
          ))}
        </ul>
      )}
    </>
  );
}
