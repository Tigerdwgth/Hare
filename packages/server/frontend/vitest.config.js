import { defineConfig } from 'vitest/config';

// 前端测试跑在 jsdom 里，为的是能真实挂载 xterm 并派发真实 DOM 事件 ——
// 「能不能选中 / 能不能点链接」这类基本特性靠纯函数单测测不出来（08-25 的回归
// 就是纯函数全对、事件接线错了），必须在真 DOM 上验。
export default defineConfig({
  // vitest 不走 vite.config.js 的 react 插件，JSX 默认编译成 React.createElement
  // （测试文件里没有 React 变量会直接 ReferenceError）。用 automatic runtime 与
  // 生产构建保持一致，组件测试才能像应用里那样渲染。
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'jsdom',
    css: { include: [/account-quota\.css/] }, // verify the floating bar and panel stay out of terminal layout
    setupFiles: ['./tests/setup-jsdom.js'],
    // 旧用例是 .js / .jsx；新用例一律 TS（.ts / .tsx，约定见 docs/typescript.md），四种后缀都收
    include: ['tests/**/*.test.{js,jsx,ts,tsx}'],
    globals: false,
    // xterm 的渲染会排 rAF/定时器，单条用例给足时间，避免 CI 上偶发超时
    testTimeout: 15000,
  },
});
