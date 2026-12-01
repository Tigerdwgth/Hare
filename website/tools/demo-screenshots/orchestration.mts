import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import cdp from './cdp.js';

const require = createRequire(import.meta.url);
const { build, preview } = require('../../../packages/server/frontend/node_modules/vite');
const output = path.resolve(process.argv[2]);
fs.mkdirSync(output, { recursive: true });
const h = await harness.startTaskRelay({ users: [['alice', 'demo-pass']], machines: ['workbox', 'laptop-a'] });
const browser = await cdp.launch();
const frontend = { root: path.resolve('packages/server/frontend'), build: { outDir: path.join(h.dataDir, 'site') } };
await build(frontend);
const vite = await preview({ ...frontend, preview: {
  host: '127.0.0.1', port: 0, proxy: { '/api': 'http://127.0.0.1:' + h.port, '/ws': { target: 'ws://127.0.0.1:' + h.port, ws: true } },
}, plugins: [{ name: 'demo-mobile', configurePreviewServer(server) {
  server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); });
} }] });

try {
  const caps = { capabilities: ['messaging/1', 'stats/1', 'tasks/1', 'migrate/1'] };
  const mtime = Date.now() - 60000;
  const coord = harness.S('coordinator', { cwd: '/work/release', phase: 'running', isRunning: true, mtime });
  const docs = harness.S('docs', { cwd: '/work/guide', conversationId: 'demo-guide', mtime });
  const tests = harness.S('tests', { cwd: '/work/checks', agent: 'codex', tool: 'codex', mtime });
  for (const mid of ['workbox', 'laptop-a']) h.machineTokens.setDefaultOwner(mid, 'alice');
  for (const s of [coord, docs]) h.owners.setOwner('workbox', s.sessionId, 'alice');
  h.owners.setOwner('laptop-a', tests.sessionId, 'alice');
  const workbox = await h.machine('workbox', [coord, docs], caps);
  const laptop = await h.machine('laptop-a', [tests], caps);
  for (const [peer, sessions] of [[workbox, [coord, docs]], [laptop, [tests]]]) {
    peer.on('message', raw => {
      if (JSON.parse(String(raw)).type === 'scan_active') peer.send(JSON.stringify({ type: 'active_sessions', sessions }));
    });
  }
  const fanout = await workbox.call('coordinator', 'agent_task_fanout', { title: '发布指南与回归验证', children: [
    { key: 'docs', title: '更新发布指南', body: '核对升级步骤和恢复说明。', assignTo: { machineId: 'workbox', sessionId: 'docs' } },
    { key: 'tests', title: '验证回归用例', body: '运行兼容性用例并汇总结果。', assignTo: { machineId: 'laptop-a', sessionId: 'tests' }, reviewer: 'human' },
    { key: 'publish', title: '整理发布清单', body: '汇总文档和验证结果。', blockedBy: ['docs', 'tests'] },
  ] });
  assert.ok(fanout.result, JSON.stringify(fanout.error));
  const [guide, checks] = fanout.result.tasks;
  for (const [peer, task, sid, report, status] of [
    [workbox, guide, 'docs', '已核对升级步骤与恢复说明。', 'done'],
    [laptop, checks, 'tests', '回归检查全部通过，可以审核。', 'in_review'],
  ]) {
    const sent = await peer.deliver(msg => msg.taskId === task.id);
    peer.receipt('msg_delivered', sent.messageId, { sessionId: sid, via: 'tmux' });
    peer.receipt('msg_auto_reply', sent.messageId, { sessionId: sid, text: report });
    const update = await peer.call(sid, 'agent_task_update', { id: task.id, status, result: report });
    assert.ok(update.result, JSON.stringify(update.error));
  }

  const stats = (peer, at: number, util: number) => peer.send(JSON.stringify({ type: 'machine_stats', at,
    cpu: { cores: 8, util }, mem: { availMB: 8000, totalMB: 16000 }, agents: { claude: '2.0.0', codex: '1.0.0' }, gpus: [] }));
  const first = Date.now() - 122000;
  stats(laptop, Date.now(), 0.12);
  for (const offset of [0, 60000, 120000]) stats(workbox, first + offset, 0.98);
  const base = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const desktop = await browser.newPage({ width: 1200, height: 820, scale: 1 });
  const phone = await browser.newPage({ width: 390, height: 844, scale: 1, mobile: true, isolated: true });
  async function capture(page, name: string) {
    await page.evaluate('Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished))');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth > window.innerWidth'), false);
    assert.deepEqual(page.logs.filter(l => l.type === 'exception'), []);
    await page.shot(path.join(output, name + '.png'));
  }
  async function wait(page, selector: string) {
    const deadline = Date.now() + 15000;
    while (!await page.evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) {
      if (Date.now() > deadline) throw new Error(selector + '\n' + await page.evaluate('document.body.innerText'));
      await browser.sleep(50);
    }
  }
  for (const [page, route, mode] of [[desktop, '/', 'desktop'], [phone, '/m', 'mobile']]) {
    await page.goto(base);
    await page.evaluate('localStorage.setItem("token",' + JSON.stringify(h.jwts.alice) + ');localStorage.setItem("hare:locale","zh-CN")');
    await page.goto(base + route);
    const button = 'button[aria-label="看板"]';
    await wait(page, button);
    await page.clickEl(button);
    await wait(page, '[aria-label="任务树"]');
    await capture(page, mode + '-tree');
    await page.clickEl('button', '查看编排');
    await wait(page, '[aria-label="编排详情"]');
    await capture(page, mode + '-orchestration');
  }
  await desktop.clickEl('button[aria-label="设置"]');
  await desktop.clickEl('button[role=tab]', '开发机负载');
  await wait(desktop, '[aria-label="设置"] [aria-label="再均衡建议"] button');
  await capture(desktop, 'rebalance');
  await desktop.clickEl('[aria-label="设置"] [aria-label="再均衡建议"] button');
  await wait(desktop, '.migrate-candidate[aria-pressed="true"]');
  await capture(desktop, 'rebalance-target');
} finally {
  await browser.close();
  await vite.close();
  await h.stop();
}

