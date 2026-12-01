// Real relay and real browser, using only disposable folder data and no agent sessions.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as folders from '../../../packages/server/session-folders.mts';
import helper from '../../../packages/server/tests/helpers/task-relay.js';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
async function main() {
  const output = process.argv[2];
  if (!output) throw new Error('Provide the screenshot output directory');
  fs.mkdirSync(output, { recursive: true });
  const h = await helper.startTaskRelay({ users: [['alice', 'demo-password']], machines: [] });
  const frontend = process.argv[3];
  if (frontend) {
    const express = createRequire(new URL('../../../packages/server/package.json', import.meta.url))('express');
    const app = express();
    app.get('/m', (_req: unknown, res: { sendFile: (file: string) => void }) => res.sendFile(path.resolve(frontend, 'mobile.html')));
    app.use(express.static(path.resolve(frontend)));
    const relayHandler = h.server.listeners('request')[0];
    app.use(relayHandler);
    h.server.removeAllListeners('request');
    h.server.on('request', app);
  }
  folders.init(h.dataDir);
  const project = folders.createFolder('alice', 'Release planning')!;
  folders.createFolder('alice', 'Research notes');
  for (const text of ['Review the mobile layout', 'Write the release notes', 'Confirm document links']) folders.updatePanel('alice', project.id, { collection: 'todos', action: 'add', text });
  folders.updatePanel('alice', project.id, { collection: 'todos', action: 'edit', id: folders.listFolders('alice')[0].panel.todos[2].id, completed: true });
  folders.updatePanel('alice', project.id, { collection: 'documents', action: 'add', url: 'https://workbox.feishu.cn/docx/DemoNotes', name: 'Release notes' });
  folders.updatePanel('alice', project.id, { collection: 'documents', action: 'add', url: 'https://workbox.feishu.cn/docx/LongNotes', name: '项目发布计划与跨平台验收记录 — Release planning and cross-platform acceptance notes' });
  folders.updatePanel('alice', project.id, { collection: 'documents', action: 'add', url: 'https://workbox.feishu.cn/docx/UntitledNotes', name: '' });
  const browser = await launch();
  try {
    const desktop = await browser.newPage({ width: 1360, height: 900, scale: 1 });
    const base = `http://127.0.0.1:${h.port}`;
    await desktop.goto(base + '/favicon-32.png', 50);
    await desktop.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('theme','dark'); localStorage.setItem('viewMode','terminal'); 1`);
    await desktop.goto(base + '/', 600);
    if (await desktop.evaluate(`!!document.querySelector('[data-testid="first-run-language"]')`)) await desktop.clickEl('[data-testid="first-run-language"] button[data-locale="zh-CN"]');
    await desktop.clickEl('.folder-row[aria-label="文件夹 Release planning"] button[aria-label="项目面板"]');
    await desktop.waitForEl('[data-folder-project-panel] article');
    await desktop.shot(path.join(output, 'desktop-panel.png'));
    await desktop.shot(path.join(output, 'folder-badge.png'), { clip: { x: 0, y: 40, width: 310, height: 300 } });
    if (await desktop.evaluate(`document.querySelectorAll('[data-folder-project-panel]').length`) !== 1) throw new Error('Expected one project panel');
    await desktop.clickEl('.folder-row[aria-label="文件夹 Research notes"] button[aria-label="项目面板"]');
    if (await desktop.evaluate(`document.querySelector('[data-folder-project-panel] header strong').textContent`) !== 'Research notes') throw new Error('Switch did not change folder');
    await desktop.clickEl('.folder-row[aria-label="文件夹 Release planning"] button[aria-label="项目面板"]');
    await desktop.clickEl('[data-folder-project-panel] button', '展开');
    await desktop.shot(path.join(output, 'desktop-expanded.png'));
    await desktop.clickEl('section[aria-label="文档"] article:first-of-type button[aria-label="改名"]');
    await desktop.shot(path.join(output, 'desktop-editing.png'));
    await desktop.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await desktop.clickEl('[data-folder-project-panel] button', '并排');
    const mobile = await browser.newPage({ width: 390, height: 844, scale: 1, mobile: true });
    await mobile.goto(base + '/m', 700);
    await mobile.clickEl('button[aria-label="文件夹操作 Release planning"]');
    await mobile.clickEl('button', '项目面板');
    await mobile.waitForEl('[data-folder-project-panel] article');
    await mobile.shot(path.join(output, 'mobile-fullscreen.png'));
    await mobile.evaluate(`document.querySelector('section[aria-label="文档"]').scrollIntoView({block:'start'})`);
    await mobile.shot(path.join(output, 'mobile-feishu-disconnected.png'));
    for (const page of [desktop, mobile]) {
      if (await page.evaluate(`Array.from(document.querySelectorAll('section[aria-label="文档"] article')).some(row => row.scrollWidth > row.clientWidth)`)) throw new Error('Document row overflows');
    }
    if (await mobile.evaluate('document.documentElement.scrollWidth > window.innerWidth')) throw new Error('Mobile page overflows');
    for (const [device, page] of [['desktop', desktop], ['mobile', mobile]] as const) {
      await page.clickEl('section[aria-label="文档"] a', 'Release notes');
      const deadline = Date.now() + 5000;
      while (!await page.evaluate(`document.querySelector('[data-feishu-embed] [role="alert"]')?.textContent.includes('HARE_FEISHU_APP_ID')`)) {
        if (Date.now() >= deadline) throw new Error('Missing relay configuration message');
        await sleep(50);
      }
      await page.shot(path.join(output, `${device}-embed.png`));
      await page.clickEl('[data-feishu-embed] button[aria-label="返回列表"]');
    }
    // Exercise the real browser's HTML drag events, then observe the relay push on both pages.
    await desktop.evaluate(`(() => { const rows = document.querySelectorAll('section[aria-label="待办"] article'); rows[0].dispatchEvent(new DragEvent('dragstart', {bubbles:true, dataTransfer:new DataTransfer()})); })()`);
    await desktop.evaluate(`(() => { const rows = document.querySelectorAll('section[aria-label="待办"] article'); rows[1].dispatchEvent(new DragEvent('drop', {bubbles:true, cancelable:true, dataTransfer:new DataTransfer()})); })()`);
    await helper.waitFor(() => folders.listFolders('alice')[0].panel.todos[0].text === 'Write the release notes', 'drag reorder persisted');
    await sleep(100);
    if (await mobile.evaluate(`document.querySelector('input[aria-label="编辑待办"]').value`) !== 'Write the release notes') throw new Error('Mobile missed desktop reorder');
    await desktop.s('Page.bringToFront');
    await desktop.evaluate(`document.querySelector('input[aria-label="添加待办，回车确认"]').focus()`);
    await desktop.s('Input.insertText', {text:'Verify keyboard submission'});
    if (await desktop.evaluate(`document.querySelector('input[aria-label="添加待办，回车确认"]').value`) !== 'Verify keyboard submission') throw new Error('Keyboard text did not reach the active desktop input');
    await desktop.s('Input.dispatchKeyEvent', {type:'keyDown', key:'Enter', code:'Enter', text:'\r', windowsVirtualKeyCode:13});
    await desktop.s('Input.dispatchKeyEvent', {type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
    await helper.waitFor(() => folders.listFolders('alice')[0].panel.todos.length === 4, 'Enter submitted task');
    const errors = [...desktop.logs, ...mobile.logs].filter((l: { type: string }) => l.type === 'exception' || l.type === 'error');
    if (errors.length) throw new Error(JSON.stringify(errors));
    await desktop.close(); await mobile.close();
    console.log('Desktop panel, switching, expansion, mobile panel, badges and disconnected state verified.');
  } finally { await browser.close(); await h.stop(); folders._resetForTest(); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
