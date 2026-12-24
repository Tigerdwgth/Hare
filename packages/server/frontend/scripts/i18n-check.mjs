// 界面文字覆盖率检查（docs/i18n.md 第 6 节）：
//   node scripts/i18n-check.mjs            扫 src/，列出还留在代码里的中文字面量与写错的词条键；有问题时退出码 1
//   node scripts/i18n-check.mjs --allowed  另外列出所有放行（i18n-allow）的条目和理由
//   node scripts/i18n-check.mjs --json     机器可读的完整结果
// 逻辑在 ./i18n-scan.ts（有类型检查与单测），这里只管读文件和打印。

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSource, mergeResults, passes, shouldScan, collectDomainKeys } from './i18n-scan.ts';

// 不用 new URL('..', import.meta.url)：在 jsdom 环境（单测）里全局 URL 是 jsdom 的，拼不出 file: 地址
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function* walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) yield* walk(p);
    else yield p;
  }
}

export function loadKeys(root = ROOT) {
  const dir = join(root, 'src/i18n/locales/zh-CN');
  const phases = JSON.parse(readFileSync(join(root, '../i18n/session-status.json'), 'utf8'))['zh-CN'];
  const index = readFileSync(join(dir, 'index.ts'), 'utf8');
  const keys = new Set(Object.keys(phases).map(phase => `status.${phase}`));
  for (const name of readdirSync(dir)) {
    // 只认 index.ts 收进来的功能域：没收的（composerActions）由用它的模块直接引，t() 取不到
    if (!name.endsWith('.ts') || !index.includes(`'./${basename(name, '.ts')}'`)) continue;
    for (const key of collectDomainKeys(basename(name, '.ts'), readFileSync(join(dir, name), 'utf8'))) keys.add(key);
  }
  return keys;
}

export function check(root = ROOT) {
  const keys = loadKeys(root);
  const results = [];
  for (const abs of walk(join(root, 'src'))) {
    const rel = relative(root, abs);
    if (!shouldScan(rel)) continue;
    results.push(scanSource(rel, readFileSync(abs, 'utf8'), (key) => keys.has(key)));
  }
  return mergeResults(results);
}

function byFile(findings) {
  const groups = new Map();
  for (const f of findings) groups.set(f.file, [...(groups.get(f.file) || []), f]);
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
}

function main(argv) {
  const result = check();
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return passes(result) ? 0 : 1;
  }
  const section = (title, findings, line) => {
    if (!findings.length) return;
    console.log(`\n${title}（${findings.length}）`);
    for (const [file, list] of byFile(findings)) {
      console.log(`  ${file}（${list.length}）`);
      for (const f of list) console.log(`    ${f.line}:${f.column}  ${line(f)}`);
    }
  };
  section('还留在代码里的中文字面量', result.remaining, (f) => f.text);
  section('词条里没有的键', result.unknownKeys, (f) => f.text);
  section('放行标记没写理由', result.allowWithoutReason, (f) => f.text);
  if (argv.includes('--allowed')) {
    section('放行的中文字面量', result.allowed, (f) => `${f.text}    ← ${f.reason}`);
    section('拼出来的键（静态核对不了）', result.dynamicKeys, (f) => f.text);
  }
  const ok = passes(result);
  console.log(`\ni18n:check ${ok ? '通过' : '未通过'}：残留 ${result.remaining.length}，未知键 ${result.unknownKeys.length}，`
    + `放行 ${result.allowed.length}（无理由 ${result.allowWithoutReason.length}），拼出来的键 ${result.dynamicKeys.length}`);
  return ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
