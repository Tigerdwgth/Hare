// 项目文档面板的纯函数：文档里的地址怎么解、清单怎么分组、frontmatter 怎么摘、时间与上限提示怎么写。
import { describe, test, expect } from 'vitest';
import {
  docKindOf, normalizePath, docAbsPath, displayPath, resolveDocHref, formatRelativeTime, formatSize,
  groupDocs, docLabel, docTitle, describeCaps, GIT_MARKS,
} from '../src/docs/doc-paths.js';
import { splitFrontmatter } from '../src/docs/frontmatter.js';

describe('文档类型与路径', () => {
  test('markdown / html 按扩展名认，大小写不敏感，其它文件不是文档', () => {
    expect(['a.md', 'A.MARKDOWN', 'p.mdx'].map(docKindOf)).toEqual(['md', 'md', 'md']);
    expect(['r.html', 'old.HTM'].map(docKindOf)).toEqual(['html', 'html']);
    expect(['a.txt', 'md', 'a.md.bak', '', undefined].map(docKindOf)).toEqual([null, null, null, null, null]);
  });

  test('路径理顺：. 与 .. 消掉，.. 不越过根', () => {
    expect(normalizePath('/w/docs/./a/../b.md')).toBe('/w/docs/b.md');
    expect(normalizePath('/w/../../x')).toBe('/x');
    expect(docAbsPath('/w/proj', 'docs/a.md')).toBe('/w/proj/docs/a.md');
    expect(displayPath('/w/proj/docs/a.md', '/w/proj')).toBe('docs/a.md');
    expect(displayPath('/w/project2/a.md', '/w/proj')).toBe('/w/project2/a.md');
    expect(displayPath('/w/a.md', undefined)).toBe('/w/a.md');
  });
});

describe('文档里的地址', () => {
  const ctx = { docPath: '/w/proj/docs/guide/intro.md', root: '/w/proj' };

  test('锚点、站外地址', () => {
    expect(resolveDocHref('#安装', ctx)).toEqual({ type: 'anchor', hash: '安装' });
    expect(resolveDocHref('#%E5%AE%89%E8%A3%85', ctx)).toEqual({ type: 'anchor', hash: '安装' });
    expect(resolveDocHref('', ctx)).toEqual({ type: 'anchor', hash: '' });
    for (const url of ['https://example.com/a.md', 'http://x', 'mailto:a@b.c', '//cdn.example.com/x.js', 'data:image/png;base64,AA']) {
      expect(resolveDocHref(url, ctx)).toEqual({ type: 'external', url });
    }
  });

  test('相对路径按文档所在目录解；带锚点、查询串、转义的中文与空格', () => {
    expect(resolveDocHref('setup.md', ctx)).toEqual({ type: 'file', path: '/w/proj/docs/guide/setup.md', hash: '', kind: 'md' });
    expect(resolveDocHref('../api/v1.md#鉴权', ctx)).toEqual({ type: 'file', path: '/w/proj/docs/api/v1.md', hash: '鉴权', kind: 'md' });
    expect(resolveDocHref('./report.html?v=2', ctx)).toEqual({ type: 'file', path: '/w/proj/docs/guide/report.html', hash: '', search: '?v=2', kind: 'html' });
    expect(resolveDocHref('%E8%AE%BE%E8%AE%A1%20%E8%AF%B4%E6%98%8E.md', ctx).path).toBe('/w/proj/docs/guide/设计 说明.md');
    expect(resolveDocHref('../../src/main.js', ctx)).toEqual({ type: 'file', path: '/w/proj/src/main.js', hash: '', kind: null });
    expect(resolveDocHref('img/a%zz.png', ctx).path).toBe('/w/proj/docs/guide/img/a%zz.png');   // 转义写坏了：原样用
  });

  test('/ 开头：已经在项目根里的当绝对路径，否则按相对项目根解；不知道项目根时就是绝对路径', () => {
    expect(resolveDocHref('/w/proj/docs/a.md', ctx).path).toBe('/w/proj/docs/a.md');
    expect(resolveDocHref('/docs/a.md', ctx).path).toBe('/w/proj/docs/a.md');
    expect(resolveDocHref('/w/project2/a.md', ctx).path).toBe('/w/proj/w/project2/a.md');
    expect(resolveDocHref('/docs/a.md', { docPath: ctx.docPath }).path).toBe('/docs/a.md');
  });
});

describe('清单', () => {
  const docs = [
    { path: 'README.md', group: 'core', pinned: true },
    { path: 'CLAUDE.md', group: 'core', pinned: true },
    { path: 'notes.md', group: 'core', pinned: false },
    { path: 'docs/guide.md', group: 'docs' },
    { path: 'docs/api/v1.md', group: 'docs' },
    { path: 'spec/login.md', group: 'spec' },
    { path: '.claude/commands/ship.md', group: '.claude' },
  ];

  test('按组收拢，顺序沿用开发机给的；根目录那组叫「核心」', () => {
    const groups = groupDocs(docs);
    expect(groups.map(g => [g.key, g.label, g.docs.length])).toEqual([
      ['core', '核心', 3], ['docs', 'docs/', 2], ['spec', 'spec/', 1], ['.claude', '.claude/', 1],
    ]);
    expect(groups[1].docs.map(docLabel)).toEqual(['guide.md', 'api/v1.md']);
    expect(docLabel(docs[0])).toBe('README.md');
  });

  test('过滤按路径子串、不分大小写；没有匹配的组不出现', () => {
    expect(groupDocs(docs, 'API').map(g => [g.key, g.docs.map(d => d.path)])).toEqual([['docs', ['docs/api/v1.md']]]);
    expect(groupDocs(docs, '  claude ').map(g => g.key)).toEqual(['core', '.claude']);
    expect(groupDocs(docs, 'zzz')).toEqual([]);
    // 标题也能找；标题说的就是文件名时不重复写
    const titled = [{ path: 'docs/outline.md', group: 'docs', title: '短片大纲' }, { path: 'docs/api_v1.md', group: 'docs', title: 'API v1' }, { path: 'README.md', group: 'core', title: 'docs' }, { path: 'a.md', group: 'core' }];
    expect(groupDocs(titled, '大纲').map(g => g.docs.map(d => d.path))).toEqual([['docs/outline.md']]);
    expect(titled.map(docTitle)).toEqual(['短片大纲', undefined, 'docs', undefined]);
  });

  test('git 状态标记：改过未提交 / 新文件（未跟踪与已暂存都算）/ 已忽略，干净的不标', () => {
    expect(GIT_MARKS.modified.label).toBe('改过未提交');
    expect(GIT_MARKS.untracked.label).toBe('新文件');
    expect(GIT_MARKS.added.label).toBe('新文件');
    expect(GIT_MARKS.ignored.label).toBe('已忽略');
    expect(GIT_MARKS.clean).toBeUndefined();
  });

  test('到上限 / 读不了的目录，各说各的', () => {
    expect(describeCaps([])).toEqual([]);
    expect(describeCaps([
      { cap: 'maxDocs', limit: 400 },
      { cap: 'maxDepth', limit: 6, dirs: ['docs/a/b', 'docs/x'], dirCount: 7 },
      { cap: 'maxEntries', limit: 20000 },
      { cap: 'unreadable', dirs: ['docs/locked'], dirCount: 1 },
    ])).toEqual([
      '文档超过 400 篇，只列出了根目录的和最近改过的，一共 400 篇',
      '目录超过 6 层的没有进去：docs/a/b、docs/x 等 7 个目录',
      '文件太多，只找了前 20000 个文件和目录，更深处的文档可能没列出来',
      '这些目录读不了：docs/locked',
    ]);
  });

  test('修改时间与大小的写法', () => {
    const now = new Date(2026, 10, 29, 12, 0, 0).getTime();
    expect(formatRelativeTime(now - 5_000, now)).toBe('刚刚');
    expect(formatRelativeTime(now - 3 * 60_000, now)).toBe('3 分钟前');
    expect(formatRelativeTime(now - 2 * 3600_000, now)).toBe('2 小时前');
    expect(formatRelativeTime(now - 5 * 86400_000, now)).toBe('5 天前');
    expect(formatRelativeTime(new Date(2026, 0, 5).getTime(), now)).toBe('2026-01-05');
    expect([formatSize(512), formatSize(2048), formatSize(300 * 1024), formatSize(3 * 1024 * 1024)]).toEqual(['512 B', '2.0 KB', '300 KB', '3.0 MB']);
  });
});

describe('frontmatter', () => {
  test('摘出顶层的键值，正文不再带那一段', () => {
    const { entries, body } = splitFrontmatter('---\ntitle: "登录设计"\nstatus: draft\nowner: \'kai\'\n---\n# 正文\n');
    expect(entries).toEqual([{ key: 'title', value: '登录设计' }, { key: 'status', value: 'draft' }, { key: 'owner', value: 'kai' }]);
    expect(body).toBe('# 正文\n');
  });

  test('列表 / 多行的值并进上一个键，带换行', () => {
    const { entries } = splitFrontmatter('---\ntags:\n  - auth\n  - web\ndesc: |\n  第一行\n  第二行\n---\n正文');
    expect(entries).toEqual([{ key: 'tags', value: '  - auth\n  - web' }, { key: 'desc', value: '|\n  第一行\n  第二行' }]);
  });

  test('没有 frontmatter、没有结束线、开头只是一条分隔线：原文照旧', () => {
    for (const text of ['# 标题\n\n---\n', '---\ntitle: x\n没有结束线', '---\n# 其实是分隔线后面的标题\n---\n', '\n---\ntitle: x\n---\n']) {
      expect(splitFrontmatter(text)).toEqual({ entries: [], body: text });
    }
  });

  test('空的 frontmatter、... 结束线、CRLF 换行', () => {
    expect(splitFrontmatter('---\n---\n正文')).toEqual({ entries: [], body: '正文' });
    expect(splitFrontmatter('---\na: 1\n...\n正文')).toEqual({ entries: [{ key: 'a', value: '1' }], body: '正文' });
    expect(splitFrontmatter('---\r\na: 1\r\n---\r\n正文')).toEqual({ entries: [{ key: 'a', value: '1' }], body: '正文' });
  });
});
