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
  'src/Dashboard.jsx': '顶栏「Opus」模型按钮的识别色，与「Fable」的橙色并列区分两个模型；跟着强调色变会和 Fable 撞色',
  'src/UsagePanel.jsx': '用量面板里 OpenCode 这个系列的识别色（与 Claude 的橙、Codex 的绿并列），不是强调色',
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
