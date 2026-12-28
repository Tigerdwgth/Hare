// The project document on the project page: which section of it is shown, and which documents are offered (docs/project-page.md).
import { describe, expect, it } from 'vitest';
import { excerptOf } from '../src/project/excerpt';
import { mainCandidates, type Listed } from '../src/project/main-document';

const md = (...lines: string[]) => excerptOf(lines.join('\n'), 'md');

describe('the status section', () => {
  it('is found at any level and ends at the next heading that is not below it', () => {
    expect(md('# 官网', '', '## 目标', '好看', '## 现状', '首页做完。', '### 卡住的', '等图', '## 决定', '- 用蓝色')).toEqual({ kind: 'markdown', section: true, text: '首页做完。\n### 卡住的\n等图' });
    expect(md('# 现状', '做完了', '# 决定', '无').text).toBe('做完了');
    expect(md('# A', '#### Current status', 'half way', '## Next', 'x').text).toBe('half way');
  });
  it('is found under numbers, marks and dates, but not as a part of another title', () => {
    for (const title of ['二、现状', '2. **现状**', '现状（12 月 28 日）', '📍 当前状态', 'Project status', 'Where things stand ##', '第三节：现状']) expect(md('# A', `## ${title}`, 'here').text, title).toBe('here');
    for (const title of ['现状分析报告', '不是现状', 'Status codes']) expect(md('# A', `## ${title}`, 'x').section, title).toBe(false);
  });
  it('does not take what is in a code block or in the front matter for a heading', () => {
    expect(md('---', 'title: x', '---', '# A', '```sh', '## 现状', 'echo', '```', '## 现状', 'real')).toEqual({ kind: 'markdown', section: true, text: 'real' });
    expect(md('## 现状', 'a', '~~~', '# comment', '~~~', 'b', '# End').text).toBe('a\n~~~\n# comment\n~~~\nb');
  });
  it('reads files with Windows line ends, and says when the section is empty', () => {
    expect(excerptOf('# A\r\n\r\n## 现状\r\n一\r\n二\r\n## B\r\n三', 'md').text).toBe('一\n二');
    expect(md('# A', '## 现状', '', '## B', 'x')).toEqual({ kind: 'markdown', section: true, text: '' });
    expect(excerptOf('', 'md')).toEqual({ kind: 'markdown', section: false, text: '' });
  });
  it('without one: the first twelve lines after the title', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`);
    const { text, section } = md('', '# 标题', '', ...lines);
    expect([section, text.split('\n').length, text.startsWith('第 1 行'), text.endsWith('第 12 行')]).toEqual([false, 12, true, true]);
    expect(md('没有标题', '也行').text).toBe('没有标题\n也行');
  });
  it('is cut at the end of a line when it is very long', () => {
    const { text } = md('## 现状', ...Array.from({ length: 900 }, (_, i) => `- 第 ${i} 条`));
    expect(text.length).toBeLessThanOrEqual(4000);
    expect(text).toMatch(/第 \d+ 条$/);
  });
  it('of an HTML page is its text, without what a reader does not see', () => {
    const page = `<!doctype html><html><head><title>看板</title><style>h2{}</style></head><body><nav><h2>现状</h2>菜单</nav><h1>短片</h1>
      <h2><span>1.</span> 现状</h2><p>拍完 <b>三</b> 场。</p><script>document.title='x'</script><table><tr><th>谁</th><th>什么</th></tr><tr><td>甲</td><td>剪辑</td></tr></table>
      <ul><li>等配音</li><li>补一场</li></ul><h2>决定</h2><p>不用</p></body></html>`;
    expect(excerptOf(page, 'html')).toEqual({ kind: 'text', section: true, text: '拍完 三 场。\n谁 · 什么\n甲 · 剪辑\n等配音\n补一场' });
    expect(excerptOf('<h1>短片</h1><p>第一段</p><p>第二段</p>', 'html')).toEqual({ kind: 'text', section: false, text: '第一段\n第二段' });
  });
});

it('a heading as the relay writes it from Feishu: numbers and marks are escaped or bold', () => {
  for (const heading of ['## 2\\. 现状', '## **2\\. 现状**', '## **现状**', '## 一、现状（12\\-28）'])
    expect(excerptOf(`# 纪念册\n\n${heading}\n\n排版中。\n\n## 决定\n`, 'md'), heading).toMatchObject({ section: true, text: '排版中。' });
});

describe('the documents offered', () => {
  const listed = (docs: [string, number, string?][], root = '/w/site', machineId = 'workbox'): Listed => ({ machineId, root, docs: docs.map(([path, mtime, title]) => ({ path, group: path.includes('/') ? path.split('/')[0] : 'core', mtime, title })) });
  const paths = (...args: Parameters<typeof mainCandidates>) => mainCandidates(...args).map(file => 'path' in file ? file.path : file.url);

  it('are PROJECT.md, then what is on the page, then plans, then the README; three at most', () => {
    const docs = listed([['README.md', 9], ['docs/roadmap.md', 5], ['PLAN.md', 7], ['docs/PROJECT.html', 1], ['notes.md', 99]]);
    expect(paths([], [docs])).toEqual(['/w/site/docs/PROJECT.html', '/w/site/PLAN.md', '/w/site/docs/roadmap.md']);
    const saved = { machineId: 'workbox', path: '/w/site/README.md', name: '说明' }, feishu = { url: 'https://example.feishu.cn/docx/Plan', name: '方案' };
    expect(paths([saved], [docs])).toEqual(['/w/site/docs/PROJECT.html', '/w/site/README.md', '/w/site/PLAN.md']);
    expect(paths([feishu], [docs])).toEqual(['/w/site/docs/PROJECT.html', 'https://example.feishu.cn/docx/Plan', '/w/site/PLAN.md']);
  });
  it('leave out plans of single pieces of work, translations and names that only begin alike', () => {
    expect(paths([], [listed([['docs/plans/plan.md', 5], ['README.zh-CN.md', 5], ['docs/README.md', 5], ['planets.md', 5], ['docs/project-docs.md', 5]])])).toEqual([]);
    expect(paths([], [listed([['交接.md', 1], ['docs/x.md', 2, '五十集总纲']], '/')])).toEqual(['/docs/x.md', '/交接.md']);
  });
});
