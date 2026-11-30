// @vitest-environment node
//
// 界面文字覆盖率检查（scripts/i18n-scan.ts + scripts/i18n-check.mjs）本身的测试：
// 该抓的抓得到（字符串、模板、JSX 文本、属性、正则），不该抓的不抓（注释、console 日志、词条文件），
// 放行标记必须写理由，t('…') 里写错的键能查出来；最后对真实的 src/ 跑一遍，结果必须是通过。
import { describe, test, expect } from 'vitest';
import { scanSource, mergeResults, passes, shouldScan, collectDomainKeys } from '../scripts/i18n-scan';
import { check, loadKeys } from '../scripts/i18n-check.mjs';
import { CATALOGS } from '../src/i18n/catalog';

const KEYS = new Set(['common.cancel', 'tasks.claim']);
const scan = (code: string, file = 'src/Demo.jsx') => scanSource(file, code, (k) => KEYS.has(k));

describe('抓残留的中文字面量', () => {
  test('字符串、模板的各段、JSX 文本、JSX 属性、正则都算；位置是 1 起的行列', () => {
    const r = scan([
      "const a = '你好';",
      'const b = `共 ${n} 个`;',
      'const el = <div title="提示">保存 <b>{x}</b></div>;',
      'const re = /会话已结束/;',
    ].join('\n'));
    expect(r.remaining.map((f) => [f.line, f.text])).toEqual([
      [1, '你好'], [2, '共 '], [2, ' 个'], [3, '提示'], [3, '保存'], [4, '/会话已结束/'],
    ]);
    expect(r.remaining[0]).toMatchObject({ file: 'src/Demo.jsx', line: 1, column: 11 });
  });

  test('注释、console 日志、纯英文和通用符号不算', () => {
    const r = scan([
      '// 中文注释',
      '/* 块注释：中文 */',
      "const a = 'Save';   // 行尾注释",
      "console.warn('[x] 失败了', e);",
      "promise.catch((e) => console.error(`出错 ${e}`));",
      "const arrows = '→ … ·';",
      'const el = <div>{/* JSX 里的注释 */}OK</div>;',
    ].join('\n'));
    expect(r.remaining).toEqual([]);
  });

  test('中日韩标点与全角字符也算中文（「」、，＋）', () => {
    expect(scan("const a = '「」';").remaining).toHaveLength(1);
    expect(scan("const a = '＋';").remaining).toHaveLength(1);
  });

  test('TS / TSX 一样能解析', () => {
    expect(scan("const a: string = '中文';", 'src/x.ts').remaining).toHaveLength(1);
    expect(scan('export const X = (): JSX.Element => <i>中文</i>;', 'src/x.tsx').remaining).toHaveLength(1);
  });
});

describe('放行标记', () => {
  test('同一行或上一行写 i18n-allow: 理由，进放行清单而不是残留', () => {
    const r = scan([
      "const re = /会话已结束/; // i18n-allow: 匹配开发机发来的中文原文",
      '// i18n-allow: 发给 agent 的提示词',
      "const prompt = '请继续';",
      "const left = '还在';",
    ].join('\n'));
    expect(r.allowed.map((f) => [f.text, f.reason])).toEqual([
      ['/会话已结束/', '匹配开发机发来的中文原文'],
      ['请继续', '发给 agent 的提示词'],
    ]);
    expect(r.remaining.map((f) => f.text)).toEqual(['还在']);
  });

  test('JSX 里用 {/* i18n-allow: 理由 */}', () => {
    const r = scan([
      'const el = (<div>',
      '  {/* i18n-allow: 品牌名 */}',
      '  狡兔',
      '</div>);',
    ].join('\n'));
    expect(r.allowed.map((f) => f.reason)).toEqual(['品牌名']);
    expect(r.remaining).toEqual([]);
  });

  test('没写理由的放行标记本身就是问题，检查不通过', () => {
    const r = scan("const a = '中文'; // i18n-allow:");
    expect(r.allowWithoutReason).toHaveLength(1);
    expect(passes(r)).toBe(false);
  });

  test('整个文件是数据：文件开头写 i18n-allow-file: 理由', () => {
    const r = scan("// i18n-allow-file: 测试夹具\nconst a = '中文';\nconst b = '数据';");
    expect(r.remaining).toEqual([]);
    expect(r.allowed.map((f) => f.reason)).toEqual(['测试夹具', '测试夹具']);
    expect(scan("// i18n-allow-file:\nconst a = '中文';").allowWithoutReason.length).toBeGreaterThan(0);
  });
});

describe('词条键', () => {
  test('t(key) / t.rich(key) / translate(locale, key) 里写了不存在的键会被查出来', () => {
    const r = scan([
      "t('common.cancel');",
      "t('common.cancle');",
      "t.rich('tasks.clam', { x });",
      "translate('en', 'tasks.claim');",
      "translate('en', 'nope.key');",
      "other('not.a.key');",
    ].join('\n'));
    expect(r.unknownKeys.map((f) => f.text)).toEqual(['common.cancle', 'tasks.clam', 'nope.key']);
    expect(passes(r)).toBe(false);
  });

  test('拼出来的键单独列出（静态核对不了），不算失败', () => {
    const r = scan('t(`tasks.status_${s}`);');
    expect(r.dynamicKeys.map((f) => f.text)).toEqual(['`tasks.status_${s}`']);
    expect(passes(r)).toBe(true);
  });

  test('从词条文件里取键：默认导出对象的属性名，as const / satisfies 包着也认', () => {
    const code = "import type { Domain } from '../../types';\nexport default {\n  a: 'x',\n  'b': { other: 'y' },\n} as const satisfies Domain;\n";
    expect(collectDomainKeys('demo', code)).toEqual(['demo.a', 'demo.b']);
  });

  test('命令行用的键集合与真实词条完全一致', () => {
    const real = Object.entries(CATALOGS['zh-CN']).flatMap(([d, entries]) => Object.keys(entries).map((k) => `${d}.${k}`));
    expect([...loadKeys()].sort()).toEqual(real.sort());
  });
});

describe('扫哪些文件', () => {
  test('只扫源码；词条目录与 .d.ts 不扫', () => {
    expect(shouldScan('src/Dashboard.jsx')).toBe(true);
    expect(shouldScan('src/i18n/store.ts')).toBe(true);
    expect(shouldScan('src/i18n/locales/zh-CN/tasks.ts')).toBe(false);
    expect(shouldScan('src/vite-env.d.ts')).toBe(false);
    expect(shouldScan('src/motion.css')).toBe(false);
    expect(shouldScan('src/mobile/README.md')).toBe(false);
  });

  test('mergeResults 把多个文件的结果并起来', () => {
    const merged = mergeResults([scan("const a = '一';"), scan("t('x.y');")]);
    expect(merged.remaining).toHaveLength(1);
    expect(merged.unknownKeys).toHaveLength(1);
  });
});

describe('真实的 src/', () => {
  test('没有残留的中文、没有写错的键、放行都有理由（与 CI 的「界面文字覆盖率」一步同一个判据）', () => {
    const result = check();
    expect(result.remaining).toEqual([]);
    expect(result.unknownKeys).toEqual([]);
    expect(result.allowWithoutReason).toEqual([]);
    expect(passes(result)).toBe(true);
  });
});
