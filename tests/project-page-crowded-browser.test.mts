// tests/project-page-crowded-browser.test.mts — the project page (docs/project-page.md) with the amounts of a real account:
// 48 sessions of which most are long finished, 13 tasks of the last weeks, workers that are gone, a nested folder, sessions in
// no folder. Real Chrome on desktop and phone, real relay; the machines are connections with their own tokens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import { assignSession, createFolder, updatePanel } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver, record } from './helpers/project-page.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
const DAY = 86_400_000, HOUR = 3_600_000, NOW = Date.now();
const { S } = taskRelay;
const at = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });

describe('a project page with everything on it', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>, site: string, mobile: string;

  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
    cleanup.defer(() => h.stop());
    site = createFolder('alice', '官网改版')!.id;
    mobile = createFolder('alice', '移动端', site)!.id;
    createFolder('alice', '记账小程序');
    for (const text of ['定价页文案改成乙版', '把页脚的字号调大一档']) updatePanel('alice', site, { collection: 'todos', action: 'add', text });
    updatePanel('alice', site, { collection: 'documents', action: 'add', kind: 'web', url: 'https://example.com/outline', name: '改版大纲' });
    const old = (n: number, days: number, title: string, worker: string) => record(n, 'in_review', days, { title, folderId: site, assignee: at(worker), assigneeTitle: worker, latestReport: '已经做完，请看一下' });
    fs.writeFileSync(path.join(h.dataDir, 'tasks.jsonl'), [
      old(1, 22, '导航栏对齐', '导航'), old(2, 21, '暗色配色', '配色'), old(3, 19, '图标换一版', '图标'), old(4, 18, '旧首页下线', '老会话 10'),
      old(5, 15, '头图三张备选', '头图'), old(6, 12, '关于页设计', '旧设计'), old(7, 9, '页脚链接', '页脚'),
      record(8, 'in_progress', 0.1, { title: '搭首页', folderId: site, assignee: at('前端', 'laptop-a'), assigneeTitle: '前端', createdBy: { user: 'alice', ref: at('统筹') }, creatorTitle: '统筹', latestReport: '已经搭完 3 屏，还剩 2 屏' }),
      record(9, 'in_review', 0.05, { title: '首页设计', folderId: site, assignee: at('设计'), assigneeTitle: '设计', latestReport: '4 个版式都画完了' }),
      record(10, 'todo', 1, { title: '定价页插图', folderId: site, assigneeTitle: '插图', events: [{ at: NOW - DAY, actor: 'relay', kind: 'released', text: '', code: 'task_session_stopped' }] }),
      record(11, 'todo', 0.2, { title: '定价页一起做', folderId: site }),
      record(12, 'done', 0.3, { title: '定价页文案', folderId: site, parentId: 'T-11' }), record(13, 'todo', 0.2, { title: '定价页设计', folderId: site, parentId: 'T-11' }),
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    await h.restart();
    await serveFrontend(h.server, h.dataDir);
    const busy = [
      S('统筹', { cwd: '/w/site', mtime: NOW }), S('设计', { cwd: '/w/site', mtime: NOW - HOUR }), S('文案核对', { cwd: '/w/site', mtime: NOW, phase: 'running' }),
      S('导航调整', { cwd: '/w/site', mtime: NOW, phase: 'waiting' }), S('链接检查', { cwd: '/w/site', mtime: NOW, phase: 'running' }),
    ];
    const idle = Array.from({ length: 38 }, (_, i) => S(`老会话 ${i + 1}`, { cwd: '/w/site', mtime: NOW - (4 + i) * DAY }));
    const second = [S('前端', { cwd: '/w/web', mtime: NOW, phase: 'running' }), ...['移动端导航', '移动端样式', '查资料', '记账'].map(id => S(id, { cwd: '/w/misc', mtime: NOW - 2 * HOUR }))];
    const workbox = await h.machine('workbox', [...busy, ...idle]), laptop = await h.machine('laptop-a', second);
    for (const s of [...busy, ...idle]) h.owners.setOwner('workbox', s.sessionId, 'alice');
    for (const s of second) h.owners.setOwner('laptop-a', s.sessionId, 'alice');
    for (const s of [...busy, ...idle.slice(0, 30)]) assignSession('alice', 'workbox', s.sessionId, site);
    assignSession('alice', 'laptop-a', '前端', site);
    for (const id of ['移动端导航', '移动端样式']) assignSession('alice', 'laptop-a', id, mobile);
    const quiet = () => {};
    workbox.call('文案核对', 'agent_ask', { question: '定价页用哪一版文案？', options: ['甲版', '乙版'], timeoutMs: 600_000 }).catch(quiet);
    laptop.call('前端', 'agent_send', { to: [at('统筹')], text: '前三屏好了，第四屏颜色偏暗，要不要重做？', expectReply: true }).catch(quiet);
    // one session finishes while nobody looks
    await workbox.sessions([...busy.map(s => s.sessionId === '链接检查' ? { ...s, phase: 'done', mtime: NOW + 1 } : s), ...idle]);
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const open = (t: TestContext, phone: boolean, light = false) => pageDriver(t, browser, { origin: `http://127.0.0.1:${h.port}`, token: h.jwts.alice, phone, light, folder: '官网改版' });
  const statuses = (status: string) => (h.relay as unknown as { _tasks: { store: { all(): { id: string; status: string }[] } } })._tasks.store.all().filter(task => task.status === status).map(task => task.id);
  const scroll = (page: Page, top: number) => page.evaluate(`document.querySelector('.project-page > .pp-scroll').scrollTop = ${top}`);
  const waitingTitles = `[...document.querySelectorAll('section[aria-label="要你处理"] article .pp-title')].map(el => el.innerText)`;

  test('desktop: what waits, who does what, and the old reviews in one line', async t => {
    const on = await open(t, false), { page } = on;
    await on.openPage();
    await on.reads('section[aria-label="要你处理"]', /7 件旧的还在等你点头，最久 22 天/);
    assert.deepEqual((await page.evaluate(waitingTitles) as string[]).sort(), ['导航调整', '文案核对', '链接检查', '首页设计'].sort());
    assert.equal(await page.evaluate(`document.querySelector('[data-folder-id="${site}"] [data-waiting]').dataset.waiting`), '4', 'the folder row counts the same rows');
    assert.equal(await page.evaluate(`document.querySelector('[data-folder-id="${site}"] .folder-count')`), null, 'and that is its only number');
    await on.rowReads('导航调整', /等你确认权限 · workbox/);
    await on.rowReads('文案核对', /问你 · workbox/);
    await on.rowReads('首页设计', /做完了，等你点头 · workbox \/ 设计 · 你交办/);
    await on.rowReads('搭首页', /在做 · laptop-a \/ 前端 · 统筹 交办/);
    await on.reads('section[aria-label="谁在做什么"]', /前端 要对 统筹 说，还没送到：前三屏好了，第四屏颜色偏暗/);
    await on.rowReads('定价页插图', /接手的 插图 已经不在了/);
    await on.rowReads('定价页一起做', /分成 2 份，做完 1 份/);
    await on.reads('section[aria-label="放着的会话 30"]', /放着的会话 30/);
    await on.reads('section[aria-label="子文件夹"]', /移动端[\s\S]*2 个会话/);
    await on.shot('crowded-desktop');
    await scroll(page, 700);
    await on.shot('crowded-desktop-2');

    // What two sessions said to each other, from the messages the relay still holds
    await on.click('.pp-said', null, `[...document.querySelectorAll('section[aria-label="谁在做什么"] article')].slice(0, 1)`);
    await on.reads('.pp-layer', /前端[\s\S]*统筹[\s\S]*前三屏好了，第四屏颜色偏暗，要不要重做？/);
    await on.shot('crowded-exchange');
    await on.click('.pp-layer .pp-more', '');

    // Details show the number of the task and its history
    await on.menu('搭首页', '看详情');
    await on.reads('.project-page', /T-8/);
    await on.shot('crowded-detail');
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });

    await on.click('.pp-child', null, `[document.querySelector('section[aria-label="子文件夹"]')]`);
    await on.reads('.pp-head', /官网改版 ›\s*移动端/);
    await on.rowReads('移动端导航', /空闲 · laptop-a/);
    await on.finish();
  });

  test('desktop, light colours', async t => {
    const on = await open(t, false, true);
    await on.openPage();
    await on.reads('section[aria-label="谁在做什么"]', /搭首页/);
    await on.shot('crowded-light');
    await on.click('button', '展开');
    await on.shot('crowded-wide');
    await on.finish();
  });

  for (const phone of [true, false]) test(`${phone ? 'phone' : 'desktop'}: back from a document, the page stands where it was with the same blocks open`, async t => {
    const on = await open(t, phone), { page } = on;
    await on.openPage();
    // On the phone the documents are folded as well
    const folds = phone ? ['文档 1', '放着的会话 30'] : ['放着的会话 30'];
    for (const fold of folds) await on.click('.pp-fold > button', fold);
    await on.click('.pp-doc', '改版大纲');
    await page.waitForEl('.folder-document-header');
    const state = () => page.evaluate(`[document.querySelector('.project-page > .pp-scroll').scrollTop, [...document.querySelectorAll('.pp-fold > button[aria-expanded=true]')].map(b => b.textContent)]`);
    const before = await state();
    assert.ok(before[0] > 100 && before[1].length === folds.length, JSON.stringify(before));
    assert.equal(await page.evaluate(`document.querySelector('.project-page').checkVisibility({ visibilityProperty: true })`), false, 'the page is out of sight');
    await on.click('.folder-document-header button[aria-label="返回列表"]', null);
    await on.reads('.project-page', /改版大纲/);
    assert.deepEqual(await state(), before);
    await on.finish();
  });

  test('phone: fingers can hit everything and nothing sticks out; the old reviews close after one question', async t => {
    const on = await open(t, true), { page } = on;
    await page.waitForEl(`[data-folder-id="${site}"] [data-waiting="4"]`);
    await on.shot('crowded-phone-list');
    const [arrow, name] = await page.evaluate(`[...document.querySelectorAll('[data-folder-id="${site}"] button')].slice(0, 2).map(el => [el.offsetWidth, el.offsetHeight, el.ariaExpanded])`);
    assert.ok(arrow[0] >= 44 && arrow[1] >= 44 && arrow[2] === 'true', `the arrow folds: ${arrow}`);
    assert.ok(name[1] >= 44, `the name opens: ${name}`);
    await on.openPage();
    await on.reads('section[aria-label="谁在做什么"]', /搭首页/);
    await on.shot('crowded-phone');
    const inFirstScreen = await page.evaluate(`(el => el.getBoundingClientRect().top < innerHeight - 60)([...document.querySelectorAll('.pp-title')].find(el => el.innerText === '搭首页'))`);
    assert.equal(inFirstScreen, true, 'who does what begins on the first screen');
    for (const fold of ['待办 3', '文档 1', '放着的会话 30', '做完的 1']) await on.click('.pp-fold > button', fold);
    assert.deepEqual(await on.small(), []);
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.project-page *')].filter(el => el.checkVisibility() && el.getBoundingClientRect().right > innerWidth + 1).map(el => el.className)`), [], 'nothing is wider than the phone');
    await scroll(page, 800);
    await on.shot('crowded-phone-2');

    await on.click('button', '逐件看');
    await on.rowReads('导航栏对齐', /接手的 导航 已经不在了/);
    await on.shot('crowded-old');
    await on.click('button', '全部关掉…');
    await on.reads('[role="alertdialog"], [role="dialog"]', /关掉 7 件？[\s\S]*30 天后清掉[\s\S]*捡回来/);
    assert.equal(statuses('canceled').length, 0, 'nothing is closed before the answer');
    await on.shot('crowded-close');
    await on.click('[role="alertdialog"] button, [role="dialog"] button', '关掉');
    await t.waitFor(() => assert.deepEqual(statuses('canceled').sort(), ['T-1', 'T-2', 'T-3', 'T-4', 'T-5', 'T-6', 'T-7']), { timeout: 20_000 });
    await on.reads('section[aria-label="做完的 8"]', /导航栏对齐/);
    await on.press('section[aria-label="做完的 8"]', '导航栏对齐', '捡回来');
    await on.reads('section[aria-label="待办 4"]', /导航栏对齐/);
    await on.finish();
  });

  test('another person is told nothing about the project', async t => {
    const bob = await h.browser('bob');
    bob.send(JSON.stringify({ type: 'list_tasks', filter: { includeDone: true } }));
    await eventually(t, () => assert.ok(bob.msgs.filter(m => m.type === 'tasks').length > 1));
    const told = JSON.stringify(bob.msgs);
    for (const secret of [site, mobile, '官网改版', '搭首页']) assert.equal(told.includes(secret), false);
  });
});
