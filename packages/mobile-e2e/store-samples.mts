// 商店截图里的内容（store.mts），两种语言各一份。全是编的。会话里的一行最多 44 个半角字宽，手机上不折行。
export interface SampleSession {
  machine: 'workbox' | 'laptop-a';
  name: string;
  /** 在哪个项目里（projects 的键）。 */
  project: string;
  state?: 'working' | 'question' | 'done';
  inFolder?: boolean;
  /** 屏幕上已有的内容，`{g:…}` 是颜色（store-player.mjs）；没有就是一个空的命令行。 */
  lines?: string[];
  /** 最后一行：在做什么，后面跟着走动的时间。 */
  busy?: string;
}

export interface Sample {
  folder: string;
  sessions: SampleSession[];
  /** 项目 → 文件 → 内容。 */
  projects: Record<string, Record<string, string>>;
  /** 文件夹的文档，相对示例项目所在的目录。第一份是「项目文档」。 */
  documents: string[];
  todos: string[];
}

/** 在终端里占几列：汉字占两列。 */
const columns = (text: string) => [...text].reduce((sum, letter) => sum + (/[\u2e80-\uffef]/.test(letter) ? 2 : 1), 0);
/** 一行一项通过的测试，用时对齐在同一列。 */
const passed = (names: string[]) => names.map((name, i) => `  {g:✓} ${name}${' '.repeat(34 - columns(name))}{dim:${i * 7 % 5 + 1} ms}`);
const NIGHTLY = passed(['physics/collision', 'levels/loading', 'input/touch', 'save/restore', 'audio/fade', 'menu/language', 'physics/ropes', 'levels/order', 'input/keyboard', 'save/two-devices', 'audio/volume', 'menu/pause']);

/** 一页自带样式的周报，两种语言同一个样子。 */
const report = (lang: string, w: { title: string; note: string; orders: string; days: string[]; tests: string; time: string; double: string }) => `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${w.title}</title>
<style>
  :root { color-scheme: light dark; --ink: #1c2230; --soft: #667085; --line: #e4e7ec; --page: #ffffff; --bar: #5b6cf0; }
  @media (prefers-color-scheme: dark) { :root { --ink: #eceef4; --soft: #98a1b3; --line: #2a3040; --page: #11141c; --bar: #8b97ff; } }
  body { margin: 0; padding: 24px 20px; font: 16px/1.5 system-ui, sans-serif; color: var(--ink); background: var(--page); }
  main { max-width: 680px; margin: auto; } h1 { font-size: 26px; margin: 0 0 4px; } p { color: var(--soft); margin: 0 0 24px; }
  .numbers { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 28px; }
  .numbers div { border: 1px solid var(--line); border-radius: 12px; padding: 12px; } .numbers b { display: block; font-size: 24px; } .numbers span { color: var(--soft); font-size: 13px; }
  h2 { font-size: 17px; } svg { width: 100%; height: auto; } text { fill: var(--soft); font-size: 13px; }
</style></head><body><main><h1>${w.title}</h1><p>${w.note}</p>
<div class="numbers"><div><b>0</b><span>${w.double}</span></div><div><b>18</b><span>${w.tests}</span></div><div><b>142 ms</b><span>${w.time}</span></div></div>
<h2>${w.orders}</h2><svg viewBox="0 0 640 260" role="img" aria-label="${w.orders}">${[182, 240, 205, 268, 312, 401, 377].map((value, i) => {
  const height = value / 2, x = 12 + i * 90;
  return `<rect x="${x}" y="${220 - height}" width="56" height="${height}" rx="6" fill="var(--bar)"/><text x="${x + 28}" y="${212 - height}" text-anchor="middle">${value}</text><text x="${x + 28}" y="244" text-anchor="middle">${w.days[i]}</text>`;
}).join('')}</svg></main></body></html>
`;

const en: Sample = {
  folder: 'Shop',
  documents: ['shop/docs/checkout.md', 'shop/docs/week-report.html'],
  todos: ['Try the payment page on a slow phone', 'Write to the shops about the change'],
  sessions: [
    { machine: 'workbox', name: 'checkout', project: 'shop', state: 'question', inFolder: true, lines: [
      '{b:>} Answer a repeated POST /checkout with the',
      '  first response, and cover it with tests', '',
      '{c:●} Read src/checkout/handler.ts',
      '{c:●} Read src/checkout/store.ts', '',
      'Every request takes an order. A phone that',
      'loses its connection sends the same one',
      'again, and the shopper pays twice.', '',
      '{c:●} Edit src/checkout/handler.ts   {g:+41} {r:-6}', '',
      '  {dim:12}   const kept = await keys.find(key)',
      '  {dim:13} {g:+ if (kept && kept.hash !== hash)}',
      '  {dim:14} {g:+   return refuse(409)}',
      '  {dim:15} {g:+ if (kept) return kept.answer}',
      '  {dim:16}   const order = await take(request)',
      '  {dim:17} {g:+ await keys.keep(key, hash, order)}', '',
      '{c:●} Edit src/checkout/store.ts     {g:+58}',
      '{c:●} Write test/checkout.test.ts    {g:+96}',
      '{c:●} Run npm test -- checkout       {g:18 passed}', '',
      '  {g:✓} the same request twice, one order',
      '  {g:✓} a changed request is refused',
      '  {g:✓} a new key is a new order',
      '  {g:✓} a key is forgotten after 24 hours', '',
      'A repeated request now gets the first',
      'response. The keys have to be kept for',
      '24 hours. Where should they live?', '',
      '  {b:1.} In the cache, with an expiry',
      '  {b:2.} In the orders database', '',
      '{b:>} '] },
    { machine: 'workbox', name: 'cart-total', project: 'shop', state: 'working', inFolder: true, lines: [
      '{b:>} Three items are one cent off. Fix it.', '',
      '{c:●} Read web/cart/total.ts',
      '{c:●} Every line is rounded, then the sum is',
      '  rounded again. Rounding once fixes it.',
      '{c:●} Edit web/cart/total.ts         {g:+9} {r:-11}', '',
      '  {dim:21} {r:- const lines = items.map(round)}',
      '  {dim:22} {r:- return round(sum(lines))}',
      '  {dim:21} {g:+ return round(sum(items))}', '',
      '{c:●} Run npm test -- cart          {g:12 passed}', '',
      ...passed(['three items at 0.35', 'a discount on one item', 'an empty cart', 'tax on a rounded sum', 'two currencies', 'a coupon for everything', 'one hundred items', 'an item for free', 'a changed amount', 'an item taken out', 'shipping below 30', 'shipping above 30']), '',
      'The total is right. Now the other tests.', '',
      '{c:●} Run npm test', '', ''], busy: '{y:●} 317 of 402 passed' },
    { machine: 'workbox', name: 'docs-site', project: 'docs-site', state: 'done', inFolder: true, lines: [
      '{b:>} Add a chapter on deployment', '',
      '{c:●} Write docs/deploy.md           {g:+124}',
      '{c:●} Edit docs/index.md             {g:+3}',
      '{c:●} Run npm run build              {g:14 pages}', '',
      'The chapter is linked from the index.',
      'Nothing is pushed yet.', '', '{b:>} '] },
    { machine: 'laptop-a', name: 'nightly-tests', project: 'game', state: 'working', lines: [
      '$ npm run test:all', '', '{b:game} 214 tests in 31 files', '', ...NIGHTLY, '', ''], busy: '{y:●} levels/finale' },
    { machine: 'laptop-a', name: 'notes', project: 'game' },
  ],
  projects: {
    shop: {
      'docs/checkout.md': `# One order per checkout

A shopper who taps **Pay** twice, or whose phone loses the
connection, must not order twice.

## Status

- [x] A repeated request gets the first answer
- [x] A changed request is refused
- [ ] Decide where the keys live

## Rule

| Request | Answer |
|---|---|
| first with this key | process it, keep the answer for 24 hours |
| same key, same content | the kept answer |
| same key, other content | \`409 Conflict\` |

## Flow

\`\`\`mermaid
flowchart TD
  A[POST /checkout] --> B{key known?}
  B -- no --> C[take the order] --> D[keep the answer]
  B -- yes --> E{same content?}
  E -- yes --> F[send the kept answer]
  E -- no --> G[409]
\`\`\`
`,
      'docs/week-report.html': report('en', {
        title: 'Checkout, week 52', note: 'Orders and tests of the last seven days', orders: 'Orders per day', double: 'double orders', tests: 'new tests', time: 'median answer',
        days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      }),
    },
    'docs-site': { 'docs/deploy.md': '# Deployment\n' },
    game: { 'README.md': '# game\n' },
  },
};

const zh: Sample = {
  folder: '网店',
  documents: ['shop/docs/结账.md', 'shop/docs/周报.html'],
  todos: ['用慢一点的手机试付款页', '把这次改动告诉各家店'],
  sessions: [
    { machine: 'workbox', name: 'checkout', project: 'shop', state: 'question', inFolder: true, lines: [
      '{b:>} 重复的 POST /checkout 直接回第一次的结果，',
      '  并补上测试', '',
      '{c:●} 读 src/checkout/handler.ts',
      '{c:●} 读 src/checkout/store.ts', '',
      '现在每个请求都会下单。手机断了网会把同一个',
      '请求再发一次，顾客就付了两次钱。', '',
      '{c:●} 改 src/checkout/handler.ts    {g:+41} {r:-6}', '',
      '  {dim:12}   const kept = await keys.find(key)',
      '  {dim:13} {g:+ if (kept && kept.hash !== hash)}',
      '  {dim:14} {g:+   return refuse(409)}',
      '  {dim:15} {g:+ if (kept) return kept.answer}',
      '  {dim:16}   const order = await take(request)',
      '  {dim:17} {g:+ await keys.keep(key, hash, order)}', '',
      '{c:●} 改 src/checkout/store.ts      {g:+58}',
      '{c:●} 写 test/checkout.test.ts      {g:+96}',
      '{c:●} 跑 npm test -- checkout       {g:18 项通过}', '',
      '  {g:✓} 同一个请求发两次，只下一单',
      '  {g:✓} 内容改过的请求会被拒绝',
      '  {g:✓} 换一个编号就是新的一单',
      '  {g:✓} 编号 24 小时后失效', '',
      '重复的请求现在会拿到第一次的结果。',
      '请求的编号要保留 24 小时，放在哪里？', '',
      '  {b:1.} 放缓存，到期自动删',
      '  {b:2.} 放订单数据库', '',
      '{b:>} '] },
    { machine: 'workbox', name: 'cart-total', project: 'shop', state: 'working', inFolder: true, lines: [
      '{b:>} 三件商品的总价差一分钱，查一下', '',
      '{c:●} 读 web/cart/total.ts',
      '{c:●} 每一行先取整，合计又取整一次。',
      '  只在最后取整就对了。',
      '{c:●} 改 web/cart/total.ts          {g:+9} {r:-11}', '',
      '  {dim:21} {r:- const lines = items.map(round)}',
      '  {dim:22} {r:- return round(sum(lines))}',
      '  {dim:21} {g:+ return round(sum(items))}', '',
      '{c:●} 跑 npm test -- cart           {g:12 项通过}', '',
      ...passed(['三件 0.35 元的商品', '其中一件打折', '空购物车', '合计取整后再算税', '两种货币', '整单用券', '一百件商品', '一件免费', '改过的数量', '拿掉一件', '不满 30 元的运费', '满 30 元免运费']), '',
      '那一分钱对上了，再跑其余的测试。', '',
      '{c:●} 跑 npm test', '', ''], busy: '{y:●} 402 项里通过了 317 项' },
    { machine: 'workbox', name: 'docs-site', project: 'docs-site', state: 'done', inFolder: true, lines: [
      '{b:>} 加一章讲怎么部署', '',
      '{c:●} 写 docs/deploy.md             {g:+124}',
      '{c:●} 改 docs/index.md              {g:+3}',
      '{c:●} 跑 npm run build              {g:14 页}', '',
      '目录里已经链上这一章，还没有推送。', '', '{b:>} '] },
    { machine: 'laptop-a', name: 'nightly-tests', project: 'game', state: 'working', lines: [
      '$ npm run test:all', '', '{b:game} 31 个文件，214 项测试', '', ...NIGHTLY, '', ''], busy: '{y:●} levels/finale' },
    { machine: 'laptop-a', name: 'notes', project: 'game' },
  ],
  projects: {
    shop: {
      'docs/结账.md': `# 结账只下一单

顾客连点两次**付款**，或者手机断了网，都不能下成两单。

## 现状

- [x] 重复的请求会拿到第一次的结果
- [x] 内容改过的请求会被拒绝
- [ ] 定下编号放在哪里

## 规则

| 请求 | 回什么 |
|---|---|
| 第一次用这个编号 | 处理，结果保留 24 小时 |
| 编号和内容都一样 | 保留的那份结果 |
| 编号一样，内容不同 | \`409 Conflict\` |

## 流程

\`\`\`mermaid
flowchart TD
  A[POST /checkout] --> B{编号见过吗}
  B -- 没有 --> C[下单] --> D[保留结果]
  B -- 见过 --> E{内容一样吗}
  E -- 一样 --> F[回保留的结果]
  E -- 不一样 --> G[409]
\`\`\`
`,
      'docs/周报.html': report('zh-CN', {
        title: '结账，第 52 周', note: '最近七天的订单和测试', orders: '每天的订单数', double: '重复的订单', tests: '新增测试', time: '应答时间中位数',
        days: ['周一', '周二', '周三', '周四', '周五', '周六', '周日'],
      }),
    },
    'docs-site': { 'docs/deploy.md': '# 部署\n' },
    game: { 'README.md': '# game\n' },
  },
};

export const SAMPLES: Record<string, Sample | undefined> = { en, 'zh-CN': zh };
