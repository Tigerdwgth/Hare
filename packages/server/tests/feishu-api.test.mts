import { test } from 'node:test';
import assert from 'node:assert/strict';
import { feishuConfig, parseFeishuLink, exportBody } from '../feishu-api.mts';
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
