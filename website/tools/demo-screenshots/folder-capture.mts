// Run against folder-demo.mts. The 'before' argument records the original UI's limitations.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import cdp from './cdp.js';
async function main() {
  const state = JSON.parse(fs.readFileSync('/tmp/hare-folder-demo.json', 'utf8'));
  const dir = process.argv[2], before = process.argv[3] === 'before';
  fs.mkdirSync(dir, { recursive: true });
  const chrome = await cdp.launch();
  const outcomes: Record<string, unknown> = {};
  try {
    const page = await chrome.newPage({ width: 1300, height: 1500, scale: 1 });
    const url = `http://127.0.0.1:${state.port}`;
    await page.goto(url);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(state.token)}); localStorage.setItem('hare:locale','zh-CN'); localStorage.setItem('sidebar-width','360'); localStorage.setItem('hideOthers','false');`);
    await page.goto(url);
    const shot = (name: string) => page.shot(path.join(dir, `${name}.png`), { clip: { x: 0, y: 0, width: 390, height: 1400 } });
    const snapshot = () => page.evaluate(`fetch('/demo/state').then(r=>r.json())`);
    const select = async (mid: string) => {
      await page.evaluate(`(() => {const e=document.querySelector('select');e.value=${JSON.stringify(mid)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await chrome.sleep(100);
    };
    const folder = (name: string) => `document.querySelector('.folder-row[aria-label="文件夹 ${name}"]')`;
    const row = (cwd: string) => `document.querySelector('.sess-cwd[title="${cwd}"]')?.closest('.sess-item')`;
    async function rect(expr: string) {
      return page.evaluate(`(() => {const e=${expr};if(!e) return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+Math.min(65,r.width/2),y:r.y,h:r.height};})()`);
    }
    async function drag(from: string, to: string, fraction = 0.5) {
      const start = await rect(from), end = await rect(to);
      if (!start || !end) return false;
      await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y + start.h / 2, button: 'left', clickCount: 1 });
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + 8, y: start.y + start.h / 2, button: 'left', buttons: 1 });
      await chrome.sleep(40);
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end.x, y: end.y + end.h * fraction, button: 'left', buttons: 1 });
      await chrome.sleep(80);
      await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y + end.h * fraction, button: 'left', clickCount: 1 });
      await chrome.sleep(150);
      return true;
    }
    const filed = (s, mid: string, id: string) => s.sessions.find(r => r.machineId === mid && r.sessionId === id)?.folderId;
    await shot('desktop-initial');
    for (const mid of ['workbox', 'gpubox1']) { await select(mid); await shot(`desktop-${mid}`); }
    await select('workbox');
    outcomes.crossMachineDrag = await drag(row('/home/alice/gpubox1/notes'), folder('Training'));
    assert.equal(filed(await snapshot(), 'gpubox1', 'notes'), state.child.id);
    await shot('cross-machine-drag');
    outcomes.dragBetweenAfterSwitch = await drag(row('/home/alice/gpubox1/notes'), folder('Results'));
    if (!before) assert.equal(filed(await snapshot(), 'gpubox1', 'notes'), state.deep.id);
    outcomes.pinDraggable = await page.evaluate(`${row('/home/alice/workbox/notes')}.getAttribute('aria-disabled')`);
    await drag(row('/home/alice/workbox/notes'), folder('Notes'));
    assert.equal(filed(await snapshot(), 'workbox', 'notes'), before ? null : state.other.id);
    await shot('pinned-drag');
    await drag(row('/home/bob/project'), folder('Notes'));
    await drag(row('/tmp/demo'), folder('Training'));
    const grouped = await snapshot();
    assert.equal(filed(grouped, 'workbox', 'shared'), state.other.id);
    assert.equal(filed(grouped, 'workbox', 'unowned'), state.child.id);
    await shot('admin-and-shared');
    await drag(folder('Notes'), folder('Training'));
    assert.equal((await snapshot()).folders.find(f=>f.id===state.other.id).parentId,state.child.id);
    await shot('nested-folder');
    // Start dragging first so the top-level strip exists and can be measured.
    const start = await rect(folder('Notes'));
    await page.s('Input.dispatchMouseEvent',{type:'mousePressed',x:start.x,y:start.y+10,button:'left',clickCount:1});
    await page.s('Input.dispatchMouseEvent',{type:'mouseMoved',x:start.x+10,y:start.y+10,buttons:1}); await chrome.sleep(80);
    const end = await rect(`document.querySelector('.project-unnest')`);
    await page.s('Input.dispatchMouseEvent',{type:'mouseMoved',x:end.x,y:end.y+10,buttons:1}); await chrome.sleep(60);
    await page.s('Input.dispatchMouseEvent',{type:'mouseReleased',x:end.x,y:end.y+10,button:'left',clickCount:1}); await chrome.sleep(150);
    assert.equal((await snapshot()).folders.find(f=>f.id===state.other.id).parentId,null);
    await shot('folder-back-to-root');
    // Unfile through the dedicated strip.
    const unfileStart = await rect(row('/home/bob/project'));
    await page.s('Input.dispatchMouseEvent',{type:'mousePressed',x:unfileStart.x,y:unfileStart.y+10,button:'left',clickCount:1});
    await page.s('Input.dispatchMouseEvent',{type:'mouseMoved',x:unfileStart.x+10,y:unfileStart.y+10,buttons:1}); await chrome.sleep(80);
    const unfileEnd = await rect(`document.querySelector('.project-unfile')`);
    await page.s('Input.dispatchMouseEvent',{type:'mouseMoved',x:unfileEnd.x,y:unfileEnd.y+10,buttons:1}); await chrome.sleep(60);
    await page.s('Input.dispatchMouseEvent',{type:'mouseReleased',x:unfileEnd.x,y:unfileEnd.y+10,button:'left',clickCount:1}); await chrome.sleep(150);
    assert.equal(filed(await snapshot(),'workbox','shared'),null);
    await shot('session-unfiled');
    await select('');
    await page.evaluate(`fetch('/demo/offline').then(r=>{if(!r.ok)throw Error(r.status);return r.json()})`); await chrome.sleep(120); await shot('machine-offline');
    await page.evaluate(`fetch('/demo/online').then(r=>r.json())`); await chrome.sleep(200); await shot('machine-online');
    assert.equal(filed(await snapshot(),'gpubox1','main'),state.project.id);
    await page.evaluate(`${folder('Project')}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:190,clientY:380}))`);
    await chrome.sleep(80); await shot('folder-menu');
    outcomes.launchEntry = await page.evaluate(`document.body.innerText.includes('在这里新建会话')`);
    await page.s('Input.dispatchMouseEvent',{type:'mousePressed',x:500,y:100,button:'left',clickCount:1});
    await page.s('Input.dispatchMouseEvent',{type:'mouseReleased',x:500,y:100,button:'left',clickCount:1});
    if (!before) {
      await drag(folder('Notes'),folder('Project'),0.05);
      await shot('folder-order');
      await drag(row('/home/alice/laptop-a/project'),row('/home/alice/workbox/project'),0.05);
      await shot('session-order');
      const sorted = await snapshot();
      assert.ok(sorted.sessions.find(s=>s.machineId==='laptop-a'&&s.sessionId==='main').folderOrder < sorted.sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderOrder);
      await page.evaluate(`${folder('Project')}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:190,clientY:380}))`);
      await page.clickEl('.hare-pop > div', '在这里新建会话…'); await chrome.sleep(80);
      await page.evaluate(`(()=>{const e=document.querySelector('[role="dialog"] select'); e.value='gpubox1';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await chrome.sleep(60);
      assert.equal(await page.evaluate(`document.querySelector('[role="dialog"] input').value`),'/home/alice/gpubox1/project');
      await page.shot(path.join(dir,'launch-folder.png'));
      await page.clickEl('[role="dialog"] button','bash');
      await page.clickEl('[role="dialog"] button','在这里启动');
      await chrome.sleep(400);
      const created = (await snapshot()).sessions.find(s=>s.sessionId.startsWith('new-bash-'));
      assert.equal(created.machineId,'gpubox1'); assert.equal(created.folderId,state.project.id);
      await shot('launched-in-folder');
    }
    const phone = await chrome.newPage({ width: 390, height: 844, mobile: true, scale: 1 });
    await phone.goto(`${url}/m`); await phone.shot(path.join(dir,'mobile.png'));
    await phone.clickEl('button[aria-label="文件夹操作 Results"]');
    await phone.shot(path.join(dir,'mobile-menu.png'));
    await phone.clickEl('button','移动到…');
    await phone.clickEl('button','Notes');
    if (!before) { await chrome.sleep(350); await phone.shot(path.join(dir,'mobile-position.png')); await phone.clickEl('button','放在最后'); }
    await chrome.sleep(120); assert.equal((await snapshot()).folders.find(f=>f.id===state.deep.id).parentId,state.other.id);
    await phone.shot(path.join(dir,'mobile-moved.png'));
    if (!before) {
      await phone.clickEl('button[aria-label="文件夹操作 Notes"]'); await phone.clickEl('button','下移');
      await chrome.sleep(120); await phone.shot(path.join(dir,'mobile-folder-down.png'));
      const roots = (await snapshot()).folders.filter(f=>f.parentId===null);
      assert.ok(roots.findIndex(f=>f.id===state.project.id)<roots.findIndex(f=>f.id===state.other.id));
      await phone.clickEl('button[aria-label="文件夹操作 Notes"]'); await phone.clickEl('button','上移');
      const gpuMenu = `[...document.querySelectorAll('button[aria-label="会话操作"]')].find(b=>b.parentElement.textContent.startsWith('main') && b.parentElement.textContent.includes('/home/alice/gpubox1/project'))`;
      await phone.evaluate(`${gpuMenu}.click()`); await phone.clickEl('button','上移'); await chrome.sleep(100);
      await phone.shot(path.join(dir,'mobile-session-up.png'));
      await phone.evaluate(`${gpuMenu}.click()`); await phone.clickEl('button','下移'); await chrome.sleep(100);
      await phone.evaluate(`${gpuMenu}.click()`); await phone.clickEl('button span','移动到文件夹…'); await phone.clickEl('button','Notes');
      await chrome.sleep(350); await phone.shot(path.join(dir,'mobile-session-position.png'));
      await phone.clickEl('button','放在 workbox / notes 前面'); await chrome.sleep(100);
      assert.equal(filed(await snapshot(),'gpubox1','main'),state.other.id);
      await phone.evaluate(`${gpuMenu}.click()`); await phone.clickEl('button span','移动到文件夹…'); await phone.clickEl('button','Project'); await phone.clickEl('button','放在最后');
      await phone.clickEl('button[aria-label="文件夹操作 Notes"]'); await phone.clickEl('button','在这里新建会话…');
      await phone.evaluate(`(()=>{const e=document.querySelector('[role="dialog"] select'); e.value='laptop-a';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await chrome.sleep(80);
      assert.equal(await phone.evaluate(`document.querySelector('[role="dialog"] input').value`),'/home/alice');
      await phone.evaluate(`(()=>{const e=document.querySelector('[role="dialog"] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'/home/alice/mobile');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await phone.clickEl('[role="dialog"] button','bash');
      await phone.shot(path.join(dir,'mobile-launch.png'));
      await phone.clickEl('[role="dialog"] button','在这里启动'); await chrome.sleep(400);
      const created = (await snapshot()).sessions.find(s=>s.cwd==='/home/alice/mobile');
      assert.equal(created.machineId,'laptop-a'); assert.equal(created.folderId,state.other.id);
      await shot('mobile-launched-in-folder');
    }
    await page.evaluate(`fetch('/demo/migrate').then(async r=>{if(!r.ok)throw Error(await r.text());return r.json()})`);
    await chrome.sleep(150); await shot('migration');
    assert.equal(filed(await snapshot(),'gpubox1','migrated-main'),before ? null : state.project.id);
    outcomes.final = await snapshot();
    outcomes.console = [...page.logs,...phone.logs].map(entry => ({ ...entry, text: entry.text.replace(/token=[^&' ]+/g, 'token=<redacted>') }));
    fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify(outcomes,null,2));
  } finally { await chrome.close(); }
}
main().catch(error => { console.error(error); process.exitCode=1; });
