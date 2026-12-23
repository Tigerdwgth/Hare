// @vitest-environment node
//
// 守护：src/ 里不再有绕开主题写死的旧强调色。强调色可以由用户换（docs/appearance.md），
// 写死的靛蓝 / 终端区的 GitHub 蓝在换了强调色之后会成为「漏网的旧颜色」。
// 只看字面量（字符串、模板、JSX 属性），注释里提到色值不算（判据与界面文字检查一致，scripts/i18n-scan.ts）。
import { describe, test, expect } from 'vitest';
import { collectLiterals } from '../scripts/i18n-scan';
import { filesUnder, readText } from './support/repo-files.js';

const SRC = 'packages/server/frontend/src';

/** 旧靛蓝（#6366f1、它的浅色 #818cf8、rgba 写法），终端区原来的蓝（#58a6ff / 88,166,255、选区 #264f78），注册页的蓝，像素小镇编辑器的蓝 */
const OLD_ACCENTS = /#6366f1|#818cf8|rgba?\(\s*99\s*,\s*102\s*,\s*241|#58a6ff|rgba?\(\s*88\s*,\s*166\s*,\s*255|#264f78|#1f6feb|#388bfd|#5a8cff|rgba?\(\s*90\s*,\s*140\s*,\s*255/i;

/** 确实该写死的几处：文件 → 理由 */
const ALLOWED: Readonly<Record<string, string>> = {
  'src/accent/presets.ts': '「靛蓝」预设本身的基准色（默认强调色就是从它推出来的）',
};

const sources = () => filesUnder(SRC).filter((f) => /\.(jsx?|tsx?)$/.test(f)).map((f) => f.slice('packages/server/frontend/'.length));

describe('写死的旧强调色', () => {
  test('src/ 的字面量里清零（白名单除外）', () => {
    const hits: string[] = [];
    for (const file of sources()) {
      if (file in ALLOWED) continue;
      for (const { line, text } of collectLiterals(file, readText(`packages/server/frontend/${file}`))) {
        if (OLD_ACCENTS.test(text)) hits.push(`${file}:${line} ${text.slice(0, 80)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  test('白名单里的文件确实还用着它（不再用了就把那一行删掉）', () => {
    for (const file of Object.keys(ALLOWED)) {
      const used = collectLiterals(file, readText(`packages/server/frontend/${file}`)).some(({ text }) => OLD_ACCENTS.test(text));
      expect(used, file).toBe(true);
    }
  });

  test('入口页里没有写死的强调色', () => {
    for (const page of ['index.html', 'mobile.html']) {
      expect(OLD_ACCENTS.test(readText(`packages/server/frontend/${page}`)), page).toBe(false);
    }
  });
});

// 写了一个谁也没定义的变量时，浏览器一声不吭地用后备值（或继承值）：飞书的错误文字就这样在浅色主题下一直是 3.1:1 的淡红
test('src/ 里 var(--…) 用到的变量都有定义', () => {
  const files = filesUnder(SRC).filter((f) => /\.(css|jsx?|tsx?)$/.test(f));
  const texts = [...files, 'packages/server/frontend/index.html', 'packages/server/frontend/mobile.html'].map((file) => ({ file, text: readText(file) }));
  // 定义：CSS 或行内样式里的「--名字: 值」，或者脚本 setProperty('--名字', …)
  const defined = new Set(texts.flatMap(({ text }) => [...text.matchAll(/(--[a-z][\w-]*)['"]?\s*:|setProperty\(\s*['"](--[\w-]+)/gi)].map((m) => m[1] ?? m[2])));
  const missing = texts.flatMap(({ file, text }) => [...text.matchAll(/var\((--[\w-]+)/g)].filter((m) => !defined.has(m[1])).map((m) => `${file} ${m[1]}`));
  expect([...new Set(missing)]).toEqual([]);
});

// 最小的界面文字是 fontCaption（12px，docs/appearance.md）。文档面板、手机页和小镇画布里的浮层还没换完，先不查
test('src/ 里没有写死的、小于 12px 的字号', () => {
  const hits = sources().filter((f) => !/^src\/(docs|mobile|pixel-[\w-]+)\//.test(f)).flatMap((file) =>
    readText(`packages/server/frontend/${file}`).split('\n').flatMap((line, i) =>
      (line.match(/fontSize:[^,}]*/g) ?? []).filter((v) => [...v.matchAll(/'(0\.\d+)rem'/g)].some((m) => Number(m[1]) < 0.75)).map((v) => `${file}:${i + 1} ${v}`)));
  expect(hits).toEqual([]);
});
