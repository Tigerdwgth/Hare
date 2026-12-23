import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feishuConfig, parseFeishuLink } from '../feishu-api.mts';
import { exportBody } from './helpers/feishu-render.mts';
import { configFromEnv, checkUrl } from '../outbound-guard.mts';
test('Feishu app configuration and region-specific outbound hosts', () => {
  assert.equal(feishuConfig({}), null);
  assert.throws(() => feishuConfig({ HARE_FEISHU_APP_ID: 'app' }));
  assert.equal(feishuConfig({ HARE_FEISHU_APP_ID: 'app', HARE_FEISHU_APP_SECRET: 'secret' })!.domain, 'feishu');
  for (const domain of ['feishu', 'lark']) {
    const config = configFromEnv({ HARE_FEISHU_DOMAIN: domain });
    const suffix = domain === 'feishu' ? 'feishu.cn' : 'larksuite.com';
    assert.equal(checkUrl(`https://open.${suffix}/open-apis/docs/v1/content`, 'feishu-docs', config).ok, true);
    assert.equal(checkUrl(`https://accounts.${suffix}/oauth/v3/token`, 'feishu-docs', config).ok, true);
    assert.equal(checkUrl('https://relay.example.com/', 'feishu-docs', config).ok, false);
    assert.equal(checkUrl(`https://open.${domain === 'feishu' ? 'larksuite.com' : 'feishu.cn'}/`, 'feishu-docs', config).ok, false);
  }
});
test('Feishu links distinguish docx, wiki and folder paths', () => {
  assert.deepEqual(parseFeishuLink('https://example.feishu.cn/docx/Document?from=copy', 'feishu', ['docx']), { kind: 'docx', token: 'Document' });
  assert.deepEqual(parseFeishuLink('https://example.feishu.cn/wiki/Node', 'feishu', ['wiki']), { kind: 'wiki', token: 'Node' });
  assert.deepEqual(parseFeishuLink('https://example.larksuite.com/drive/folder/Folder', 'lark', ['folder']), { kind: 'folder', token: 'Folder' });
  assert.throws(() => parseFeishuLink('https://example.larksuite.com/docx/Document', 'feishu', ['docx']));
  assert.throws(() => parseFeishuLink('https://example.feishu.cn/wiki/Node', 'feishu', ['docx']));
});

test('official Markdown export removes page-title metadata exactly once', () => {
  assert.equal(exportBody('# hare\\-sync\\-test\n\nBody\n\n', 'hare-sync-test'), 'Body\n\n');
  assert.equal(exportBody('# Title\n\n# Title\n\nBody', 'Title'), '# Title\n\nBody');
  assert.equal(exportBody('Body', ''), 'Body');
  assert.equal(exportBody('# Body heading\n\nBody', ''), '# Body heading\n\nBody');
  assert.throws(() => exportBody('# Wrong title\n\nBody', 'Title'));
});


test('edit orchestration: throttle always rechecks the version; foreign edits stop subsequent writes', async () => {
  const { editSequence, RateLimited } = await import('../feishu-document.mts');
  const retry = editSequence(10);
  assert.deepEqual(retry.next().value, { kind: 'revision' });
  assert.deepEqual(retry.next(10).value, { kind: 'write' });
  assert.deepEqual(retry.next(new RateLimited(2500)).value, { kind: 'backoff', milliseconds: 2500 });
  assert.deepEqual(retry.next(0).value, { kind: 'revision' });
  assert.throws(() => retry.next(11), /sync_remote_changed/, 'no stale write after throttling');
  const changed = editSequence(10); changed.next(); changed.next(10);
  assert.throws(() => changed.next(12), /sync_remote_changed/, 'never adopt collaborator revision in an edit response');
  const success = editSequence(10); success.next(); success.next(10);
  assert.equal(success.next(11).done, true);
  const repeated = editSequence(10); repeated.next(); repeated.next(10);
  assert.equal((repeated.next(new RateLimited(0)).value as {milliseconds:number}).milliseconds, 1000);
  repeated.next(0); repeated.next(10);
  assert.equal((repeated.next(new RateLimited(0)).value as {milliseconds:number}).milliseconds, 2000);
  assert.deepEqual(repeated.next(0).value, { kind: 'revision' });
  repeated.next(10); assert.equal(repeated.next(11).done, true);
});
