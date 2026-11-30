// @vitest-environment node
//
// 构建分块的契约（要 import 真实的 vite.config.js，所以跑在 node 环境，原因见 mobile-entry.test.js）。
//
// 两个入口首屏都离不开 React 与 xterm，它们单独成块、只在升级依赖时才换 hash；
// 以前它们和 src 下的共用模块混在一个 567KB 的块里，改一行业务代码、rsync 一份新 dist，
// 所有开着的页面刷新时就得把整块重新下一遍。反过来，只有懒加载页面才用的库
// （markdown 解析、像素小镇）绝不能被拽进 vendor —— 那等于把它们塞回首屏。

import { describe, test, expect } from 'vitest';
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
