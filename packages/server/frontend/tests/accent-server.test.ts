// @vitest-environment node
//
// 强调色的前后端对拍（docs/appearance.md）：服务端 profile-rules.js 认的预设与前端 src/accent/presets.ts 一致，
// 两边对「合法的强调色」判断一致（服务端是 CommonJS，直接 require 真模块）；校验失败的 code 两种语言都有词条
// （code 的收集与核对在 i18n-server-codes.test.ts，这里只钉住强调色这一条）。
import { test, expect } from 'vitest';
import { ACCENT_PRESET_IDS, isAccentChoice } from '../src/accent/presets';
import { CATALOGS } from '../src/i18n/catalog';
import { requireServer } from './support/server-source.js';

const rules = requireServer('profile-rules.js');

test('预设清单与顺序一致', () => {
  expect(rules.ACCENT_PRESETS).toEqual([...ACCENT_PRESET_IDS]);
});

test('前端认为合法的选择服务端都收，原样存；服务端会规范的写法（大写十六进制）前端在发出前就已规范', () => {
  for (const choice of [...ACCENT_PRESET_IDS, '#ca4d25', '#000000', '#ffffff']) {
    expect(isAccentChoice(choice)).toBe(true);
    expect(rules.validateAccent(choice)).toEqual({ ok: true, value: choice });
  }
  expect(rules.validateAccent('#CA4D25')).toEqual({ ok: true, value: '#ca4d25' });
  for (const bad of ['purple', '#12345', 'ca4d25']) {
    expect(isAccentChoice(bad)).toBe(false);
    expect(rules.validateAccent(bad)).toMatchObject({ ok: false, code: 'unsupported_accent' });
  }
});

test('校验失败的说法两种语言都有，参数对得上', () => {
  const failed = rules.validateAccent('nope');
  expect(Object.keys(failed.params)).toEqual(['presets']);
  expect(CATALOGS['zh-CN'].errors.unsupported_accent).toContain('{presets}');
  expect(CATALOGS.en.errors.unsupported_accent).toContain('{presets}');
});
