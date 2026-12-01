import { compareOfficialExport } from './helpers/feishu-render.mts';
// Cloud cases use the Feishu account supplied explicitly by the operator.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { documentEdits } from '../feishu-document.mts';
import { FeishuApi, type FeishuDomain } from '../feishu-api.mts';
const token = process.env.HARE_FEISHU_TEST_USER_TOKEN;
test('official export comparison detects changed text, link targets, and table cells', async () => {
  const local = 'Body with [link](https://example.com/one)\n\n| Name | Value |\n| --- | --- |\n| A | B |\n';
  const official = '# Title\n\nBody with [link](https://example.com/one)\n\n<table><tr><td>Name</td><td>Value</td></tr><tr><td>A</td><td>B</td></tr></table>';
  await compareOfficialExport(local, official, 'Title');
  for (const changed of [official.replace('Body', 'Wrong'), official.replace('/one', '/two'),
    official.replace('<td>A</td><td>B</td>', '<td colspan="2">A B</td>')]) {
    await assert.rejects(compareOfficialExport(local, changed, 'Title'), { code: 'ERR_ASSERTION' });
  }
});

test('official export comparison accepts documented merged cells, image omission and iframe links', async () => {
  const local = '![](notes.assets/figure.png)\n\n[https://example.com](https://example.com)\n\n| Merged | |\n| --- | --- |\n| A | B |\n';
  const official = '# Title\n\n[]()\n\n<table><tr><td colspan="2">Merged</td></tr><tr><td>A</td><td>B</td></tr></table>';
  await compareOfficialExport(local, official, 'Title', 'https://example.com');
});

test('real Feishu: appending Markdown preserves an embedded spreadsheet by ID', { skip: !token, timeout: 120000 }, async t => {
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  const id = await api.create(`hare-sync-test-sheet-${randomUUID()}`);
  t.after(() => api.delete(id));
  await api.request('POST', `docx/v1/documents/${id}/blocks/${id}/children`, { children: [
    { block_type: 2, text: { elements: [{ text_run: { content: 'Existing' } }] } },
    { block_type: 30, sheet: { row_size: 2, column_size: 2 } },
  ], index: -1 });
  const before = await api.read(id, 'notes.md');
  const sheetId = before.blocks!.find(block => block.block_type === 30)!.block_id;
  const readImage = async (): Promise<never> => { throw new Error('Unexpected image'); };
  await api.write(id, before.markdown + '\nAdded paragraph\n', before.revision, readImage, documentEdits(api, id));
  const after = await api.read(id, 'notes.md');
  assert.match(after.markdown, /Existing[\s\S]*Added paragraph/);
  assert.ok(after.blocks!.find(block => block.block_id === id)!.children!.includes(sheetId));
});

test('real Feishu: create, push, cloud edit, pull, image roundtrip, delete', { skip: !token, timeout: 120000 }, async t => {
  const domain = (process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain;
  const api = new FeishuApi(domain, async () => token!);
  const id = await api.create(`hare-sync-test-${randomUUID()}`);
  t.after(async () => { await api.delete(id); t.diagnostic('Temporary cloud document deleted.'); });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
  const readImage = async (relative: string) => ({ path: relative, data: png });
  await t.test('official markdown conversion and push', async () => {
    await api.write(id, '# Local edit\n\nText from markdown.\n', await api.revision(id), readImage, documentEdits(api, id));
    assert.match((await api.read(id, 'notes.md')).markdown, /Text from markdown/);
  });
  await t.test('independent cloud text edit and pull', async () => {
    await api.request('POST', `docx/v1/documents/${id}/blocks/${id}/descendant`, {
      children_id: ['text'], descendants: [{ block_id: 'text', block_type: 2, text: { elements: [{ text_run: { content: 'Cloud edit' } }] } }], index: -1,
    });
    const remote = await api.read(id, 'notes.md');
    assert.match(remote.markdown, /Cloud edit/);
    assert.doesNotMatch(remote.markdown, /^# hare/, 'page title must not become a body heading on every roundtrip');
  });
  await t.test('real image upload, download and markdown reference', async () => {
    const inserted = await api.request<{ document_revision_id: number; block_id_relations: { block_id: string }[] }>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant`, {
      children_id: ['image'], descendants: [{ block_id: 'image', block_type: 27, image: {} }], index: -1,
    });
    await api.uploadImage(id, inserted.block_id_relations[0].block_id, { path: 'pixel.png', data: png }, inserted.document_revision_id, documentEdits(api, id));
    const remote = await api.read(id, 'notes.md');
    assert.equal(remote.images.length, 1); assert.match(remote.markdown, /notes\.assets\//);
    assert.equal(remote.images[0].data, png);
    const { updateBlocks } = await import('../feishu-diff.mts');
    const baseline = remote.blocks!, desiredBlocks = structuredClone(baseline.filter(b => b.block_id !== id));
    const imageBlock = desiredBlocks.find(b => b.block_type === 27)!;
    imageBlock.image = { token: '' };
    const revision = await updateBlocks(api, id, baseline, {
      blocks: desiredBlocks, first_level_block_ids: baseline.find(b => b.block_id === id)!.children!,
      block_id_to_image_urls: [{ block_id: imageBlock.block_id, image_url: 'renamed.png' }],
    }, remote.revision, readImage, documentEdits(api, id));
    assert.equal(revision, remote.revision, 'unchanged image bytes preserve the block despite a renamed source file');
    assert.equal((await api.block(id, imageBlock.block_id)).image!.token, baseline.find(b => b.block_id === imageBlock.block_id)!.image!.token);
  });
  assert.equal(await api.resolve(`https://${domain === 'feishu' ? 'www.feishu.cn' : 'www.larksuite.com'}/docx/${id}`), id);
});
// A wiki link cannot be manufactured in the user's cloud root. Supplying one is an
// explicit opt-in to read that node; the ordinary test never touches other documents.
test('real Feishu: wiki link resolves to a docx', { skip: !token || !process.env.HARE_FEISHU_TEST_WIKI_URL }, async () => {
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  assert.ok(await api.resolve(process.env.HARE_FEISHU_TEST_WIKI_URL!));
});

// These fixtures are real create requests, not recorded HTTP replies. Read-only
// blocks and resources requiring another workspace are itemized in the report.
test('real Feishu: block serializer rendered text, official export comparison, image placement and revision accounting', { skip: !token, timeout: 180000 }, async t => {
  const { formatBlocks, textBlock } = await import('./helpers/feishu-block-fixtures.mts');
  const { blocksToMarkdown } = await import('../feishu-blocks.mts');
  const { acceptEditRevision } = await import('../feishu-document.mts');
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  const title = `hare-sync-test-formats-${randomUUID()}`, id = await api.create(title);
  t.after(async () => { await api.delete(id); t.diagnostic('Format document deleted.'); });
  const blocks = formatBlocks();
  // Put the image between text paragraphs, not merely at the end of the body.
  blocks.splice(1, 0, { block_id: 'image', block_type: 27, image: { token: '' } });
  const children = new Set(blocks.flatMap(b => b.children === undefined ? [] : b.children));
  const before = await api.revision(id);
  const inserted = await documentEdits(api, id)(before, () => api.request<{ document_revision_id: number; block_id_relations: { temporary_block_id: string; block_id: string }[] }>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant?document_revision_id=${before}`, { children_id: blocks.filter(b => !children.has(b.block_id)).map(b => b.block_id), descendants: blocks, index: -1 }));
  assert.equal(inserted.document_revision_id, before + 1, 'one batch with nested table/grid and many blocks = one revision');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
  const imageId = inserted.block_id_relations.find(r => r.temporary_block_id === 'image')!.block_id;
  let revision = await api.uploadImage(id, imageId, { path: 'pixel.png', data: png }, inserted.document_revision_id, documentEdits(api, id));
  assert.equal(revision, inserted.document_revision_id + 1, 'media upload does not advance the document; image patch advances once');
  const remote = await api.read(id, 'docs/formats.md');
  const exported = await api.request<{ content: string }>('GET', `docs/v1/content?doc_token=${id}&doc_type=docx&content_type=markdown`);
  const rendered = await compareOfficialExport(remote.markdown, exported.content, title);
  assert.equal(rendered.tables, 1);
  for (const value of ['Plain * [ ] ( ) . ! _ ` # ~ \\ < & > |', 'Heading 9', 'Nested bullet', 'c1 | cell', 'Punctuation : ; , / = % + $ @ \"']) assert.ok(rendered.text.includes(value), value);
  for (const block of blocks) for (const value of Object.values(block)) {
    if (value && typeof value === 'object' && 'elements' in value) for (const element of value.elements as { text_run?: { content: string } }[]) {
      if (element.text_run) assert.ok(rendered.text.includes(element.text_run.content), JSON.stringify(element.text_run.content));
    }
  }
  assert.equal(remote.images[0].data, png);
  assert.ok(remote.markdown.indexOf('![](') < remote.markdown.indexOf('# Heading 1'), 'image retains its block position');
  const listed = await api.blocks(id, revision);
  t.diagnostic('Compared block types: ' + [...new Set(listed.map(b => b.block_type))].sort((a,b) => a-b).join(', '));
  const tableId = inserted.block_id_relations.find(r => r.temporary_block_id === 'table')!.block_id;
  const merged = await documentEdits(api, id)(revision, () => api.request<{ document_revision_id: number }>('PATCH', `docx/v1/documents/${id}/blocks/${tableId}?document_revision_id=${revision}`, { merge_table_cells: { row_start_index: 0, row_end_index: 1, column_start_index: 0, column_end_index: 2 } }));
  revision = merged.document_revision_id;
  const mergedBlocks = await api.blocks(id, revision);
  const mergedOfficial = await api.request<{ content: string }>('GET', `docs/v1/content?doc_token=${id}&doc_type=docx&content_type=markdown`);
  const mergedText = blocksToMarkdown(mergedBlocks, id, new Map([[imageId, 'formats.assets/pixel.png']]));
  const mergedRendered = await compareOfficialExport(mergedText, mergedOfficial.content, title);
  assert.equal(mergedRendered.tables, 1);
  assert.ok(mergedRendered.text.includes('c1 | cell c2 | cell'));
  t.diagnostic('Merged cell text retained at top-left; GFM cannot represent colspan.');
  // Independently delete multiple existing blocks and verify the increment.
  const deleted = await documentEdits(api, id)(revision, () => api.request<{ document_revision_id: number }>('DELETE', `docx/v1/documents/${id}/blocks/${id}/children/batch_delete?document_revision_id=${revision}`, { start_index: 0, end_index: 2 }));
  assert.equal(deleted.document_revision_id, revision + 1);
  // The actual service accepts an old revision. Its returned revision must NOT
  // be adopted as ours, and the remaining old body must remain present.
  const collaborative = await api.request<{ document_revision_id: number }>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant?document_revision_id=${deleted.document_revision_id}`, { children_id: ['collaborator'], descendants: [textBlock('collaborator', 2, 'text', 'Collaborator text')], index: -1 });
  const ours = await api.request<{ document_revision_id: number }>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant?document_revision_id=${deleted.document_revision_id}`, { children_id: ['ours'], descendants: [textBlock('ours', 2, 'text', 'Our appended text')], index: -1 });
  assert.equal(ours.document_revision_id, collaborative.document_revision_id + 1);
  assert.throws(() => acceptEditRevision(deleted.document_revision_id, ours.document_revision_id));
  const concurrentBody = (await api.read(id, 'formats.md')).markdown;
  assert.match(concurrentBody, /Collaborator text/); assert.match(concurrentBody, /Our appended text/);
  // An old-revision insertion is transformed against concurrent edits; order is not promised.
});

test('real Feishu: additional creatable block types compared with official export', { skip: !token, timeout: 180000 }, async t => {
  const { blocksToMarkdown } = await import('../feishu-blocks.mts');
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  const title = `hare-sync-test-resources-${randomUUID()}`, id = await api.create(title);
  t.after(async () => { await api.delete(id); t.diagnostic('Resource document deleted.'); });
  for (const block of [
    { block_type: 23, file: {} },
    { block_type: 18, bitable: { view_type: 1 } },
    { block_type: 30, sheet: { row_size: 2, column_size: 2 } },
    { block_type: 43, board: {} },
    { block_type: 26, iframe: { component: { type: 7, url: encodeURIComponent('https://example.com') } } },
  ]) {
    const before = await api.revision(id);
    const created = await api.request<{ document_revision_id: number }>('POST', `docx/v1/documents/${id}/blocks/${id}/children`, { children: [block], index: -1 });
    t.diagnostic(`Block ${block.block_type}: revision delta ${created.document_revision_id - before}`);
  }
  const revision = await api.revision(id), blocks = await api.blocks(id, revision);
  const official = await api.request<{ content: string }>('GET', `docs/v1/content?doc_token=${id}&doc_type=docx&content_type=markdown`);
  const rendered = await compareOfficialExport(blocksToMarkdown(blocks, id, new Map()), official.content, title, 'https://example.com');
  assert.ok(rendered.text.includes('https://example.com'));
  assert.ok(!rendered.html.includes('&lt;table'));
  t.diagnostic('Compared additional block types: ' + [...new Set(blocks.map(b => b.block_type))].sort((a,b) => a-b).join(', '));
});

test('real Feishu: local relative image Markdown push, cloud edit and pull through relay/daemon', { skip: !token, timeout: 180000 }, async t => {
  const { startTaskRelay } = await import('./helpers/task-relay.js');
  const fs = await import('node:fs'); const path = await import('node:path');
  const h = await startTaskRelay({ users: [['alice', 'test-password']], machines: ['workbox'] });
  const { FeishuSync } = await import('../feishu-sync.mts');
  const { FeishuStore } = await import('../feishu-store.mts');
  const auth = await import('../auth.js');
  const { answerDocument } = await import('../feishu-document.mts');
  const { DocSyncFiles, DOC_SYNC_FIELDS, DOC_SYNC_FEATURE, readMarkdown, writeMarkdown } = await import('../../../lib/doc-sync-files.mts');
  const sync = new FeishuSync(h.relay, new FeishuStore(await auth.getDb(), Buffer.alloc(32, 1)), { appId: 'test-app', appSecret: 'test-secret', domain: 'feishu' });
  h.relay.feishu = sync;
  const machine = await h.machine('workbox', [], { capabilities: [DOC_SYNC_FEATURE] });
  const daemon = new DocSyncFiles(msg => machine.send(JSON.stringify(msg)), () => ({}));
  machine.on('message', raw => { const msg = JSON.parse(raw.toString()); if (Object.hasOwn(DOC_SYNC_FIELDS, msg.type)) void daemon.handle(msg); });
  t.after(async () => { daemon.close(); sync.close(); await h.stop(); });
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  const id = await api.create(`hare-sync-test-local-image-${randomUUID()}`);
  t.after(async () => { await api.delete(id); t.diagnostic('Local image document deleted.'); });
  const root = path.join(h.dataDir, 'project'); fs.mkdirSync(root);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
  const file = { root, path: 'notes.md' };
  await writeMarkdown(file, '# Image roundtrip\n\nBefore\n\n![](notes.assets/source.png)\n\nAfter\n', null, [{ path: 'notes.assets/source.png', data: png }]);
  sync.store.save({ id: 'live-binding', username: 'alice', machineId: 'workbox', ...file, documentId: id, url: `https://www.feishu.cn/docx/${id}`, baseline: null, status: 'syncing', lastSyncAt: null, error: null, conflict: null });
  const push = sync.sync('live-binding', 'local');
  await answerDocument(await sync.documents.next(), api); // real revision
  await answerDocument(await sync.documents.next(), api); // real convert + image read/upload + replacement
  const pushed = await push;
  assert.equal(pushed.status, 'synced', JSON.stringify(pushed.error));
  const cloud = await api.read(id, 'notes.md'); assert.equal(cloud.images.length, 1); assert.equal(cloud.images[0].data, png);
  await documentEdits(api, id)(cloud.revision, () => api.request<{document_revision_id:number}>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant`, { children_id: ['cloud'], descendants: [{ block_id: 'cloud', block_type: 2, text: { elements: [{ text_run: { content: 'Cloud text after image push' } }] } }], index: -1 }));
  const pull = sync.sync('live-binding');
  await answerDocument(await sync.documents.next(), api); await answerDocument(await sync.documents.next(), api);
  assert.equal((await pull).status, 'synced');
  const pulled = await readMarkdown(file);
  assert.match(pulled.content, /Before[\s\S]*!\[\]\(notes\.assets\/[^)]+\)[\s\S]*After[\s\S]*Cloud text/);
  const imagePath = /!\[\]\(([^)]+)\)/.exec(pulled.content)![1];
  assert.equal(fs.readFileSync(path.join(root, imagePath)).toString('base64'), png);
  assert.equal(sync.store.owned('live-binding', 'alice').baseline!.sha256, pulled.sha256);
});

test('real Feishu: incremental updates preserve other blocks; stale target edit/delete refuses before mutation', { skip: !token, timeout: 180000 }, async t => {
  const { updateBlocks } = await import('../feishu-diff.mts');
  const { textBlock } = await import('./helpers/feishu-block-fixtures.mts');
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  const id = await api.create(`hare-sync-test-incremental-${randomUUID()}`);
  t.after(async () => { await api.delete(id); t.diagnostic('Incremental document deleted.'); });
  let revision = await api.revision(id);
  const created = await documentEdits(api, id)(revision, () => api.request<{document_revision_id:number}>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant`, { children_id: ['a','b'], descendants: [textBlock('a',2,'text','untouched'),textBlock('b',2,'text','before')],index:-1 }));
  revision = created.document_revision_id;
  const baseline = await api.blocks(id,revision), roots = baseline.find(b=>b.block_id===id)!.children!;
  // A collaborator edits a DIFFERENT block. The incremental path never deletes it.
  const cloud = await documentEdits(api,id)(revision,()=>api.request<{document_revision_id:number}>('PATCH',`docx/v1/documents/${id}/blocks/${roots[0]}`,{update_text_elements:{elements:[{text_run:{content:'collaborator retained'}}]}}));
  const noImage = async () => { throw new Error('No image requested by text fixture'); };
  const desired = { first_level_block_ids:['a','b','c'],blocks:[textBlock('a',2,'text','untouched'),textBlock('b',2,'text','after'),textBlock('c',2,'text','inserted')] };
  revision = await updateBlocks(api,id,baseline,desired,cloud.document_revision_id,noImage,documentEdits(api,id));
  const after = await api.blocks(id,revision), newRoots = after.find(b=>b.block_id===id)!.children!;
  assert.deepEqual(newRoots.slice(0,2), roots, 'unchanged and patched text block IDs retained');
  const remote = await api.read(id,'notes.md'); assert.match(remote.markdown,/collaborator retained/); assert.match(remote.markdown,/after/); assert.match(remote.markdown,/inserted/);
  const stale = await api.blocks(id,revision);
  const changed = await documentEdits(api,id)(revision,()=>api.request<{document_revision_id:number}>('PATCH',`docx/v1/documents/${id}/blocks/${roots[1]}`,{update_text_elements:{elements:[{text_run:{content:'target collaborator edit'}}]}}));
  const deleting = { first_level_block_ids:['a','c'], blocks:[textBlock('a',2,'text','collaborator retained'),textBlock('c',2,'text','inserted')] };
  await assert.rejects(updateBlocks(api,id,stale,deleting,changed.document_revision_id,noImage,documentEdits(api,id)),/sync_remote_changed/);
  assert.equal(await api.revision(id), changed.document_revision_id, 'target precondition prevented DELETE');
  const rewriting = { first_level_block_ids:['a','b','c'],blocks:[textBlock('a',2,'text','collaborator retained'),textBlock('b',2,'text','overwrite'),textBlock('c',2,'text','inserted')] };
  await assert.rejects(updateBlocks(api,id,stale,rewriting,changed.document_revision_id,noImage,documentEdits(api,id)),/sync_remote_changed/);
  assert.equal(await api.revision(id), changed.document_revision_id, 'target precondition prevented PATCH');
  const fresh = await api.blocks(id,changed.document_revision_id);
  revision = await updateBlocks(api,id,fresh,deleting,changed.document_revision_id,noImage,documentEdits(api,id));
  const finalRoots = (await api.block(id,id)).children!;
  assert.deepEqual(finalRoots,[roots[0],newRoots[2]],'only the explicitly removed block is deleted');
});
