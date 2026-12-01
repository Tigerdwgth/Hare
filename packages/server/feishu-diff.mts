import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { SyncError, type ImageFile } from '../../lib/doc-sync-files.mts';
import type { Block, Converted, FeishuApi, EditResult } from './feishu-api.mts';
import type { EditGuard } from './feishu-document.mts';
import { isOmittedResource } from './feishu-blocks.mts';

const textKey = (type: number): string | undefined => type >= 3 && type <= 11 ? `heading${type - 2}` : ({ 2: 'text', 12: 'bullet', 13: 'ordered', 14: 'code', 15: 'quote', 17: 'todo' } as Record<number, string>)[type];
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'comment_ids' || item === false || (key === 'align' && item === 1)) continue;
      const cleaned = normalize(item);
      if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned) && !Object.keys(cleaned).length) continue;
      result[key] = cleaned;
    }
    return result;
  }
  return value;
}
export function blockContent(block: Block): unknown {
  const { block_id, parent_id, revision_id, children, comment_ids, ...content } = block;
  if (content.table) { content.table = { property: { ...content.table.property } }; }
  return normalize(content);
}
export function assertBlockUnchanged(baseline: Block, current: Block): void {
  if (!isDeepStrictEqual(blockContent(baseline), blockContent(current)) || !isDeepStrictEqual(baseline.children, current.children)) throw new SyncError('sync_remote_changed');
}
export type SequenceEdit = { kind: 'equal' | 'replace'; before: number; after: number } | { kind: 'delete'; before: number } | { kind: 'insert'; after: number };
// Standard Wagner–Fischer edit distance. Equality is block type + content;
// substitutions between different types cost delete + insert. No fuzzy scoring.
export function sequenceDiff<T>(before: T[], after: T[], equal: (a: T, b: T) => boolean, sameType: (a: T, b: T) => boolean): SequenceEdit[] {
  const cost = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
  for (let i = 0; i <= before.length; i++) cost[i][after.length] = before.length - i;
  for (let j = 0; j <= after.length; j++) cost[before.length][j] = after.length - j;
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) {
    const substitution = equal(before[i], after[j]) ? 0 : sameType(before[i], after[j]) ? 1 : 2;
    cost[i][j] = Math.min(cost[i + 1][j] + 1, cost[i][j + 1] + 1, cost[i + 1][j + 1] + substitution);
  }
  const edits: SequenceEdit[] = [];
  let i = 0, j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && equal(before[i], after[j]) && cost[i][j] === cost[i + 1][j + 1]) edits.push({ kind: 'equal', before: i++, after: j++ });
    else if (i < before.length && j < after.length && sameType(before[i], after[j]) && cost[i][j] === cost[i + 1][j + 1] + 1) edits.push({ kind: 'replace', before: i++, after: j++ });
    else if (i < before.length && cost[i][j] === cost[i + 1][j] + 1) edits.push({ kind: 'delete', before: i++ });
    else edits.push({ kind: 'insert', after: j++ });
  }
  return edits;
}
export async function updateBlocks(api: FeishuApi, id: string, baseline: Block[], desired: Converted, revision: number, readImage: (relative: string) => Promise<ImageFile>, edit: EditGuard): Promise<number> {
  const old = new Map(baseline.map(b => [b.block_id, b])), next = new Map(desired.blocks.map(b => [b.block_id, b]));
  const imageURLs = new Map((desired.block_id_to_image_urls === undefined ? [] : desired.block_id_to_image_urls).map(image => [image.block_id, image.image_url]));
  const previousImages = new Map<string, string>(), desiredImages = new Map<string, string>(), imageFiles = new Map<string, ImageFile>();
  for (const block of baseline) if (block.block_type === 27 && block.image) previousImages.set(block.block_id, (await api.downloadImage(block.image.token)).data);
  for (const [blockId, source] of imageURLs) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith('//')) throw new SyncError('sync_image_relative');
    const image = await readImage(decodeURIComponent(source)); imageFiles.set(blockId, image); desiredImages.set(blockId, image.data);
  }
  const children = (b: Block): string[] => b.children === undefined ? [] : b.children;
  const own = (b: Block, images: Map<string, string>): unknown => {
    if (b.block_type === 27 && images.has(b.block_id)) return { block_type: 27, source: images.get(b.block_id) };
    // Markdown has no column-width/merge presentation or fold controls. Preserve
    // those cloud properties while comparing the editable cell/text sequence.
    if (b.table) return { block_type: 31, rows: b.table.property.row_size, columns: b.table.property.column_size };
    const content = structuredClone(b);
    const key = textKey(b.block_type);
    if (key) {
      const text = content[key] as { style?: Record<string, unknown> };
      if (text.style) delete text.style.folded;
    }
    return blockContent(content);
  };
  function tree(b: Block, map: Map<string, Block>, images: Map<string, string>): unknown {
    return { content: own(b, images), children: children(b).map(child => tree(map.get(child)!, map, images)) };
  }
  async function verify(b: Block, subtree = false): Promise<void> {
    assertBlockUnchanged(b, await api.block(id, b.block_id));
    if (subtree) for (const child of children(b)) await verify(old.get(child)!, true);
  }
  let current = revision;
  async function insert(parent: string, block: Block, index: number): Promise<void> {
    const descendants: Block[] = [];
    function collect(b: Block): void {
      const copy = structuredClone(b); delete copy.parent_id; delete copy.revision_id;
      if (copy.table) { delete copy.table.cells; delete copy.table.property.merge_info; }
      descendants.push(copy); for (const child of children(b)) collect(next.get(child)!);
    }
    collect(block);
    if (descendants.length > 1000) throw new SyncError('sync_block_limit');
    const result = await edit(current, () => api.request<EditResult>('POST', `docx/v1/documents/${id}/blocks/${parent}/descendant?document_revision_id=${current}&client_token=${randomUUID()}`, { children_id: [block.block_id], descendants, index }));
    current = result.document_revision_id;
    for (const relation of result.block_id_relations) {
      const source = imageURLs.get(relation.temporary_block_id);
      if (source === undefined) continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(source) || source.startsWith('//')) throw new SyncError('sync_image_relative');
      current = await api.uploadImage(id, relation.block_id, imageFiles.get(relation.temporary_block_id)!, current, edit);
    }
  }
  async function remove(parent: string, block: Block): Promise<void> {
    const result = await edit(current, async () => {
      const parentBlock = await api.block(id, parent), index = children(parentBlock).indexOf(block.block_id);
      if (index < 0) throw new SyncError('sync_remote_changed');
      await verify(block, true);
      if (await api.revision(id) !== current) throw new SyncError('sync_remote_changed');
      return api.request<EditResult>('DELETE', `docx/v1/documents/${id}/blocks/${parent}/children/batch_delete?document_revision_id=${current}`, { start_index: index, end_index: index + 1 });
    });
    current = result.document_revision_id;
  }
  const writes: (() => Promise<void>)[] = [];
  function queueRemoval(parent: string, block: Block): void {
    function checkSubtree(b: Block): void {
      if (isOmittedResource(b)) throw new SyncError('sync_block_unsupported', { type: b.block_type });
      for (const child of children(b)) checkSubtree(old.get(child)!);
    }
    checkSubtree(block);
    writes.push(() => remove(parent, block));
  }
  function siblings(parent: string, before: string[], after: string[]): void {
    const edits = sequenceDiff(before.map(key => old.get(key)!), after.map(key => next.get(key)!), (a, b) => isDeepStrictEqual(tree(a, old, previousImages), tree(b, next, desiredImages)), (a, b) => a.block_type === b.block_type);
    let index = 0;
    const deletions: Block[] = [];
    for (const operation of edits) {
      if (operation.kind === 'equal') { index++; continue; }
      if (operation.kind === 'insert') {
        const at = index++;
        writes.push(() => insert(parent, next.get(after[operation.after])!, at));
        continue;
      }
      const original = old.get(before[operation.before])!;
      if (operation.kind === 'delete') {
        // Its position still counts in the actual cloud parent's child list.
        if (!isOmittedResource(original) || children(original).length) deletions.push(original);
        index++;
        continue;
      }
      const wanted = next.get(after[operation.after])!;
      const sameContent = isDeepStrictEqual(own(original, previousImages), own(wanted, desiredImages));
      const key = textKey(original.block_type);
      if (sameContent || key) {
        if (!sameContent) {
          const value = wanted[key!] as { elements: unknown[]; style?: Record<string, unknown> };
          const previous = original[key!] as { style?: Record<string, unknown> };
          // Ordered-list sequence has no patch field; replacing that changed block
          // is necessary when its explicit start number changes.
          if (original.block_type === 13 && previous.style?.sequence !== value.style?.sequence) {
            const at = index++;
            writes.push(() => insert(parent, wanted, at)); queueRemoval(parent, original); continue;
          }
          const styleFields: Record<string, number> = { align: 1, done: 2, folded: 3, language: 4, wrap: 5, background_color: 6, indentation_level: 7 };
          const style = value.style === undefined ? {} : value.style;
          const fields = Object.keys(style).filter(field => field in styleFields).map(field => styleFields[field]);
          const payload = fields.length ? { update_text: { elements: value.elements, style, fields } } : { update_text_elements: { elements: value.elements } };
          writes.push(async () => {
            const result = await edit(current, async () => { await verify(original); return api.request<EditResult>('PATCH', `docx/v1/documents/${id}/blocks/${original.block_id}?document_revision_id=${current}`, payload); });
            current = result.document_revision_id;
          });
        }
        siblings(original.block_id, children(original), children(wanted));
      } else {
        const at = index;
        writes.push(() => insert(parent, wanted, at)); queueRemoval(parent, original);
      }
      index++;
    }
    for (const original of deletions) queueRemoval(parent, original);
  }
  siblings(id, children(old.get(id)!), desired.first_level_block_ids);
  for (const write of writes) await write();
  return current;
}
