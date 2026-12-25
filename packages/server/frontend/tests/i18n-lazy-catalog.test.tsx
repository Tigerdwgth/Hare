// 词条按语言懒加载（src/i18n/catalog.ts）：首屏只下载当前语言，换语言时先拉新语言的分块再切。
// 每条用例都 vi.resetModules() 拿一份全新的 i18n 模块（setup-jsdom 预载的那份不算），
// 分块由 vitest 的模块加载器真实加载。
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Profile } from '../src/profile';
import { startProfileRelay } from './support/real-profile-relay.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type I18n = typeof import('../src/i18n');
let i18n: I18n;
beforeEach(async () => {
  vi.resetModules();
  i18n = await import('../src/i18n');
});

describe('懒加载的词条', () => {
  test('没有模块在加载时就取词（那时当前语言的词条还没到）', async () => {
    expect(() => i18n.t('common.cancel')).toThrow(/before loadCatalog/);
    const modules = import.meta.glob(['../src/**/*.{js,jsx,ts,tsx}', '!../src/**/main.jsx', '!../src/i18n/locales/**']);
    const failed: string[] = [];
    for (const [file, load] of Object.entries(modules)) {
      try { await load(); } catch (error) { failed.push(`${file}: ${(error as Error).message}`); }
    }
    expect(Object.keys(modules).length).toBeGreaterThan(100);
    expect(failed).toEqual([]);
  });

  test('换到还没加载的语言：加载完才切，期间界面保持原语言；之后排队的改动按顺序生效', async () => {
    await i18n.loadCatalog('zh-CN');
    i18n.chooseLocale('zh-CN');
    expect(i18n.hasCatalog('en')).toBe(false);
    const seen: string[] = [];
    i18n.subscribeLocale(() => seen.push(`${i18n.getLocale()}:${i18n.t('common.cancel')}`));

    i18n.chooseLocale('en');
    i18n.markLocalePushed();
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(i18n.t('common.cancel')).toBe('取消');
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(i18n.getLocaleState()).toEqual({ locale: 'en', source: 'account', pendingPush: false }));
    expect(i18n.t('common.cancel')).toBe('Cancel');
    expect(document.documentElement.lang).toBe('en');
    // 每次通知时界面拿到的都是已经加载好的词条，从没出现键名
    expect(seen.every(entry => !entry.includes('common.cancel'))).toBe(true);
  });

  // 其余测试文件由 setup-jsdom 预载了两种语言，固定去查中文的代码在那里看不出错
  test('只加载了英文：服务端报错照样翻译，像素办公室照样生成楼层（内置房间名仍以中文进数据）', async () => {
    await i18n.loadCatalog('en');
    i18n.chooseLocale('en');
    expect(i18n.hasCatalog('zh-CN')).toBe(false);
    const { describeServerMessage } = await import('../src/i18n/server-errors');
    expect(describeServerMessage({ code: 'reserved_session_name', params: { prefix: 'cc-' }, error: '原文' })).toMatch(/^Names starting with "cc-" are reserved/);
    expect(describeServerMessage({ code: 'some_future_code', error: '原文' })).toBe('原文');

    const { buildTownSpec, buildFloorPlan, townPlaceText, DATA_NAMES } = await import('../src/pixel-office/layout/townLayout');
    const { default: zhPixel } = await import('../src/i18n/locales/zh-CN/pixel');
    expect(DATA_NAMES).toEqual({ uncategorized: zhPixel.roomUncategorized, empty: zhPixel.roomEmpty, merged: zhPixel.roomMerged.other });
    const folders = { workbox: Array.from({ length: 40 }, (_, i) => ({ id: `f${i}`, name: `folder-${i}` })) };
    const [spec] = buildTownSpec([], [{ machineId: 'workbox' }], folders);
    const { plan } = buildFloorPlan(spec, { width: 1200, height: 800 });
    expect(plan.rooms.some(room => /^其他 \d+ 个分类$/.test(room.label))).toBe(true);
    const [empty] = buildTownSpec([], [{ machineId: 'workbox' }]);
    expect(empty.rooms.map(room => room.label)).toEqual(['未归类']);
    expect(townPlaceText({ key: empty.rooms[0].key, houseKey: 'workbox', label: '未归类' } as Parameters<typeof townPlaceText>[0], 'en').label).not.toBe('未归类');
    expect(i18n.hasCatalog('zh-CN')).toBe(false);
  });

  test('连续切换以最后一次为准', async () => {
    await i18n.loadCatalog('zh-CN');
    i18n.chooseLocale('zh-CN');
    i18n.chooseLocale('en');
    i18n.chooseLocale('zh-CN');
    await vi.dynamicImportSettled();
    await vi.waitFor(() => expect(i18n.hasCatalog('en')).toBe(true));
    await Promise.resolve();
    expect(i18n.getLocale()).toBe('zh-CN');
    expect(i18n.t('common.cancel')).toBe('取消');
  });
});

// 设置里切到还没加载的语言：写账号（真 relay）可能比下载词条先回来，新资料到时本机还是旧语言。
// 这时对账（AccountLanguageSync）看到账号里是新语言，排在切换之后再「用账号的」：最后两边都是新语言，账号只写一次。
describe('设置里换语言，词条比写账号慢', () => {
  let relay: Awaited<ReturnType<typeof startProfileRelay>>;
  const writes: unknown[] = [];
  let releaseEnglish = () => {};
  beforeAll(async () => { relay = await startProfileRelay({ users: ['alice'], password: 'secret123' }); });
  afterAll(() => relay?.close());

  test('账号里留下的是新语言，只写了一次；词条到了界面才切过去', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
      if (init.method === 'PATCH') writes.push(JSON.parse(init.body || 'null'));
      return relay.pageFetch(url, init);
    }) as unknown as typeof fetch;
    // 英文词条的分块在用例放行之前一直「在路上」（真模块，只是晚一点交出去）
    const gate = new Promise<void>(resolve => { releaseEnglish = resolve; });
    vi.doMock('../src/i18n/locales/en/index.ts', async (load) => { await gate; return load(); });
    try {
      await i18n.loadCatalog('zh-CN');
      i18n.applyAccountLocale('zh-CN');
      const token = await relay.tokenOf('alice');
      await relay.request('PATCH', '/api/profile', { token, body: JSON.stringify({ language: 'zh-CN' }) });
      const initial = (await relay.request('GET', '/api/me', { token })).body as Profile;
      const { LanguageSetting } = await import('../src/LanguagePicker');
      const { AccountLanguageSync } = await import('../src/account-language-sync');
      function Settings() {
        const [profile, setProfile] = useState<Profile>(initial);
        return <><AccountLanguageSync token={token} profile={profile} onProfileSaved={setProfile} /><LanguageSetting token={token} profile={profile} onProfileSaved={setProfile} /></>;
      }
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      await act(async () => { root.render(<Settings />); });

      await act(async () => { host.querySelector<HTMLButtonElement>('[data-locale="en"]')!.click(); });
      // 账号已经写好，词条还没到：界面仍是中文
      await vi.waitFor(() => expect(writes).toEqual([{ language: 'en' }]));
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      expect(i18n.getLocale()).toBe('zh-CN');

      releaseEnglish();
      await vi.waitFor(() => expect(i18n.getLocaleState()).toEqual({ locale: 'en', source: 'account', pendingPush: false }));
      await act(async () => { await new Promise(r => setTimeout(r, 50)); });
      expect((await relay.request('GET', '/api/me', { token })).body?.language).toBe('en');
      expect(writes).toEqual([{ language: 'en' }]);
      expect(host.querySelector('[data-locale="en"]')!.getAttribute('aria-checked')).toBe('true');
      await act(async () => { root.unmount(); });
      host.remove();
    } finally {
      releaseEnglish();
      vi.doUnmock('../src/i18n/locales/en/index.ts');
      globalThis.fetch = origFetch;
    }
  });
});
