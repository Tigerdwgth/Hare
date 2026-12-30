// lib/doc-titles.mts
// The title of a document for the document list (docs/project-docs.md): the first heading of Markdown, the <title> of HTML,
// when that is near the top.
import fs from 'node:fs';
import path from 'node:path';
import { firstHeading, pageTitle } from './doc-heading.mts';

const HEAD_BYTES = 4096, MAX_CACHED = 5000, AT_ONCE = 16;

async function readTitle(file: string, kind: string): Promise<string | undefined> {
  const handle = await fs.promises.open(file);
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    const text = buffer.toString('utf8', 0, bytesRead);
    if (kind === 'html') return pageTitle(text);
    return firstHeading(bytesRead < HEAD_BYTES ? text : text.slice(0, text.lastIndexOf('\n') + 1));   // the last line may be cut off
  } finally { await handle.close(); }
}

/** file → its title when it had this size and this time */
const known = new Map<string, { size: number; mtime: number; title: string | undefined }>();

/** Gives every document of the list its `title`, where it has one. Unchanged ones are not read again. */
export async function addTitles(root: string, docs: { path: string; kind: string; size: number; mtime: number; title?: string }[]): Promise<void> {
  const waiting = docs.values();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (const doc of waiting) {
      const file = path.join(root, doc.path);
      let entry = known.get(file);
      if (entry?.size !== doc.size || entry.mtime !== doc.mtime) {
        entry = { size: doc.size, mtime: doc.mtime, title: await readTitle(file, doc.kind).catch(() => undefined) };   // deleted or closed off since it was listed
        known.set(file, entry);
        if (known.size > MAX_CACHED) known.delete(known.keys().next().value!);
      }
      if (entry.title) doc.title = entry.title;
    }
  }));
}
