import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';

const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
describe('task and migration dialogs in Chromium', { skip: !existsSync(chromePath) && 'Chrome unavailable' }, () => {
  const suite = new FixtureCleanup();
  const resources = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
  let chrome: Awaited<ReturnType<typeof cdp.launch>>;
  let page: Awaited<ReturnType<typeof chrome.newPage>>;
  after(() => suite.close());
  afterEach(() => resources.close());
  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password', 'admin']], machines: ['workbox', 'laptop-a'] });
    suite.defer(() => h.stop());
    await serveFrontend(h.server, h.dataDir);
    chrome = await cdp.launch();
    suite.defer(() => chrome.close());
  });
  async function open(username: string, signal: AbortSignal) {
    page = await chrome.newPage({ isolated: true, signal });
    resources.defer(() => page.close());
    await page.s('Network.setBlockedURLs', { urls: ['https://*'] });
    await page.goto('http://127.0.0.1:' + h.port);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts[username])}); localStorage.setItem('hideOthers', 'false'); localStorage.setItem('hare:locale', 'zh-CN')`);
    await page.s('Page.reload', {});
  }
  async function wait(expression: string) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      if (await page.evaluate(expression)) return;
      await delay(25);
    }
    assert.fail(expression);
  }
  it('plan and candidate conflicts open the migration started by another client', async t => {
    h.owners.setOwner('workbox', 'source', 'alice');
    h.owners.setOwner('workbox', 'alias', 'alice');
    h.owners.setOwner('laptop-a', 'target', 'alice');
    const caps = { capabilities: ['migrate/2', 'messaging/1', 'stats/1', 'tasks/1'] };
    const conversationId = '11111111-1111-4111-8111-111111111111';
    await h.machine('workbox', ['source', 'alias'].map(id => taskRelay.S(id, { conversationId })), caps);
    await h.machine('laptop-a', [taskRelay.S('target')], caps);
    const peer = await h.browser('alice');
    await open('alice', t.signal);
    const source = '[...document.querySelectorAll(".sess-item")].find(e => e.textContent.includes("source"))';
    await wait(source + ' !== undefined');
    await page.evaluate(`(${source}).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 100 }))`);
    const menu = '[...document.querySelectorAll(".hare-pop > div")].find(e => e.textContent === "迁移到…")';
    await wait(menu + ' !== undefined');
    await page.evaluate(`(${menu}).click()`);
    const target = '.migrate-candidate[data-machine="laptop-a"]:enabled';
    await wait(`!!document.querySelector('${target}')`);
    const result = await peer.req('migrate_plan', { machineId: 'workbox', sessionId: 'source', to: 'laptop-a' }, ['migration', 'migration_error']);
    assert.equal(result.type, 'migration');
    await page.clickEl(target);
    await wait('!!document.querySelector(".migrate-state, .migrate-inline-error")');
    assert.equal(await page.evaluate('!!document.querySelector(".migrate-state")'), true);
    await page.clickEl('[role=dialog] button[aria-label="关闭迁移对话框"]');
    await page.evaluate(`[...document.querySelectorAll(".sess-item")].find(e => e.textContent.includes("alias")).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 80, clientY: 100 }))`);
    await wait(menu + ' !== undefined');
    await page.evaluate(`(${menu}).click()`);
    await wait('!!document.querySelector(".migrate-state, .migrate-inline-error")');
    assert.equal(await page.evaluate('!!document.querySelector(".migrate-state")'), true, 'candidate lookup resolves the existing migration');
  });
  it('administrators can start a worker only on their own task', async t => {
    const alice = await h.browser('alice'), bob = await h.browser('bob');
    const other = (await alice.req('create_task', { title: 'Shared task' })).task.id;
    const own = (await bob.req('create_task', { title: 'My task' })).task.id;
    await open('bob', t.signal);
    const tab = '[aria-label="视图切换"] button[aria-label="看板"]';
    await wait(`!!document.querySelector('${tab}')`);
    await page.clickEl(tab);
    for (const [id, allowed] of [[own, true], [other, false]]) {
      const card = `.task-card[data-task-id="${id}"]`;
      await wait(`!!document.querySelector('${card}')`);
      await page.clickEl(card);
      const dialog = `[role=dialog][aria-label="任务 ${id}"]`;
      await wait(`!!document.querySelector('${dialog}')`);
      assert.equal(await page.evaluate(`document.querySelector('${dialog}').textContent.includes('新起工作会话')`), allowed);
      await page.evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
    }
  });
});
