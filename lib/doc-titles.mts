// lib/doc-titles.mts
// The title of a document for the document list (docs/project-docs.md): the first heading of Markdown, the <title> of HTML,
// when that is near the top.
import fs from 'node:fs';
import path from 'node:path';

const HEAD_BYTES = 4096, MAX_TITLE = 120, MAX_CACHED = 5000, AT_ONCE = 16;

/** The first heading in the first lines of a document, as it reads, without the marks of Markdown. */
export function firstHeading(text: string): string | undefined {
  let fence = '';
  for (const line of text.replace(/^\uFEFF/, '').replace(/^---\r?\n[^]*?\n---[ \t]*(?:\r?\n|$)/, '').split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (mark?.startsWith(fence)) fence = ''; continue; }
    if (mark) { fence = mark; continue; }
    const heading = /^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(line)?.[1];
    const title = heading?.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>|[`*]/g, '').trim();
    if (title) return title.slice(0, MAX_TITLE);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** What a browser would write on the tab, as far as it stands complete in this text. */
export function pageTitle(html: string): string | undefined {
  const title = /<title(?:\s[^>]*)?>([^<]*)<\/title/i.exec(html.replace(/<!--[^]*?-->/g, ''))?.[1]
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/gi, (entity, decimal, hex, name) => {
      const code = decimal ? Number(decimal) : parseInt(hex, 16);
      return name ? ENTITIES[name.toLowerCase()] ?? entity : code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }).replace(/\s+/g, ' ').trim();
  return title?.slice(0, MAX_TITLE) || undefined;
}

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
