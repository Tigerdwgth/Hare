import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
// typescript-eslint 要调 TypeScript 的编程接口，7.0 还没有稳定版（预计 7.1 才有），所以 package.json 里
// 「typescript」这个名字装的是官方的 6.0 兼容包，tsc（类型检查）用的是 7.0（别名 typescript-7）。见 docs/typescript.md
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

// JSX 里用到的组件这条规则看不出来，所以大写开头的不报；下划线开头是写明了不用；`({ owner, ...rest }) => rest` 是去掉一个字段
const UNUSED = { varsIgnorePattern: '^[A-Z_]', argsIgnorePattern: '^[A-Z_]', ignoreRestSiblings: true }

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
      parserOptions: {
        ecmaVersion: 'latest',
        ecmaFeatures: { jsx: true },
        sourceType: 'module',
      },
    },
    rules: {
      'no-unused-vars': ['error', UNUSED],
      // 本项目大量 `try { 尽力而为 } catch {}` 是有意为之（DOM/剪贴板/已卸载组件等
      // 失败了也只能忽略），不该为了过 lint 逐处塞空注释。其余空块仍然报错。
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // TS 文件：同一套 React 规则 + typescript-eslint 官方 recommended（flat config 用法，见 typescript-eslint.io/getting-started）
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', UNUSED],
      // 与上面 JS 的取舍一致：有意为之的空 catch 不报
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // 测试跑在 jsdom + vitest 下：既有浏览器全局，也有 node 全局
    files: ['tests/**/*.{js,jsx,ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
])
