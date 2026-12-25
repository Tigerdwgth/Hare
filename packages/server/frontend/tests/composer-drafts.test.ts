// 没发出去的字在刷新之后还在：每个会话一份，跟着改名走，关标签、发出、退出登录、换人之后没有。真 createDraftStore + 浏览器存储。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clearStoredDrafts, createDraftStore } from '../src/composer-drafts';

const DAY = 24 * 60 * 60 * 1000;
const page = (path: string) => history.replaceState(null, '', path);
/** 刷新：新的 store 只看得到浏览器存着的 */
const reload = (session = 'build') => createDraftStore().of('workbox', session).text;

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('signInId', 'alice-1'); });
afterEach(() => { page('/'); vi.useRealTimers(); });

describe.each([['桌面', '/', () => sessionStorage, () => localStorage], ['手机', '/m', () => localStorage, () => sessionStorage]])('%s', (_name, path, own, other) => {
  beforeEach(() => page(path));
  const stored = (from: Storage) => Object.keys(from).filter(key => key.includes('draft'));

  test('刷新后还在；存在自己那一处，发出（清空）之后不留', () => {
    const draft = createDraftStore().of('workbox', 'build');
    draft.text = '写到一半';
    expect([reload(), reload('other'), stored(own()).length, stored(other())]).toEqual(['写到一半', '', 1, []]);
    draft.text = '';
    expect(reload()).toBe('');
    expect(JSON.stringify(own())).not.toContain('写到一半');
  });

  test('改名后在新名字下；刷新后还没打开过的会话改名也一样，新名字已有的字不被空的顶掉', () => {
    const store = createDraftStore();
    const draft = store.of('workbox', 'build');
    draft.text = '一';
    store.rename('workbox', 'build', 'release');
    draft.text = '一二';   // 改名消息到面板重建之间敲的
    expect([reload('build'), reload('release')]).toEqual(['', '一二']);
    createDraftStore().rename('workbox', 'release', 'final');
    expect([reload('release'), reload('final')]).toEqual(['', '一二']);
    createDraftStore().rename('workbox', 'nothing', 'final');
    expect(reload('final')).toBe('一二');
  });

  test('关掉标签就没了', () => {
    const store = createDraftStore();
    store.of('workbox', 'build').text = '不要了';
    store.drop('workbox', 'build');
    expect(reload()).toBe('');
  });

  test('换了人登录读不到；退出登录全部删掉，别的不动', () => {
    createDraftStore().of('workbox', 'build').text = '小声说';
    localStorage.setItem('signInId', 'bob-1');
    expect(reload()).toBe('');
    createDraftStore().of('workbox', 'build').text = 'bob';
    expect(JSON.stringify(own())).not.toContain('小声说');
    clearStoredDrafts();
    expect([stored(own()), localStorage.getItem('signInId')]).toEqual([[], 'bob-1']);
  });

  test('太长、存满了都照样能打字，也不留一份过时的', () => {
    const draft = createDraftStore().of('workbox', 'build');
    draft.text = '短的';
    draft.text = 'x'.repeat(50 * 1024 + 1);
    expect([draft.text.length, reload()]).toEqual([50 * 1024 + 1, '']);
    draft.text = '短的';
    // Fill it for real, down to the last free characters
    for (let n = 0, size = 4 * 1024 * 1024; size >= 1; n++) {
      try { own().setItem('filler' + n, 'x'.repeat(size)); } catch { size = Math.floor(size / 2); }
    }
    draft.text = '再长一点'.repeat(20);
    expect([draft.text.length, reload()]).toEqual([80, '']);
  });
});

test('手机上的一天后作废，桌面的跟着标签页', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const [path, left] of [['/m', ''], ['/', '昨天的']]) {
    page(path);
    createDraftStore().of('workbox', 'build').text = '昨天的';
    vi.setSystemTime(Date.now() + DAY - 1000);
    expect(reload()).toBe('昨天的');
    vi.setSystemTime(Date.now() + 2000);
    expect(reload()).toBe(left);
    expect((path === '/m' ? localStorage : sessionStorage).getItem('hare:drafts')!.includes('昨天的')).toBe(left !== '');
  }
});
