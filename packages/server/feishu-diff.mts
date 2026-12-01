import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import { SyncError, type ImageFile } from '../../lib/doc-sync-files.mts';
import type { Block, Converted, FeishuApi, EditResult } from './feishu-api.mts';
import type { EditGuard } from './feishu-document.mts';
import { blockChildren, isOmittedResource, resourceCaption } from './feishu-blocks.mts';

const textKey = (type: number): string | undefined => type >= 3 && type <= 11 ? `heading${type - 2}` : ({ 2: 'text', 12: 'bullet', 13: 'ordered', 14: 'code', 15: 'quote', 17: 'todo' } as Record<number, string>)[type];
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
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
  if (!isDeepStrictEqual(blockContent(baseline), blockContent(current)) || !isDeepStrictEqual(blockChildren(baseline), blockChildren(current))) throw new SyncError('sync_remote_changed');
}
export type SequenceEdit = { kind: 'equal' | 'replace'; before: number; after: number } | { kind: 'delete'; before: number } | { kind: 'insert'; after: number };
// Hirschberg reconstructs the minimum-cost edit script using two score rows.
// Only the region between unchanged ends needs an alignment.
export async function sequenceDiff<T>(before: T[], after: T[], equal: (a: T, b: T) => boolean, sameType: (a: T, b: T) => boolean): Promise<SequenceEdit[]> {
  const edits: SequenceEdit[] = [];
  let cellsSinceYield = 0;
  async function scores(a0: number, a1: number, b0: number, b1: number, reverse: boolean): Promise<Uint32Array> {
    const width = b1 - b0;
    const row = Uint32Array.from({ length: width + 1 }, (_, j) => j);
    for (let i = 0; i < a1 - a0; i++) {
      const a = before[reverse ? a1 - 1 - i : a0 + i];
      let diagonal = row[0];
      row[0]++;
      for (let j = 1; j <= width; j++) {
        const b = after[reverse ? b1 - j : b0 + j - 1], above = row[j];
        row[j] = Math.min(above + 1, row[j - 1] + 1, diagonal + (equal(a, b) ? 0 : sameType(a, b) ? 1 : 2));
        diagonal = above;
      }
      cellsSinceYield += width;
      if (cellsSinceYield >= 65536) { await yieldToIO(); cellsSinceYield = 0; }
    }
    return row;
  }
  async function splitAt(a0: number, mid: number, a1: number, b0: number, b1: number): Promise<number> {
    const left = await scores(a0, mid, b0, b1, false), right = await scores(mid, a1, b0, b1, true);
    const width = b1 - b0;
    let split = 0;
    for (let j = 1; j <= width; j++) if (left[j] + right[width - j] < left[split] + right[width - split]) split = j;
    return b0 + split;
  }
  async function align(a0: number, a1: number, b0: number, b1: number): Promise<void> {
    while (a0 < a1 && b0 < b1 && equal(before[a0], after[b0])) edits.push({ kind: 'equal', before: a0++, after: b0++ });
    const end = a1;
    while (a0 < a1 && b0 < b1 && equal(before[a1 - 1], after[b1 - 1])) { a1--; b1--; }
    if (b0 === b1) {
      for (let i = a0; i < a1; i++) edits.push({ kind: 'delete', before: i });
    } else if (a1 - a0 <= 1) {
      let match = -1;
      if (a0 !== a1) {
        for (let j = b0; j < b1; j++) {
          if (equal(before[a0], after[j])) { match = j; break; }
          if (match < 0 && sameType(before[a0], after[j])) match = j;
        }
        if (match < 0) edits.push({ kind: 'delete', before: a0 });
      }
      for (let j = b0; j < b1; j++) {
        if (j === match) edits.push({ kind: equal(before[a0], after[j]) ? 'equal' : 'replace', before: a0, after: j });
        else edits.push({ kind: 'insert', after: j });
      }
    } else {
      const mid = a0 + Math.floor((a1 - a0) / 2);
      const split = await splitAt(a0, mid, a1, b0, b1);
      await align(a0, mid, b0, split);
      await align(mid, a1, split, b1);
    }
    while (a1 < end) edits.push({ kind: 'equal', before: a1++, after: b1++ });
  }
  await align(0, before.length, 0, after.length);
  return edits;
}
export function insertionDescendants(block: Block, byId: Map<string, Block>): Block[] {
  const descendants: Block[] = [];
  function collect(b: Block): void {
    const copy = structuredClone(b);
    delete copy.parent_id;
    delete copy.revision_id;
    const children = blockChildren(b);
    if (copy.table) {
      copy.children = [...children];
      delete copy.table.cells;
      delete copy.table.property.merge_info;
    }
    descendants.push(copy);
    for (const child of children) collect(byId.get(child)!);
  }
  collect(block);
  return descendants;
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
  const own = (b: Block, images: Map<string, string>): unknown => {
    if (b.block_type === 27 && images.has(b.block_id)) return { block_type: 27, source: images.get(b.block_id) };
    // Markdown has no column-width/merge presentation or fold controls. Preserve
    // those cloud properties while comparing the editable cell/text sequence.
    if (b.table) return { block_type: 31, rows: b.table.property.row_size, columns: b.table.property.column_size };
    const caption = resourceCaption(b);
    if (caption) return blockContent({ block_id: b.block_id, block_type: 2, text: caption });
    const content = structuredClone(b);
    const key = textKey(b.block_type);
    if (key) {
      const text = content[key] as { style?: Record<string, unknown> };
      if (text.style) delete text.style.folded;
    }
    return blockContent(content);
  };
  const signatures = new Map<string, number>();
  function treeIds(map: Map<string, Block>, images: Map<string, string>) {
    const byId = new Map<string, number>();
    function identify(id: string): number {
      const known = byId.get(id);
      if (known !== undefined) return known;
      const b = map.get(id)!;
      const signature = JSON.stringify([own(b, images), blockChildren(b).map(identify)]);
      let value = signatures.get(signature);
      if (value === undefined) { value = signatures.size; signatures.set(signature, value); }
      byId.set(id, value);
      return value;
    }
    return identify;
  }
  const oldId = treeIds(old, previousImages), newId = treeIds(next, desiredImages);
  async function verify(b: Block, subtree = false): Promise<void> {
    assertBlockUnchanged(b, await api.block(id, b.block_id));
    if (subtree) for (const child of blockChildren(b)) await verify(old.get(child)!, true);
  }
  let current = revision;
  async function insert(parent: string, block: Block, index: number): Promise<void> {
    const descendants = insertionDescendants(block, next);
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
      const parentBlock = await api.block(id, parent), index = blockChildren(parentBlock).indexOf(block.block_id);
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
      if (isOmittedResource(b) || resourceCaption(b)) throw new SyncError('sync_block_unsupported', { type: b.block_type });
      for (const child of blockChildren(b)) checkSubtree(old.get(child)!);
    }
    checkSubtree(block);
    writes.push(() => remove(parent, block));
  }
  async function siblings(parent: string, before: string[], after: string[]): Promise<void> {
    const a = before.map(id => ({ tree: oldId(id), type: old.get(id)!.block_type }));
    const b = after.map(id => ({ tree: newId(id), type: next.get(id)!.block_type }));
    const edits = await sequenceDiff(a, b, (left, right) => left.tree === right.tree, (left, right) => left.type === right.type);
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
        if (!isOmittedResource(original) || blockChildren(original).length) deletions.push(original);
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
        await siblings(original.block_id, blockChildren(original), blockChildren(wanted));
      } else {
        const at = index;
        writes.push(() => insert(parent, wanted, at)); queueRemoval(parent, original);
      }
      index++;
    }
    for (const original of deletions) queueRemoval(parent, original);
  }
  await siblings(id, blockChildren(old.get(id)!), desired.first_level_block_ids);
  for (const write of writes) await write();
  return current;
}
