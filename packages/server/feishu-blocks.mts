import { SyncError } from '../../lib/doc-sync-error.mts';
export interface Block { block_id: string; block_type: number; parent_id?: string; children?: string[]; image?: { token: string }; table?: { property: { merge_info?: { row_span: number; col_span: number }[]; row_size: number; column_size: number }; cells?: string[] }; [key: string]: unknown }
interface Style { bold?: boolean; italic?: boolean; strikethrough?: boolean; inline_code?: boolean; link?: { url: string } }
interface Element {
  text_run?: { content: string; text_element_style?: Style };
  equation?: { content: string };
  mention_user?: { user_id: string };
  mention_doc?: { url: string; title?: string };
  reminder?: { expire_time: string | number; is_whole_day: boolean };
  file?: { source_block_id?: string };
  inline_block?: { block_id?: string };
  undefined_element?: object;
}
interface Text { elements: Element[]; style?: { done?: boolean; sequence?: string; language?: number } }
const languages = ['', 'PlainText', 'ABAP', 'Ada', 'Apache', 'Apex', 'Assembly Language', 'Bash', 'CSharp', 'C++', 'C', 'COBOL', 'CSS', 'CoffeeScript', 'D', 'Dart', 'Delphi', 'Django', 'Dockerfile', 'Erlang', 'Fortran', 'FoxPro', 'Go', 'Groovy', 'HTML', 'HTMLBars', 'HTTP', 'Haskell', 'JSON', 'Java', 'JavaScript', 'Julia', 'Kotlin', 'LateX', 'Lisp', 'Logo', 'Lua', 'MATLAB', 'Makefile', 'Markdown', 'Nginx', 'Objective-C', 'OpenEdgeABL', 'PHP', 'Perl', 'PostScript', 'Power Shell', 'Prolog', 'ProtoBuf', 'Python', 'R', 'RPG', 'Ruby', 'Rust', 'SAS', 'SCSS', 'SQL', 'Scala', 'Scheme', 'Scratch', 'Shell', 'Swift', 'Thrift', 'TypeScript', 'VBScript', 'Visual Basic', 'XML', 'YAML', 'CMake', 'Diff', 'Gherkin', 'GraphQL', 'OpenGL Shading Language', 'Properties', 'Solidity', 'TOML'];
const textKeys: Record<number, string> = { 2: 'text', 12: 'bullet', 13: 'ordered', 14: 'code', 15: 'quote', 17: 'todo', 46: 'agenda_item_title' };
// The block list exposes children, but the embedded resource itself has no Markdown representation.
const omittedResources = new Set([18, 20, 21, 28, 29, 30, 35, 36, 37, 38, 39, 40, 41, 42, 43, 48, 50, 51, 52, 999]);
export const isOmittedResource = (block: Block): boolean => omittedResources.has(block.block_type);
export const blockChildren = (b: Block): string[] => b.table?.cells ?? b.children ?? [];
// This text is editable in Markdown, but replacing its source block would lose the attachment or embed.
export function resourceCaption(block: Block): Text | undefined {
  if (block.block_type === 23) {
    const file = block.file as { name?: string };
    return { elements: [{ text_run: { content: '[' + (file.name ?? '') + ']' } }] };
  }
  if (block.block_type === 26) {
    const { component: { url } } = block.iframe as { component: { url: string } };
    return { elements: [{ text_run: { content: decodeURIComponent(url), text_element_style: { link: { url } } } }] };
  }
}
export const escapeMarkdown = (text: string): string => text.replace(/[\\`*_{}\[\]()#+\-.!|~<>]/g, '\\$&').replace(/&/g, '&amp;').replace(/^[ \t]+|[ \t]+$/gm, spaces => spaces.replace(/ /g, '&#32;').replace(/\t/g, '&#9;')).replace(/\n{2,}/g, lines => '&#10;'.repeat(lines.length));
export const markdownDestination = (url: string): string => '<' + url.replace(/&/g, '&amp;').replace(/\\/g, '\\\\').replace(/</g, '\\<').replace(/>/g, '\\>') + '>';

// Document blocks are already parsed by Feishu. This only serializes that tree;
// all Markdown input continues to use the official conversion API.
/** Feishu's own time zone: a reminder says only its moment. */
const day = (moment: string | number): string => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(Number(moment));
/**
 * With `imagePaths` null it is only for reading: whatever Markdown cannot say is left out or named briefly. Otherwise the
 * text is written to a file that is synchronised both ways, so anything that would be lost is an error.
 */
export function blocksToMarkdown(blocks: Block[], rootId: string, imagePaths: Map<string, string> | null): string {
  const byId = new Map(blocks.map(block => [block.block_id, block]));
  // Sessions read it as it is: no codes for spaces, which only matter when it is turned back into blocks
  const escaped = (text: string) => imagePaths ? escapeMarkdown(text) : text.replace(/[\\`*_{}\[\]()#+\-.!|~<>&]/g, '\\$&').replace(/\n{2,}/g, '\n');
  function elements(text: Text, code = false): string {
    return text.elements.map(element => {
      if (element.text_run) {
        const run = element.text_run, style = run.text_element_style;
        if (code) return run.content;
        let value = escaped(run.content);
        if (style) {
          if (style.inline_code) {
            const fence = '`'.repeat(Math.max(0, ...[...run.content.matchAll(/`+/g)].map(m => m[0].length)) + 1);
            value = `${fence}${run.content.includes('`') ? ' ' : ''}${run.content}${run.content.includes('`') ? ' ' : ''}${fence}`;
          }
          if (style.bold) value = `**${value}**`;
          if (style.italic) value = `*${value}*`;
          if (style.strikethrough) value = `~~${value}~~`;
          if (style.link) value = `[${value}](${markdownDestination(decodeURIComponent(style.link.url))})`;
        }
        return value;
      }
      if (element.equation) return `$${element.equation.content}$`;
      if (!imagePaths) {
        if (element.mention_user) return '@…';
        if (element.reminder) return day(element.reminder.expire_time);
        if (!element.mention_doc && !element.inline_block?.block_id && !element.file?.source_block_id) return '';
      }
      // The block API has no user display name; never substitute an opaque ID
      // for visible text. These elements require a richer export than Markdown.
      if (element.mention_user || element.reminder || element.undefined_element) throw new SyncError('sync_element_unsupported', { element: Object.keys(element)[0] });
      if (element.mention_doc) return `[${escaped(element.mention_doc.title || '')}](${markdownDestination(decodeURIComponent(element.mention_doc.url))})`;
      if (element.inline_block?.block_id) return render(element.inline_block.block_id).trim();
      if (element.file?.source_block_id) return render(element.file.source_block_id).trim();
      throw new SyncError('sync_element_unsupported', { element: Object.keys(element)[0] });
    }).join('');
  }
  function render(id: string, ordinal = 1): string {
    const b = byId.get(id);
    if (!b) {
      if (!imagePaths) return '';
      throw new SyncError('sync_block_unsupported', { type: 'missing_child' });
    }
    const type = b.block_type;
    const body = () => sequence(blockChildren(b));
    if (type === 1) return body(); // Page title is metadata, not a body heading.
    const key = type >= 3 && type <= 11 ? `heading${type - 2}` : textKeys[type];
    if (key) {
      const text = b[key] as Text;
      let value = elements(text, type === 14);
      if (type >= 3 && type <= 11) value = '#'.repeat(Math.min(type - 2, 6)) + ' ' + value;
      else if (type === 12) value = '- ' + value;
      else if (type === 13) value = `${text.style?.sequence && text.style.sequence !== 'auto' ? text.style.sequence : ordinal}. ${value}`;
      else if (type === 17) value = text.style?.done ? `* [x] ~~${value}~~` : `* [ ] ${value}`;
      else if (type === 15) value = value.split('\n').map(line => '> ' + line).join('\n');
      else if (type === 14) {
        const fence = '`'.repeat(Math.max(2, ...[...value.matchAll(/`+/g)].map(m => m[0].length)) + 1);
        value = `${fence}${text.style?.language ? languages[text.style.language] : ''}\n${value}\n${fence}`;
      }
      const nested = body();
      return value + '\n\n' + (nested ? nested.split('\n').map(line => line ? '    ' + line : line).join('\n') : '');
    }
    switch (type) {
      case 19: return body().trimEnd().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
      case 22: return '---\n\n';
      case 23: case 26: return elements(resourceCaption(b)!) + '\n\n';
      case 24: return blockChildren(b).map(child => render(child)).join('\n');
      case 25: case 32: case 33: case 44: case 45: case 47: case 49: return body();
      case 27: {
        if (!imagePaths) return '';
        const image = imagePaths.get(id);
        if (!image) throw new SyncError('sync_image_export');
        return `![](${image})\n\n`;
      }
      case 31: {
        const table = b.table!;
        const cells = blockChildren(b);
        const rows: string[][] = [];
        const covered = new Set<number>();
        for (let row = 0; row < table.property.row_size; row++) {
          const values: string[] = [];
          for (let col = 0; col < table.property.column_size; col++) {
            const index = row * table.property.column_size + col;
            if (covered.has(index)) { values.push(''); continue; }
            const span = table.property.merge_info === undefined ? { row_span: 1, col_span: 1 } : table.property.merge_info[index];
            for (let r = row; r < row + span.row_span; r++) for (let c = col; c < col + span.col_span; c++) covered.add(r * table.property.column_size + c);
            // GFM cells are inline. Keep merged-cell text at its top-left position;
            // empty covered cells preserve the column count, not the merge styling.
            values.push(render(cells[index]).trim().replace(/\n+/g, ' ').replace(/(\\*)\|/g, (_match, slashes: string) => slashes.length % 2 ? slashes + '|' : slashes + '\\|'));
          }
          rows.push(values);
        }
        const line = (values: string[]) => '| ' + values.join(' | ') + ' |\n';
        return line(rows[0]) + line(rows[0].map(() => '---')) + rows.slice(1).map(line).join('') + '\n';
      }
      case 34: return body().split('\n').map(line => '> ' + line).join('\n') + '\n\n';
      default:
        if (isOmittedResource(b) || !imagePaths) return body();
        throw new SyncError('sync_block_unsupported', { type });
    }
  }
  function sequence(ids: string[]): string {
    let ordinal = 0;
    return ids.map(id => {
      const block = byId.get(id);
      if (block?.block_type === 13) {
        const sequence = (block.ordered as Text).style?.sequence;
        ordinal = sequence && sequence !== 'auto' ? Number(sequence) : ordinal + 1;
      } else ordinal = 0;
      return render(id, ordinal);
    }).join('');
  }
  return render(rootId);
}
