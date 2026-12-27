// 只查没用到的变量，CI 里挡合并（npm run lint:unused）。规则和 eslint.config.js 是同一份，其余规则在那边只作提示。
import config from './eslint.config.js'

export default [
  ...config.map(part => part.rules
    ? { ...part, rules: Object.fromEntries(Object.entries(part.rules).filter(([name]) => name.endsWith('no-unused-vars'))) }
    : part),
  { linterOptions: { reportUnusedDisableDirectives: 'off' } },
]
