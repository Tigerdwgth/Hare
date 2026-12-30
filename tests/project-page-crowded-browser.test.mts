// tests/project-page-crowded-browser.test.mts — the project page (docs/project-page.md) with the amounts of a real account:
// 48 sessions of which most are long finished, a nested folder, sessions in
// no folder. Real Chrome on desktop and phone, real relay; the machines are connections with their own tokens.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import { assignSession, createFolder, updatePanel } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver } from './helpers/project-page.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
const DAY = 86_400_000, HOUR = 3_600_000, NOW = Date.now();
const { S } = taskRelay;

describe('a project page with everything on it', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>, site: string, mobile: string;

  before(async () => {
    h = await taskRelay.startRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
    cleanup.defer(() => h.stop());
    site = createFolder('alice', '官网改版')!.id;
    mobile = createFolder('alice', '移动端', site)!.id;
    createFolder('alice', '记账小程序');
    for (const text of ['定价页文案改成乙版', '把页脚的字号调大一档', '定价页插图']) updatePanel('alice', site, { collection: 'todos', action: 'add', text });
    updatePanel('alice', site, { collection: 'documents', action: 'add', kind: 'web', url: 'https://example.com/outline', name: '改版大纲' });
    await serveFrontend(h.server, h.dataDir);
    const busy = [
      S('统筹', { cwd: '/w/site', mtime: NOW, phase: 'waiting' }), S('设计', { cwd: '/w/site', mtime: NOW - HOUR }), S('文案核对', { cwd: '/w/site', mtime: NOW, phase: 'running' }),
      S('导航调整', { cwd: '/w/site', mtime: NOW, phase: 'waiting' }), S('链接检查', { cwd: '/w/site', mtime: NOW, phase: 'running' }),
    ];
    const idle = Array.from({ length: 38 }, (_, i) => S(`老会话 ${i + 1}`, { cwd: '/w/site', mtime: NOW - (4 + i) * DAY }));
    const second = [S('前端', { cwd: '/w/web', mtime: NOW, phase: 'running' }), ...['移动端导航', '移动端样式', '查资料', '记账'].map(id => S(id, { cwd: '/w/misc', mtime: NOW - 2 * HOUR }))];
    const workbox = await h.machine('workbox', [...busy, ...idle]);
    await h.machine('laptop-a', second);
    for (const s of [...busy, ...idle]) h.owners.setOwner('workbox', s.sessionId, 'alice');
    for (const s of second) h.owners.setOwner('laptop-a', s.sessionId, 'alice');
    for (const s of [...busy, ...idle.slice(0, 30)]) assignSession('alice', 'workbox', s.sessionId, site);
    assignSession('alice', 'laptop-a', '前端', site);
    for (const id of ['移动端导航', '移动端样式']) assignSession('alice', 'laptop-a', id, mobile);
    // one session finishes while nobody looks
    await workbox.sessions([...busy.map(s => s.sessionId === '链接检查' ? { ...s, phase: 'done', mtime: NOW + 1 } : s), ...idle]);
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const open = (t: TestContext, phone: boolean, light = false) => pageDriver(t, browser, { origin: `http://127.0.0.1:${h.port}`, token: h.jwts.alice, phone, light, folder: '官网改版' });
  const scroll = (page: Page, top: number) => page.evaluate(`document.querySelector('.project-page > .pp-scroll').scrollTop = ${top}`);
  const waitingTitles = `[...document.querySelectorAll('section[aria-label="要你处理"] article .pp-title')].map(el => el.innerText)`;

  test('desktop: what waits, who does what, and the idle ones in one line', async t => {
    const on = await open(t, false), { page } = on;
    await on.openPage();
    await on.reads('section[aria-label="要你处理"]', /链接检查/);
    assert.deepEqual((await page.evaluate(waitingTitles) as string[]).sort(), ['导航调整', '统筹', '链接检查'].sort());
    assert.equal(await page.evaluate(`document.querySelector('[data-folder-id="${site}"] [data-waiting]').dataset.waiting`), '3', 'the folder row counts the same rows');
    assert.equal(await page.evaluate(`document.querySelector('[data-folder-id="${site}"] .folder-count')`), null, 'and that is its only number');
    await on.rowReads('导航调整', /等你确认权限 · workbox/);
    await on.rowReads('链接检查', /做完了，你还没看 · workbox/);
    await on.rowReads('文案核对', /在做 · workbox/);
    await on.rowReads('前端', /在做 · laptop-a/);
    await on.rowReads('设计', /空闲 · workbox/);
    await on.reads('section[aria-label="放着的会话 30"]', /放着的会话 30/);
    await on.reads('section[aria-label="子文件夹"]', /移动端[\s\S]*2 个会话/);
    await on.shot('crowded-desktop');
    await scroll(page, 700);
    await on.shot('crowded-desktop-2');

    await on.click('.pp-child', null, `[document.querySelector('section[aria-label="子文件夹"]')]`);
    await on.reads('.pp-head', /官网改版 ›\s*移动端/);
    await on.rowReads('移动端导航', /空闲 · laptop-a/);
    await on.finish();
  });

  test('desktop, light colours', async t => {
    const on = await open(t, false, true);
    await on.openPage();
    await on.reads('section[aria-label="会话"]', /前端/);
    await on.shot('crowded-light');
    await on.click('button', '展开');
    await on.shot('crowded-wide');
    await on.finish();
  });

  for (const phone of [true, false]) test(`${phone ? 'phone' : 'desktop'}: back from a document, the page stands where it was with the same blocks open`, async t => {
    const on = await open(t, phone), { page } = on;
    await on.openPage();
    const folds = ['放着的会话 30'];
    for (const fold of folds) await on.click('.pp-fold > button', fold);
    await page.evaluate(`document.querySelector('.project-page > .pp-scroll').scrollTop = 150; [...document.querySelectorAll('.pp-doc')].find(el => el.innerText === '改版大纲').click()`);
    await page.waitForEl('.folder-document-header');
    const state = () => page.evaluate(`[document.querySelector('.project-page > .pp-scroll').scrollTop, [...document.querySelectorAll('.pp-fold > button[aria-expanded=true]')].map(b => b.textContent)]`);
    const before = await state();
    assert.ok(before[0] > 100 && before[1].length === folds.length + (phone ? 1 : 0), JSON.stringify(before));
    assert.equal(await page.evaluate(`document.querySelector('.project-page').checkVisibility({ visibilityProperty: true })`), false, 'the page is out of sight');
    await on.click('.folder-document-header button[aria-label="返回列表"]', null);
    await on.reads('.project-page', /改版大纲/);
    assert.deepEqual(await state(), before);
    await on.finish();
  });

  test('phone: fingers can hit everything and nothing sticks out', async t => {
    const on = await open(t, true), { page } = on;
    await page.waitForEl(`[data-folder-id="${site}"] [data-waiting="3"]`);
    await on.shot('crowded-phone-list');
    const [arrow, name] = await page.evaluate(`[...document.querySelectorAll('[data-folder-id="${site}"] button')].slice(0, 2).map(el => [el.offsetWidth, el.offsetHeight, el.ariaExpanded])`);
    assert.ok(arrow[0] >= 44 && arrow[1] >= 44 && arrow[2] === 'true', `the arrow folds: ${arrow}`);
    assert.ok(name[1] >= 44, `the name opens: ${name}`);
    await on.openPage();
    await on.reads('section[aria-label="会话"]', /前端/);
    await on.shot('crowded-phone');
    const inFirstScreen = await page.evaluate(`(el => el.getBoundingClientRect().top < innerHeight - 60)([...document.querySelectorAll('.pp-title')].find(el => el.innerText === '改版大纲'))`);
    assert.equal(inFirstScreen, true, 'the documents begin on the first screen');
    for (const fold of ['待办 3', '放着的会话 30']) await on.click('.pp-fold > button', fold);
    assert.deepEqual(await on.small(), []);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.project-page *')].filter(el => el.checkVisibility() && el.getBoundingClientRect().right > innerWidth + 1).map(el => el.className)`), [], 'nothing is wider than the phone');
    await scroll(page, 800);
    await on.shot('crowded-phone-2');
    await on.finish();
  });

  test('another person is told nothing about the project', async () => {
    const bob = await h.browser('bob');
    const told = JSON.stringify(bob.msgs);
    for (const secret of [site, mobile, '官网改版', '定价页插图', '改版大纲']) assert.equal(told.includes(secret), false, secret);
  });
});
