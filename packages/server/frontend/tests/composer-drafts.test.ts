// 没发出去的字在刷新之后还在：每个会话一份，跟着改名走，关标签、发出、退出登录、换人之后没有。真草稿 + 浏览器存储。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { newAttachment, withUploadResult, type ComposerAttachment } from '../src/composer-attachments';
import { draftOf } from '../src/composer-draft';
import { clearStoredDrafts, createDraftStore } from '../src/composer-drafts';

const DAY = 24 * 60 * 60 * 1000;
const page = (path: string) => history.replaceState(null, '', path);
/** 刷新：新的 store 只看得到浏览器存着的 */
const reload = (session = 'build') => draftOf(createDraftStore(), 'workbox', session).text;
const uploading = (name: string): ComposerAttachment => newAttachment(new File(['x'], name), name);
const uploaded = (path: string) => withUploadResult(uploading('x'), { ok: true, path });

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); localStorage.setItem('signInId', 'alice-1'); });
afterEach(() => { page('/'); vi.useRealTimers(); });

describe.each([['桌面', '/', () => sessionStorage, () => localStorage], ['手机', '/m', () => localStorage, () => sessionStorage]])('%s', (_name, path, own, other) => {
  beforeEach(() => page(path));
  const stored = (from: Storage) => Object.keys(from).filter(key => key.includes('draft'));

  test('刷新后还在；存在自己那一处，发出（清空）之后不留', () => {
    const draft = draftOf(createDraftStore(), 'workbox', 'build');
    draft.text = '写到一半';
    expect([reload(), reload('other'), stored(own()).length, stored(other())]).toEqual(['写到一半', '', 1, []]);
    draft.text = '';
    expect(reload()).toBe('');
    expect(JSON.stringify(own())).not.toContain('写到一半');
  });

  test('改名后在新名字下；刷新后还没打开过的会话改名也一样，新名字已有的字不被空的顶掉', () => {
    const store = createDraftStore();
    const draft = draftOf(store, 'workbox', 'build');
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
    draftOf(store, 'workbox', 'build').text = '不要了';
    store.drop('workbox', 'build');
    expect(reload()).toBe('');
  });

  test('换了人登录读不到；退出登录全部删掉，别的不动', () => {
    draftOf(createDraftStore(), 'workbox', 'build').text = '小声说';
    localStorage.setItem('signInId', 'bob-1');
    expect(reload()).toBe('');
    draftOf(createDraftStore(), 'workbox', 'build').text = 'bob';
    expect(JSON.stringify(own())).not.toContain('小声说');
    clearStoredDrafts();
    expect([stored(own()), localStorage.getItem('signInId')]).toEqual([[], 'bob-1']);
  });

  test('发出去还没得到确认的、等着放回的行也在，刷新后排在没发的字前面；确认了就没了', () => {
    const draft = draftOf(createDraftStore(), 'workbox', 'build');
    draft.unconfirmed.push(...['第一句', '', '第二句'].map(text => ({ text, attachments: [] })));
    draft.text = '还没发';
    const again = draftOf(createDraftStore(), 'workbox', 'build');
    expect([again.text, again.doubtful]).toEqual(['第一句\n第二句\n还没发', true]);
    draft.returned.push(draft.unconfirmed.shift()!);
    draft.unconfirmed.length = 0;
    draft.save();
    expect(reload()).toBe('第一句\n还没发');
    draft.returned.length = 0;
    draft.text = '';
    expect([reload(), draftOf(createDraftStore(), 'workbox', 'build').doubtful]).toEqual(['', false]);
    expect(JSON.stringify(own())).not.toContain('第一句');
  });

  test('附件传到开发机的那一刻起，刷新后是它的路径，排在字前面，和发出去的一样；没传完的、移除了的不在', () => {
    const draft = draftOf(createDraftStore(), 'workbox', 'build');
    draft.text = '看图';
    draft.attachments = [uploading('c.png')];
    expect(reload()).toBe('看图');
    draft.attachments = [uploaded('/up/a b.png'), ...draft.attachments];
    expect([reload(), draft.text]).toEqual(["'/up/a b.png' 看图", '看图']);
    draft.text = '';
    expect(reload()).toBe("'/up/a b.png'");
    draft.attachments = [];
    expect(JSON.stringify(own())).not.toContain('/up/a b.png');
  });

  test('只有附件的一行没得到确认，刷新后也放回来', () => {
    const draft = draftOf(createDraftStore(), 'workbox', 'build');
    draft.unconfirmed.push({ text: '', attachments: [uploaded('/up/a.png')] });
    draft.returned.push({ text: '第一句', attachments: [uploaded('/up/b.png')] });
    draft.save();
    const again = draftOf(createDraftStore(), 'workbox', 'build');
    expect([again.text, again.doubtful]).toEqual(['/up/b.png 第一句\n/up/a.png', true]);
  });

  test('关了标签、退出登录、换了人之后才等到结局：不把字又存回去', () => {
    const store = createDraftStore();
    const closed = draftOf(store, 'workbox', 'closed'), open = draftOf(store, 'workbox', 'build');
    closed.text = open.text = '还没发';
    store.drop('workbox', 'closed');
    closed.save();
    expect(reload('closed')).toBe('');
    clearStoredDrafts();
    localStorage.setItem('signInId', 'bob-1');
    open.save();
    expect(stored(own())).toEqual([]);
  });

  test('太长、存满了都照样能打字，也不留一份过时的', () => {
    const draft = draftOf(createDraftStore(), 'workbox', 'build');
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

  test('存满了时会话改了个更长的名字：草稿照样跟着走，不报错', () => {
    const store = createDraftStore();
    draftOf(store, 'workbox', 'build').text = '短的';
    for (let n = 0, size = 4 * 1024 * 1024; size >= 1; n++) {
      try { own().setItem('filler' + n, 'x'.repeat(size)); } catch { size = Math.floor(size / 2); }
    }
    store.rename('workbox', 'build', 'a much longer name for the same session');
    expect(draftOf(store, 'workbox', 'a much longer name for the same session').text).toBe('短的');
  });
});

test('手机上的一天后作废，桌面的跟着标签页', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const [path, left] of [['/m', ''], ['/', '昨天的']]) {
    page(path);
    draftOf(createDraftStore(), 'workbox', 'build').text = '昨天的';
    vi.setSystemTime(Date.now() + DAY - 1000);
    expect(reload()).toBe('昨天的');
    vi.setSystemTime(Date.now() + 2000);
    expect(reload()).toBe(left);
    expect((path === '/m' ? localStorage : sessionStorage).getItem('hare:drafts')!.includes('昨天的')).toBe(left !== '');
  }
});

test('手机上两页共用一份：各写各的会话；没动过的字跟着另一页变，自己动过的不变', () => {
  page('/m');
  const first = createDraftStore(), second = createDraftStore();
  draftOf(first, 'workbox', 'build').text = '没发的';
  draftOf(second, 'workbox', 'docs').text = '另一个会话';
  expect([reload(), reload('docs')]).toEqual(['没发的', '另一个会话']);

  const same = draftOf(second, 'workbox', 'build');
  expect([same.text, same.reread()]).toEqual(['没发的', false]);
  draftOf(first, 'workbox', 'build').text = '';   // 发出去了
  expect([same.reread(), same.text]).toEqual([true, '']);
  draftOf(first, 'workbox', 'build').text = '下一句';   // 那边在打的字不跑到这边的空框里来
  expect([same.reread(), same.text]).toEqual([false, '']);
  same.text = '这边自己打的';
  draftOf(first, 'workbox', 'build').text = '';
  expect([same.reread(), same.text]).toEqual([false, '这边自己打的']);
});

test('手机上取回来的字旁边又挂了附件：算自己动过的，另一页变了也不跟，路径不在框里再出现一遍', () => {
  page('/m');
  const first = draftOf(createDraftStore(), 'workbox', 'build');
  first.text = '没发的';
  const same = draftOf(createDraftStore(), 'workbox', 'build');
  same.attachments = [uploaded('/up/a.png')];
  expect([same.reread(), same.text]).toEqual([false, '没发的']);
  first.text = '';
  expect([same.reread(), same.text]).toEqual([false, '没发的']);
});
