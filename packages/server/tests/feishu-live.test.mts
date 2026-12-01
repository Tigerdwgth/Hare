// Uses the real Feishu account supplied explicitly by the operator. The entire suite
// is skipped without HARE_FEISHU_TEST_USER_TOKEN; no HTTP replacement is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FeishuApi, type FeishuDomain } from '../feishu-api.mts';
const token = process.env.HARE_FEISHU_TEST_USER_TOKEN;
test('real Feishu: create, push, cloud edit, pull, image roundtrip, delete', { skip: !token, timeout: 120000 }, async t => {
  const domain = (process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain;
  const api = new FeishuApi(domain, async () => token!);
  const id = await api.create(`hare-sync-test-${randomUUID()}`);
  t.after(async () => { await api.delete(id); t.diagnostic('Temporary cloud document deleted.'); });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=';
  const readImage = async (relative: string) => ({ path: relative, data: png });
  await t.test('official markdown conversion and push', async () => {
    await api.write(id, '# Local edit\n\nText from markdown.\n', await api.revision(id), readImage);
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
    await api.uploadImage(id, inserted.block_id_relations[0].block_id, { path: 'pixel.png', data: png }, inserted.document_revision_id);
    const remote = await api.read(id, 'notes.md');
    assert.equal(remote.images.length, 1); assert.match(remote.markdown, /notes\.assets\//);
    assert.equal(remote.images[0].data, png);
  });
  assert.equal(await api.resolve(`https://${domain === 'feishu' ? 'www.feishu.cn' : 'www.larksuite.com'}/docx/${id}`), id);
});
// A wiki link cannot be manufactured in the user's cloud root. Supplying one is an
// explicit opt-in to read that node; the ordinary test never touches other documents.
test('real Feishu: wiki link resolves to a docx', { skip: !token || !process.env.HARE_FEISHU_TEST_WIKI_URL }, async () => {
  const api = new FeishuApi((process.env.HARE_FEISHU_TEST_DOMAIN || 'feishu') as FeishuDomain, async () => token!);
  assert.ok(await api.resolve(process.env.HARE_FEISHU_TEST_WIKI_URL!));
});
