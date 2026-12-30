import type { Root, RootContent } from 'hast';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';

// HTML written inside Markdown: the centred logo of a README, <details>, <kbd>. Drawn as GitHub does it and with GitHub's
// list of what is allowed (rehype-sanitize): no scripts, no handlers, no styles, no frames. A tag that is not on the list
// stays on the page as the text it is, so that `Promise<Row>` in a sentence does not lose its end.

const TAG = /<(\/?)([a-z][^\s/>]*)[^>]*>?/gi;
const VOID = new Set(['br', 'hr', 'img', 'input', 'source']);
const drawn = new Set(defaultSchema.tagNames!.filter(name => name !== 'input'));
/** Comments, and what a page would run instead of show. */
const COMMENT = /<!--[^]*?(?:-->|$)/g, NOT_SHOWN_AS_HTML = /^\s*<(?:script|style|textarea|[!?])/i;

const schema: typeof defaultSchema = {
  ...defaultSchema,
  attributes: { ...defaultSchema.attributes, span: [...defaultSchema.attributes!.span ?? [], 'dataRaw'] },
  // Ids get their prefix below, like the headings; those of footnotes have one already
  clobber: [],
};
/** The `doc-` of HEADING_ID_PREFIX: an id of the document never meets one of the page around it. */
const ID_PREFIX = 'doc-', FOOTNOTE = /^user-content-/;

function prefixIds(node: Root | RootContent) {
  if (node.type === 'element') {
    const { properties } = node, id = properties.id ?? (node.tagName === 'a' ? properties.name : undefined);
    delete properties.name;
    if (typeof id === 'string') properties.id = FOOTNOTE.test(id) || id.startsWith(ID_PREFIX) ? id : ID_PREFIX + id;
  }
  if ('children' in node) for (const child of node.children) prefixIds(child);
}

/** Rehype plugin. Without HTML in the text it changes nothing and costs one walk. */
export function documentHtml() {
  return (tree: Root): Root => {
    let html = false;
    const walk = (parent: { children: RootContent[] }) => {
      parent.children = parent.children.flatMap((node): RootContent[] => {
        if (node.type !== 'raw') {
          if ('children' in node) walk(node);
          return [node];
        }
        const value = NOT_SHOWN_AS_HTML.test(node.value) && !node.value.trimStart().startsWith('<!--') ? node.value : node.value.replace(COMMENT, '');
        if (!value.trim()) return [];
        const known = !NOT_SHOWN_AS_HTML.test(value) && [...value.matchAll(TAG)].some(([, , name]) => drawn.has(name.toLowerCase()));
        // Kept apart from the words around it: it has no part in the address of a heading
        if (!known) return [{ type: 'element', tagName: 'span', properties: { dataRaw: '' }, children: [{ type: 'text', value }] }];
        html = true;
        return [{ type: 'raw', value: value.replace(TAG, (tag: string, _: string, name: string) => (drawn.has(name.toLowerCase()) ? tag : `&lt;${tag.slice(1)}`)) }];
      });
    };
    walk(tree as { children: RootContent[] });
    if (!html) return tree;
    const clean = (rehypeSanitize(schema) as unknown as (tree: Root) => Root)((rehypeRaw() as unknown as (tree: Root, file: object) => Root)(tree, {}));
    prefixIds(clean);
    return clean;
  };
}

/**
 * Follows which elements are open, block by block, so that a document is not cut inside one of them (markdown-split.ts).
 * In doubt an element counts as open: the document is then parsed in larger pieces, never wrongly.
 */
export class OpenElements {
  private open: string[] = [];
  private text = '';
  add(line: string) { this.text += `${line}\n`; }
  /** At a blank line or a code fence: no tag goes on after it. */
  end() {
    if (!this.text) return;
    let text = this.text.replace(COMMENT, '');
    this.text = '';
    if (!text.includes('<')) return;
    if (!text.includes('\\`')) text = text.replace(/(`+)(?!`)[^]*?[^`]\1(?!`)/g, '');
    for (const [tag, closing, written] of text.matchAll(TAG)) {
      const name = written.toLowerCase();
      if (!drawn.has(name)) continue;
      if (!tag.endsWith('>')) this.open.push('');   // never closed: what it does is up to the parser
      else if (!closing) { if (!VOID.has(name)) this.open.push(name); }
      else { const at = this.open.lastIndexOf(name); if (at >= 0) this.open.length = at; }
    }
  }
  get any() { return this.open.length > 0; }
}
