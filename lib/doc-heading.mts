// lib/doc-heading.mts
// What a document calls itself. Used by the daemon for the lists (doc-titles.mts) and by the page for the document it shows.
const MAX_TITLE = 120;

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
