import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

/** 模块 id → 它该进的 vendor 块名（不进 vendor 的返回 undefined，交给 rollup 默认分块）。 */
export function vendorChunkOf(id) {
  if (id.includes('/vendor/xterm-addon-image/')) return 'vendor-xterm';
  if (!id.includes('/node_modules/')) return undefined;
  if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
  if (id.includes('/node_modules/@xterm/')) return 'vendor-xterm';
  return undefined;
}

/** 两个入口 HTML 里的注释是写给改源码的人看的，中文又不好压：不随首屏下发（手机版省 1.1 KB）。 */
export const stripPageComments = {
  name: 'strip-page-comments',
  apply: 'build',
  transformIndexHtml: { order: 'post', handler: html => html.replace(/<!--[\s\S]*?-->\s*|\/\*[\s\S]*?\*\/\s*/g, '') },
};

/** import() 要的文件改由 src/load-files.ts 拉（为什么见那里）。Vite 照旧算出每个分块要哪些文件，这里只换掉拉它们的那个函数。 */
export const ownFileLoader = {
  name: 'own-file-loader',
  apply: 'build',
  enforce: 'pre',
  load: id => (id === '\0vite/preload-helper.js' ? `export { loadFiles as __vitePreload } from ${JSON.stringify(resolve(here, 'src/load-files.ts'))}` : null),
};

export default defineConfig({
  plugins: [react(), stripPageComments, ownFileLoader],
  build: {
    rollupOptions: {
      // 两个独立入口：桌面版 index.html（/）与手机版 mobile.html（/m，路由见
      // packages/server/index.js）。它们各自是一棵完整的 React 应用，只共用 src/ 下的
      // 模块；手机版不是给桌面版打的响应式补丁。
      input: {
        main: resolve(here, 'index.html'),
        mobile: resolve(here, 'mobile.html'),
      },
      output: {
        // 两个入口共用的那块（React / xterm / src 下的公共模块）会被拆成一个
        // 独立 chunk，rollup 默认拿它里面第一个模块的名字命名 —— 排查线上产物时
        // 会看到「app-height-xxx.js 有 540KB」这种误导性文件名，显式叫 shared。
        // 两种语言的词条块叫 locale-<语言>：入口在首次渲染前就要加载当前语言那块，
        // website/tools/perf/load-assets.mts 靠这个名字把它算进首屏。
        chunkFileNames: (chunk) => {
          if (chunk.name.startsWith('vendor-')) return 'assets/[name]-[hash].js';
          const locale = /\/src\/i18n\/locales\/([^/]+)\/index\.ts$/.exec(chunk.facadeModuleId || '');
          return locale ? `assets/locale-${locale[1]}-[hash].js` : 'assets/shared-[hash].js';
        },
        // 两个入口共用的第三方库（首屏 React、打开终端时的 xterm）单独成块。它们只在升级依赖时才变，
        // 而本项目部署很勤（rsync 一份新 dist 就上线）：和 src 下的共用模块混在一个块里时，
        // 改一行业务代码就换一个 hash，所有开着的页面刷新时都要把 500 多 KB 重新下一遍。
        // 只认这两组：其余第三方库（react-markdown、dnd-kit……）各归各的入口 / 懒加载块，
        // 一股脑塞进 vendor 会把只有预览页才用的 markdown 解析器拽进首屏。
        manualChunks: vendorChunkOf,
      },
    },
  },
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/ws': { target: 'ws://localhost:3000', ws: true }
    }
  }
});
