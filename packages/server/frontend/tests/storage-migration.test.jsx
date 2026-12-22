// 浏览器存储的改名迁移（src/storage-migration.js）：改名前记下的偏好搬到新键上，用户不丢布局、不被登出。
// 存储对象用真的 Storage 接口（setup-jsdom.js 补的那个 localStorage），入口用真的 main.jsx 挂真的应用。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { act } from 'react';
import { migrateRenamedKeys } from '../src/storage-migration.js';

// jsdom 环境里全局 URL 是 jsdom 的那个，拼不出 file: 地址；从本文件的路径用 node:path 算
const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(FRONTEND_DIR, rel), 'utf8');
const dump = () => Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => [localStorage.key(i), localStorage.getItem(localStorage.key(i))]));

// 改名前的版本在一个用过的浏览器里留下的东西（键名取自改名前的源码）
const LAYOUT = JSON.stringify({ version: 1, cols: 20, rows: 11, tiles: [1, 2, 3] });
const OLD_STATE = {
  'vibeanything:soundEnabled': 'on',
  'vibeanything:pixelSeats': JSON.stringify({ 'workbox::cc-1': { palette: 2, hueShift: 0, seatId: 'seat-3' } }),
  'vibeanything:pixelMachine': 'workbox',
  'vibeanything:pixelRosterOpen': '0',
  'vibeanything:pixelLayout:workbox': LAYOUT,
  'vibeanything:pixelLayoutSig:workbox': 'sig-abc',
  'vibeanything:pixelLayout:gpubox1-dev': LAYOUT,
  'va-docs-panel': JSON.stringify({ open: true, expanded: false, width: 640 }),
  'va-docs-list-collapsed': '1',
  'va-docs-toc-open': '1',
};
// 不带产品名前缀的键：没有改名，迁移不该碰它们（否则就是把人登出、把开着的标签清空）
const UNPREFIXED = {
  token: 'jwt-abc',
  theme: 'dark',
  openTerminals: JSON.stringify([{ machineId: 'workbox', sessionId: 'cc-1' }]),
  preferredMachine: 'workbox',
  'lastDir:workbox': '/work/demo',
  'sidebar-width': '260',
  mobileActiveSession: 'cc-1',
  'someone-elses:vibeanything:key': 'x',   // 旧名字不在开头的不是我们的键
};
const MIGRATED = {
  'hare:soundEnabled': 'on',
  'hare:pixelSeats': OLD_STATE['vibeanything:pixelSeats'],
  'hare:pixelMachine': 'workbox',
  'hare:pixelRosterOpen': '0',
  'hare:pixelLayout:workbox': LAYOUT,
  'hare:pixelLayoutSig:workbox': 'sig-abc',
  'hare:pixelLayout:gpubox1-dev': LAYOUT,
  'hare-docs-panel': OLD_STATE['va-docs-panel'],
  'hare-docs-list-collapsed': '1',
  'hare-docs-toc-open': '1',
};
const seed = (entries) => { for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v); };

beforeEach(() => localStorage.clear());
afterEach(() => { localStorage.clear(); document.body.innerHTML = ''; vi.resetModules(); });

describe('migrateRenamedKeys', () => {
  test('旧前缀的键全部搬到新前缀下并删掉旧键；不带前缀的键原样不动', () => {
    seed({ ...OLD_STATE, ...UNPREFIXED });
    expect(migrateRenamedKeys(localStorage)).toBe(Object.keys(OLD_STATE).length);
    expect(dump()).toEqual({ ...MIGRATED, ...UNPREFIXED });
  });

  test('只做一次：第二次没有可搬的，之后新版写的值不会被冲掉', () => {
    seed(OLD_STATE);
    migrateRenamedKeys(localStorage);
    localStorage.setItem('hare:soundEnabled', 'off');
    expect(migrateRenamedKeys(localStorage)).toBe(0);
    expect(localStorage.getItem('hare:soundEnabled')).toBe('off');
  });

  test('新键已经有值时不覆盖（新版写的更新），旧键照样删掉', () => {
    seed({ 'vibeanything:soundEnabled': 'on', 'hare:soundEnabled': 'off', 'va-docs-toc-open': '1' });
    expect(migrateRenamedKeys(localStorage)).toBe(1);
    expect(dump()).toEqual({ 'hare:soundEnabled': 'off', 'hare-docs-toc-open': '1' });
  });

  test('空的存储、没有旧键的存储：什么都不做', () => {
    expect(migrateRenamedKeys(localStorage)).toBe(0);
    seed(UNPREFIXED);
    expect(migrateRenamedKeys(localStorage)).toBe(0);
    expect(dump()).toEqual(UNPREFIXED);
  });
});

describe('入口', () => {
  test('桌面版与手机版入口的第一条 import 都是迁移 —— 排在后面的模块加载时读到的已经是新键', () => {
    const firstImport = (src) => src.split('\n').find((line) => /^\s*import\b/.test(line));
    expect(firstImport(read('src/main.jsx'))).toMatch(/^import '\.\/storage-migration-boot\.js'/);
    expect(firstImport(read('src/mobile/main.jsx'))).toMatch(/^import '\.\.\/storage-migration-boot\.js'/);
  });

  for (const [name, entry] of [['桌面版', '../src/main.jsx'], ['手机版', '../src/mobile/main.jsx']]) {
    test(`${name}：真入口跑起来之后，改名前的偏好已经在新键上，模块读得到；登录态原样`, async () => {
      // 不带 token：应用停在登录页，不连 relay
      const { token: _token, ...signedOut } = UNPREFIXED;
      seed({ ...OLD_STATE, ...signedOut });
      document.body.innerHTML = '<div id="root"></div>';
      // 入口先等当前语言的词条分块加载完才渲染（src/i18n/catalog.ts）
      await act(async () => { await import(entry); await vi.dynamicImportSettled(); });

      expect(document.getElementById('root').textContent).toContain('Hare');
      const after = dump();
      for (const [k, v] of Object.entries(MIGRATED)) expect(after[k], k).toBe(v);
      expect(Object.keys(after).filter((k) => /^(vibeanything:|va-docs-)/.test(k))).toEqual([]);
      for (const [k, v] of Object.entries(signedOut)) expect(after[k], k).toBe(v);
      // 提示音开关由真的 sound.js 读（它只认新键）
      const { isSoundEnabled } = await import('../src/sound.js');
      expect(isSoundEnabled()).toBe(true);
    });
  }
});
