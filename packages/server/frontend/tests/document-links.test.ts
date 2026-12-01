import { expect, test } from 'vitest';
import { feishuDocumentUrl } from '../src/feishu-embed';

test('panel links keep Feishu document queries and anchors and leave other sites to the browser', () => {
  const wiki = 'https://workbox.feishu.cn/wiki/ReleaseNotes?fromScene=spaceOverview#overview';
  expect(feishuDocumentUrl(wiki)?.href).toBe(wiki);
  expect(feishuDocumentUrl('https://workbox.feishu.cn/docx/Notes')?.pathname).toBe('/docx/Notes');
  for (const href of ['https://relay.example.com/wiki/Notes', 'https://workbox.feishu.cn/sheets/Notes', 'mailto:alice', '#details']) {
    expect(feishuDocumentUrl(href)).toBeNull();
  }
});
