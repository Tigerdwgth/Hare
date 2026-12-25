// i18n 核心（src/i18n/）：两种语言的词条一致、取词与插值、单复数、格式化、当前语言的来源与记忆。
// 类型层面的约束（缺键 / 多键 / 漏参数）由 `npm run typecheck` 把关，本文件里的 @ts-expect-error 就是那几条约束的反例：
// 约束一旦失效，那一行不再报错，typecheck 会以「Unused '@ts-expect-error'」失败。
import { describe, test, expect, afterEach } from 'vitest';
import {
  t, translate, LOCALES, LOCALE_STORAGE_KEY, guessLocale, getLocale, getLocaleState, chooseLocale, applyAccountLocale,
  markLocalePushed, bootLocale, subscribeLocale, formatRelativeTime, formatDuration, formatBytes, formatList,
  formatDateTime, formatClock, formatNumber,
} from '../src/i18n';
import { placeholdersOf, lookup, type MessageKey } from '../src/i18n/catalog';
import { CATALOGS } from './support/catalogs';
import { describeServerMessage, knowsServerCode } from '../src/i18n/server-errors';
import { resolveAccountLocale } from '../src/i18n/account';
import type { Entry } from '../src/i18n/types';
import zhActions from '../src/i18n/locales/zh-CN/composerActions';
import enActions from '../src/i18n/locales/en/composerActions';
import zhPage from '../src/i18n/locales/zh-CN/projectPage';
import enPage from '../src/i18n/locales/en/projectPage';

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const MIN = 60_000;

/** 换掉 window.localStorage，返回还原函数 */
function replaceStorage(value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => value });
  return () => { if (original) Object.defineProperty(window, 'localStorage', original); };
}

function setLanguages(languages: string[]): void {
  Object.defineProperty(window.navigator, 'languages', { value: languages, configurable: true });
}

afterEach(() => {
  // 回到 setup-jsdom.js 设定的测试默认：这台设备选过简体中文、浏览器语言是中文
  setLanguages(['zh-CN', 'zh']);
  localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
  bootLocale();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe('两种语言的词条一致（类型层面之外的运行时核对）', () => {
  // composerActions 与 projectPage 不在语言分块里（只有命令面板、项目页用），一样要两边一致
  const zh = { ...CATALOGS['zh-CN'], composerActions: zhActions, projectPage: zhPage } as Record<string, Record<string, Entry>>;
  const en = { ...CATALOGS.en, composerActions: enActions, projectPage: enPage } as Record<string, Record<string, Entry>>;

  test('功能域与键集合完全一样', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    for (const domain of Object.keys(zh)) {
      expect(Object.keys(en[domain]).sort(), domain).toEqual(Object.keys(zh[domain]).sort());
    }
  });

  test('每个键两种语言要的参数一样，带数量的两边都带数量，没有空文案', () => {
    for (const domain of Object.keys(zh)) {
      for (const key of Object.keys(zh[domain])) {
        const a = zh[domain][key];
        const b = en[domain][key];
        const id = `${domain}.${key}`;
        expect(typeof b, id).toBe(typeof a);
        expect(placeholdersOf(b), id).toEqual(placeholdersOf(a));
        for (const text of typeof b === 'string' ? [a as string, b] : [...Object.values(a), ...Object.values(b)]) {
          expect(String(text).trim().length, id).toBeGreaterThan(0);
        }
      }
    }
  });

  test('英文词条里没有汉字（漏翻的会在这里露出来）', () => {
    const han = /[一-鿿]/;
    // 例外：给第一次打开的人看的标题两种语言都写（还不知道他读哪种）；
    // 手机键盘条「继续」键的说明要写出它真正发进终端的那两个字（发给 agent 的指令本身不随界面语言变）
    const bilingual = new Set(['language.chooseTitle', 'mobile.resumeTitle']);
    for (const [domain, entries] of Object.entries(en)) {
      for (const [key, entry] of Object.entries(entries)) {
        if (bilingual.has(`${domain}.${key}`)) continue;
        const texts = typeof entry === 'string' ? [entry] : Object.values(entry);
        for (const text of texts) expect(han.test(String(text)), `${domain}.${key}: ${text}`).toBe(false);
      }
    }
  });
});

describe('取词', () => {
  test('按当前语言取词，插值', () => {
    expect(t('common.cancel')).toBe('取消');
    expect(t('auth.userCreated', { username: 'alice' })).toBe('用户 "alice" 创建成功');
    chooseLocale('en');
    expect(t('common.cancel')).toBe('Cancel');
    expect(t('auth.userCreated', { username: 'alice' })).toBe('User "alice" created');
  });

  test('单复数按 Intl.PluralRules：英文 1 / 2 不同，中文只有一种', () => {
    expect(translate('en', 'time.minutesAgo', { count: 1 })).toBe('1 minute ago');
    expect(translate('en', 'time.minutesAgo', { count: 2 })).toBe('2 minutes ago');
    expect(translate('en', 'time.minutesAgo', { count: 0 })).toBe('0 minutes ago');
    expect(translate('zh-CN', 'time.minutesAgo', { count: 1 })).toBe('1 分钟前');
    expect(translate('zh-CN', 'time.minutesAgo', { count: 2 })).toBe('2 分钟前');
  });

  test('漏传的参数原样留着占位符，一眼看得出漏了什么；不存在的键返回键本身', () => {
    expect(translate('en', 'auth.userCreated', {})).toBe('User "{username}" created');
    expect(translate('en', 'nope.missing')).toBe('nope.missing');
    expect(lookup('en', 'common')).toBeUndefined();
  });

  test('类型约束：不存在的键、漏参数、参数名写错、给无参数的键传参数、count 不是数字，都过不了类型检查', () => {
    const typos = () => {
      // @ts-expect-error 不存在的键
      t('common.cancle');
      // @ts-expect-error 带占位符的键必须传参数
      t('auth.userCreated');
      // @ts-expect-error 参数名写错
      t('auth.userCreated', { user: 'alice' });
      // @ts-expect-error 没有占位符的键不收参数
      t('common.cancel', { x: 1 });
      // @ts-expect-error 带数量的键 count 必须是数字
      t('time.minutesAgo', { count: '3' });
    };
    expect(typeof typos).toBe('function');
    const key: MessageKey = 'settings.title';
    expect(t(key as 'settings.title')).toBe('设置');
  });
});

describe('格式化', () => {
  test('相对时间：中文保持「3 分钟前」原样，英文带单复数；短格式两种语言都是 5m / 3h / 2d', () => {
    expect(formatRelativeTime(NOW - 10_000, { now: NOW, locale: 'zh-CN' })).toBe('刚刚');
    expect(formatRelativeTime(NOW - 3 * MIN, { now: NOW, locale: 'zh-CN' })).toBe('3 分钟前');
    expect(formatRelativeTime(NOW - 2 * 60 * MIN, { now: NOW, locale: 'zh-CN' })).toBe('2 小时前');
    expect(formatRelativeTime(NOW - 10_000, { now: NOW, locale: 'en' })).toBe('just now');
    expect(formatRelativeTime(NOW - 1 * MIN, { now: NOW, locale: 'en' })).toBe('1 minute ago');
    expect(formatRelativeTime(NOW - 5 * 24 * 60 * MIN, { now: NOW, locale: 'en' })).toBe('5 days ago');
    expect(formatRelativeTime(NOW - 5 * MIN, { now: NOW, locale: 'en', style: 'short' })).toBe('5m');
    expect(formatRelativeTime(NOW - 10_000, { now: NOW, locale: 'en', style: 'short' })).toBe('now');
    expect(formatRelativeTime(NOW - 10_000, { now: NOW, locale: 'zh-CN', style: 'short' })).toBe('刚刚');
    // 未来的时间戳（时钟偏差）按刚刚算，不出现负数
    expect(formatRelativeTime(NOW + 5 * MIN, { now: NOW, locale: 'en' })).toBe('just now');
  });

  test('默认取当前界面语言', () => {
    expect(formatRelativeTime(NOW - 3 * MIN, { now: NOW })).toBe('3 分钟前');
    chooseLocale('en');
    expect(formatRelativeTime(NOW - 3 * MIN, { now: NOW })).toBe('3 minutes ago');
  });

  test('时长、大小、数字、列表、日期', () => {
    expect(formatDuration(5 * MIN, { locale: 'zh-CN' })).toBe('5 分钟');
    expect(formatDuration(3 * 60 * MIN, { locale: 'en' })).toBe('3 hr');
    expect(formatDuration(24 * 60 * MIN, { locale: 'en' })).toBe('1 day');
    expect(formatDuration(30_000, { locale: 'en', withSeconds: true })).toBe('30 s');
    expect(formatBytes(512, 'en')).toBe('512 B');
    expect(formatBytes(1536, 'en')).toBe('1.5 KB');
    expect(formatBytes(1000 * 1024, 'zh-CN')).toBe('1000 KB');
    expect(formatBytes(3.25 * 1024 * 1024, 'en')).toBe('3.3 MB');
    expect(formatNumber(1234567, {}, 'en')).toBe('1,234,567');
    expect(formatList(['alice', 'bob', 'kai'], 'conjunction', 'en')).toBe('alice, bob, and kai');
    expect(formatList(['alice', 'bob', 'kai'], 'conjunction', 'zh-CN')).toBe('alice、bob和kai');
    const at = new Date(2026, 10, 30, 9, 5, 7);
    expect(formatClock(at)).toBe('09:05');
    expect(formatClock(at, { seconds: true })).toBe('09:05:07');
    expect(formatDateTime(at, { month: 'short', day: 'numeric' }, 'en')).toBe('Nov 30');
    expect(formatDateTime(at, { month: 'short', day: 'numeric' }, 'zh-CN')).toBe('11月30日');
  });
});

describe('当前语言：来源、记忆、通知', () => {
  test('按浏览器语言猜：先出现的中文 / 英文为准，都没有用英文', () => {
    expect(guessLocale(['zh-TW', 'en'])).toBe('zh-CN');
    expect(guessLocale(['en-GB', 'zh-CN'])).toBe('en');
    expect(guessLocale(['fr-FR', 'de'])).toBe('en');
    expect(guessLocale(['fr-FR', 'zh'])).toBe('zh-CN');
    expect(guessLocale([])).toBe('en');
  });

  test('第一次打开（存储里没有）= 还没选过，按浏览器语言猜；选了之后记住，<html lang> 跟着变', () => {
    localStorage.removeItem(LOCALE_STORAGE_KEY);
    setLanguages(['en-US']);
    expect(bootLocale()).toEqual({ locale: 'en', source: 'guess', pendingPush: false });
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY), '猜出来的不写进存储').toBeNull();

    chooseLocale('zh-CN');
    expect(getLocaleState()).toEqual({ locale: 'zh-CN', source: 'device', pendingPush: true });
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');

    // 再打开一次：记住的选择生效，不再算「没选过」
    expect(bootLocale()).toEqual({ locale: 'zh-CN', source: 'device', pendingPush: false });
  });

  test('存储里的值不认识时当没选过', () => {
    localStorage.setItem(LOCALE_STORAGE_KEY, 'klingon');
    setLanguages(['zh-CN']);
    expect(bootLocale()).toEqual({ locale: 'zh-CN', source: 'guess', pendingPush: false });
  });

  test('localStorage 不可用（读写都抛错）：不崩，照常猜、照常切换，只是记不住', () => {
    const throwing = {
      getItem() { throw new Error('SecurityError'); },
      setItem() { throw new Error('QuotaExceededError'); },
      removeItem() { throw new Error('SecurityError'); },
    };
    const restore = replaceStorage(throwing);
    try {
      setLanguages(['en']);
      expect(bootLocale()).toEqual({ locale: 'en', source: 'guess', pendingPush: false });
      chooseLocale('zh-CN');
      expect(getLocale()).toBe('zh-CN');
      expect(t('common.close')).toBe('关闭');
    } finally {
      restore();
    }
  });

  test('访问 localStorage 本身就抛错（某些浏览器的隐私模式）：同样不崩', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => { throw new Error('SecurityError'); } });
    try {
      setLanguages(['en']);
      expect(bootLocale().locale).toBe('en');
      chooseLocale('en');
      expect(getLocale()).toBe('en');
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
    }
  });

  test('订阅者在语言变化时收到通知，状态没变时不通知', () => {
    let calls = 0;
    const off = subscribeLocale(() => { calls += 1; });
    chooseLocale('en');
    chooseLocale('en');   // 状态没变（同语言、同来源、同样待写入）：不再通知
    expect(calls).toBe(1);
    chooseLocale('zh-CN');
    expect(calls).toBe(2);
    off();
    chooseLocale('en');
    expect(calls, '退订之后不再通知').toBe(2);
  });

  test('另一个标签页换了语言（storage 事件）：这里跟着换', () => {
    chooseLocale('zh-CN');
    window.dispatchEvent(new StorageEvent('storage', { key: LOCALE_STORAGE_KEY, newValue: 'en' }));
    expect(getLocale()).toBe('en');
    window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: 'light' }));
    expect(getLocale()).toBe('en');
  });

  test('账号里的偏好：applyAccountLocale 记到设备上；markLocalePushed 清掉待写入', () => {
    chooseLocale('en');
    markLocalePushed();
    expect(getLocaleState()).toEqual({ locale: 'en', source: 'account', pendingPush: false });
    applyAccountLocale('zh-CN');
    expect(getLocaleState()).toEqual({ locale: 'zh-CN', source: 'account', pendingPush: false });
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  });
});

describe('账号与设备谁说了算（resolveAccountLocale）', () => {
  const state = (locale: 'zh-CN' | 'en', source: 'account' | 'device' | 'guess', pendingPush = false) => ({ locale, source, pendingPush });

  test('账号里有：用账号的（除非这次打开后在登录前明确选过）', () => {
    expect(resolveAccountLocale('en', state('zh-CN', 'device'))).toEqual({ apply: 'en', ask: false });
    expect(resolveAccountLocale('en', state('zh-CN', 'guess'))).toEqual({ apply: 'en', ask: false });
    expect(resolveAccountLocale('en', state('zh-CN', 'device', true))).toEqual({ push: 'zh-CN', ask: false });
    expect(resolveAccountLocale('en', state('en', 'account'))).toEqual({ ask: false });
  });

  test('账号里没有：设备上选过就回填，都没有就问', () => {
    expect(resolveAccountLocale(null, state('en', 'device'))).toEqual({ push: 'en', ask: false });
    expect(resolveAccountLocale(null, state('en', 'guess'))).toEqual({ ask: true });
    expect(resolveAccountLocale('fr', state('en', 'guess')), '不认识的值当没存过').toEqual({ ask: true });
  });

  test('旧 relay（资料里没有 language 字段）：不往上写，只按设备来', () => {
    expect(resolveAccountLocale(undefined, state('en', 'device', true))).toEqual({ ask: false });
    expect(resolveAccountLocale(undefined, state('en', 'guess'))).toEqual({ ask: true });
  });
});

describe('服务端文字（code → 词条，不认识的显示原文）', () => {
  test('认识的 code 按当前语言渲染，带参数', () => {
    const msg = { type: 'folder_error', code: 'too_many_folders', params: { max: 200 }, error: '文件夹太多了（上限 200 个），先删掉一些再建' };
    expect(describeServerMessage(msg)).toBe('文件夹太多了（上限 200 个），先删掉一些再建');
    chooseLocale('en');
    expect(describeServerMessage(msg)).toBe('Too many folders (limit 200). Delete some first');
    expect(describeServerMessage({ code: 'machine_unavailable', error: 'Machine unavailable' })).toBe('Dev machine offline');
  });

  test('不认识的 code、没有 code、code 不是字符串：显示服务端原文；什么都没有用调用方的兜底', () => {
    chooseLocale('en');
    expect(describeServerMessage({ code: 'brand_new_code', error: '新版本服务端的新错误' })).toBe('新版本服务端的新错误');
    expect(describeServerMessage({ error: '无权访问该会话' })).toBe('无权访问该会话');
    expect(describeServerMessage({ code: 42, message: 'raw message' })).toBe('raw message');
    expect(describeServerMessage({ code: '__proto__', reason: 'r' })).toBe('r');
    expect(describeServerMessage({}, 'fallback')).toBe('fallback');
    expect(describeServerMessage(null, 'fallback')).toBe('fallback');
    expect(knowsServerCode('constructor')).toBe(false);
  });

  test('LOCALES 两种', () => {
    expect([...LOCALES]).toEqual(['zh-CN', 'en']);
  });
});
