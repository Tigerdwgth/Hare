// @vitest-environment node
//
// 构建分块的契约（要 import 真实的 vite.config.js，所以跑在 node 环境，原因见 mobile-entry.test.js）。
//
// 两个入口共用 React，终端再用 xterm。它们单独成块，只在升级依赖时才换 hash；
// 以前它们和 src 下的共用模块混在一个 567KB 的块里，改一行业务代码、rsync 一份新 dist，
// 所有开着的页面刷新时就得把整块重新下一遍。反过来，只有懒加载页面才用的库
// （markdown 解析、像素小镇）绝不能被拽进 vendor —— 那等于把它们塞回首屏。

import { describe, test, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { build } from 'vite';
import viteConfig, { vendorChunkOf } from '../vite.config.js';

const nm = (pkg, file = 'index.js') => `/repo/packages/server/frontend/node_modules/${pkg}/${file}`;

describe('vendorChunkOf', () => {
  test('React 全家与 xterm 各进各的 vendor 块', () => {
    expect(vendorChunkOf(nm('react'))).toBe('vendor-react');
    expect(vendorChunkOf(nm('react-dom', 'cjs/react-dom-client.production.js'))).toBe('vendor-react');
    expect(vendorChunkOf(nm('scheduler'))).toBe('vendor-react');
    expect(vendorChunkOf(nm('@xterm/xterm', 'lib/xterm.mjs'))).toBe('vendor-xterm');
    expect(vendorChunkOf(nm('@xterm/addon-fit', 'lib/addon-fit.mjs'))).toBe('vendor-xterm');
  });

  test('只在懒加载页面或单个入口里用的库不进 vendor；名字以 react 开头的别的包也不算', () => {
    // mermaid / 代码高亮只有文档面板用（mermaid 还是文档里真有图时才动态 import），更不能进首屏
    for (const pkg of ['react-markdown', 'remark-gfm', 'rehype-highlight', 'highlight.js', 'rehype-slug', 'mermaid', '@dnd-kit/core', 'react-is']) {
      expect(vendorChunkOf(nm(pkg))).toBeUndefined();
    }
  });

  test('src 下的模块不进 vendor（它们变得勤，混进去 vendor 就天天换 hash）', () => {
    expect(vendorChunkOf('/repo/packages/server/frontend/src/terminal-io.js')).toBeUndefined();
  });

  test('确实接进了构建配置', () => {
    expect(viteConfig.build.rollupOptions.output.manualChunks).toBe(vendorChunkOf);
  });
});

// 真跑一遍生产构建（不写盘），沿入口的静态 import 找出首屏要下载的块，核对哪些模块进了首屏。
// 两种语言的词条只该在各自的 locale 块里（入口渲染前按当前语言动态 import 一份）；只有点开才用的面板也不进首屏。
describe('首屏块的内容（真实构建）', () => {
  const frontend = fileURLToPath(new URL('..', import.meta.url));
  let chunks, pages;
  const closure = (fileName) => {
    const seen = new Set();
    const stack = [fileName];
    while (stack.length) {
      const file = stack.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      stack.push(...chunks.get(file).imports);
    }
    return [...seen];
  };
  const modulesOf = (files) => files.flatMap(file => chunks.get(file).moduleIds).map(id => path.relative(frontend, id));
  // assets/locale-<语言>-<8 位 hash>.js（命名见 vite.config.js；hash 里也可能有 -）
  const LOCALE_CHUNK = /^assets\/locale-(.+)-[\w-]{8}\.js$/;
  const locales = (ids) => [...new Set(ids.map(id => /^src\/i18n\/locales\/([^/]+)\//.exec(id)?.[1]).filter(Boolean))];

  beforeAll(async () => {
    const { output } = await build({ root: frontend, configFile: path.join(frontend, 'vite.config.js'), logLevel: 'silent', build: { write: false } });
    chunks = new Map(output.filter(item => item.type === 'chunk').map(chunk => [chunk.fileName, chunk]));
    pages = output.filter(item => item.fileName.endsWith('.html'));
  }, 120_000);

  test('下发的 HTML 不带注释，标签和样式规则都还在', () => {
    expect(pages.map(page => page.fileName).sort()).toEqual(['index.html', 'mobile.html']);
    const parts = html => {
      const page = new JSDOM(html).window.document;
      return {
        tags: [...page.querySelectorAll('meta, title, link:not([rel=stylesheet], [rel=modulepreload]), #root')].map(el => el.outerHTML),
        rules: [...page.styleSheets].flatMap(sheet => [...sheet.cssRules]).map(rule => rule.cssText),
      };
    };
    for (const { fileName, source } of pages) {
      expect(source).not.toMatch(/<!--|\/\*/);
      expect(parts(source), fileName).toEqual(parts(readFileSync(path.join(frontend, fileName), 'utf8')));
    }
  });

  const entries = () => [...chunks.values()].filter(chunk => chunk.isEntry);

  test('两个入口的首屏块里一条词条都没有；每个入口都能动态加载两种语言的 locale 块', () => {
    expect(entries().map(chunk => chunk.name).sort()).toEqual(['main', 'mobile']);
    for (const entry of entries()) {
      expect(locales(modulesOf(closure(entry.fileName))), entry.name).toEqual([]);
      const reachable = closure(entry.fileName).flatMap(file => chunks.get(file).dynamicImports);
      const loadable = reachable.map(file => LOCALE_CHUNK.exec(file)?.[1]).filter(Boolean);
      expect([...new Set(loadable)].sort(), entry.name).toEqual(['en', 'zh-CN']);
    }
  });

  test('一个 locale 块连同它静态引入的块，只含这一种语言的词条', () => {
    const localeChunks = [...chunks.values()].filter(chunk => /^assets\/locale-/.test(chunk.fileName));
    expect(localeChunks.map(chunk => LOCALE_CHUNK.exec(chunk.fileName)[1]).sort()).toEqual(['en', 'zh-CN']);
    for (const chunk of localeChunks) {
      const [, locale] = LOCALE_CHUNK.exec(chunk.fileName);
      expect(locales(modulesOf(closure(chunk.fileName))), chunk.fileName).toEqual([locale]);
    }
  });

  test('只有点开才用的面板、终端才用的代码、只有 app 里才用的桥不在首屏', () => {
    const everything = modulesOf([...chunks.keys()]);
    for (const entry of entries()) {
      const eager = modulesOf(closure(entry.fileName));
      for (const panel of ['src/AddUser.jsx', 'src/MachinesPanel.jsx', 'src/ChangePasswordModal.jsx', 'src/FileBrowser.jsx',
        'src/SettingsModal.tsx', 'src/terminal-io.js', 'src/terminal-upload.js',
        'src/PhoneSetting.tsx', 'src/native/start.tsx', 'src/native/host.ts', 'src/mobile/MobileShareSheet.tsx']) {
        expect(everything, panel).toContain(panel);
        expect(eager, `${entry.name}: ${panel}`).not.toContain(panel);
      }
    }
  });
});
