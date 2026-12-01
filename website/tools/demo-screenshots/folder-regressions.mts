// Real Chrome + the production relay in folder-demo.mts; no agent programs are launched.
// Start a fresh folder-demo.mts, then run: node folder-regressions.mts <demo-state.json> <screenshot-directory>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import cdp from './cdp.js';

const state = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const output = process.argv[3];
fs.mkdirSync(output, { recursive: true });
const chrome = await cdp.launch();
after(() => chrome.close());
const url = `http://127.0.0.1:${state.port}`;
type Page = Awaited<ReturnType<typeof chrome.newPage>>;
async function login(mobile = false) {
  const p = await chrome.newPage({ width: mobile ? 390 : 1300, height: mobile ? 844 : 850, mobile, scale: 1 });
  await p.goto(url);
  await p.evaluate(`localStorage.clear();localStorage.setItem('token',${JSON.stringify(state.token)});localStorage.setItem('hare:locale','zh-CN');localStorage.setItem('sidebar-width','360')`);
  await p.goto(url + (mobile ? '/m' : ''));
  return p;
}
const snapshot = (p: Page) => p.evaluate(`fetch('/demo/state').then(r=>r.json())`);
async function request(p: Page, messages: object[], accepted: string) {
  await p.evaluate(`new Promise((resolve,reject)=>{
    const w=new WebSocket('ws://'+location.host+'/ws?type=browser&token='+localStorage.getItem('token'));
    const timer=setTimeout(()=>{w.close();reject(Error('Expected relay response: '+${JSON.stringify(accepted)}))},5000);
    w.onopen=()=>${JSON.stringify(messages)}.forEach(m=>w.send(JSON.stringify(m)));
    w.onmessage=e=>{const m=JSON.parse(e.data);if(${accepted}){clearTimeout(timer);w.close();resolve(true)}};
    w.onerror=()=>{clearTimeout(timer);reject(Error('Demo WebSocket failed'))};
  })`);
}
async function create(p: Page, name: string) {
  await request(p, [{ type: 'create_folder', name, parentId: null }], `m.type==='project_folders'&&m.folders.some(f=>f.name===${JSON.stringify(name)})`);
  return (await snapshot(p)).folders.find(f => f.name === name);
}
async function moveSession(p: Page, machineId: string, folderId: string) {
  await request(p, [{ type: 'move_session', machineId, sessionId: 'main', folderId }], `m.type==='active_sessions'&&m.machineId===${JSON.stringify(machineId)}&&m.sessions.some(s=>s.sessionId==='main'&&s.folderId===${JSON.stringify(folderId)})`);
}
const folder = (name: string) => `document.querySelector('.folder-row[aria-label="文件夹 ${name}"]')`;
const row = (mid: string) => `document.querySelector('.sess-cwd[title="/home/alice/${mid}/project"]').closest('.sess-item')`;
async function rect(p: Page, expression: string, fraction = 0.5) {
  return p.evaluate(`(()=>{const r=(${expression}).getBoundingClientRect();return {x:r.x+60,y:r.y+r.height*${fraction},top:r.top,height:r.height}})()`);
}
async function scrolledDrop(p: Page, source: string, target: string, placement: 'inside' | 'before', scrollDistance: number) {
  const fraction = placement === 'inside' ? 0.5 : 0.2;
  const start = await rect(p, source);
  const scrolling = await p.evaluate(`(()=>{let e=${source};while(e&&!(e.scrollHeight>e.clientHeight&&['auto','scroll'].includes(getComputedStyle(e).overflowY)))e=e.parentElement;window.folderScroll=e;return e.scrollTop})()`);
  // Capture the live hit and rectangle before the drop changes the DOM.
  await p.evaluate(`window.folderDrop=null;window.addEventListener('mouseup',e=>{
    const target=${target};
    const hit=document.elementFromPoint(e.clientX,e.clientY).closest('.folder-row,.sess-item');
    const r=target.getBoundingClientRect();
    window.folderDrop={hitTarget:hit===target,x:e.clientX,y:e.clientY,top:r.top,height:r.height,
      fraction:(e.clientY-r.top)/r.height,scrollTop:window.folderScroll.scrollTop};
  },{capture:true,once:true})`);
  await p.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', clickCount: 1 });
  await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + 10, y: start.y, buttons: 1 });
  await chrome.sleep(80);
  await p.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: start.x, y: start.y, deltaY: scrollDistance, deltaX: 0 });
  await chrome.sleep(200);
  const end = await rect(p, target, fraction);
  await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end.x, y: end.y, buttons: 1 });
  await chrome.sleep(80);
  const actual = await rect(p, target, fraction);
  await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: actual.x, y: actual.y, buttons: 1 });
  await p.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: actual.x, y: actual.y, button: 'left', clickCount: 1 });
  const drop = await p.evaluate('window.folderDrop');
  console.log('mouseup', { target, placement, ...drop });
  assert.ok(drop, 'the browser must dispatch mouseup');
  assert.equal(drop.hitTarget, true, 'mouseup must hit the intended row');
  assert.ok(placement === 'inside' ? drop.fraction > 0.25 && drop.fraction < 0.75 : drop.fraction > 0 && drop.fraction < 0.5,
    `mouseup must land in the ${placement === 'inside' ? 'middle' : 'upper'} region of the live row`);
  assert.notEqual(drop.scrollTop, scrolling, 'the list must be scrolled at mouseup');
  await chrome.sleep(200);
  assert.notEqual(await p.evaluate('folderScroll.scrollTop'), scrolling, 'the list must actually scroll during the drag');
}

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'}: launch, delete folder, reload and attach; discard old persisted launch destinations`, async () => {
  const p = await login(mobile);
  try {
    const name = mobile ? 'Phone launch' : 'Desktop launch';
    const dest = await create(p, name);
    if (mobile) {
      await p.clickEl(`button[aria-label="文件夹操作 ${name}"]`);
      await p.clickEl('button', '在这里新建会话…');
    } else {
      await p.evaluate(`${folder(name)}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:190,clientY:380}))`);
      await p.clickEl('.hare-pop > div', '在这里新建会话…');
    }
    const cwd = `/home/alice/${mobile ? 'phone' : 'desktop'}-refresh`;
    await p.evaluate(`(()=>{const e=document.querySelector('[role="dialog"] input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(cwd)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await p.clickEl('[role="dialog"] button', 'bash');
    await p.clickEl('[role="dialog"] button', '在这里启动');
    await chrome.sleep(400);
    const launched = (await snapshot(p)).sessions.find(s => s.cwd === cwd);
    assert.equal(launched.folderId, dest.id);
    const storage = mobile ? 'mobileOpenTerminals' : 'openTerminals';
    // Find the actual product storage key; do not assume the mobile prefix.
    const key = await p.evaluate(`Object.keys(localStorage).find(k=>{if(!k.toLowerCase().includes('terminal'))return false;const v=JSON.parse(localStorage.getItem(k));return Array.isArray(v)&&v.some(t=>t.sessionId===${JSON.stringify(launched.sessionId)})})`);
    assert.ok(key, storage);
    const saved = await p.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`);
    assert.ok(saved.every(t => !('folderId' in t)), 'only attachable tab state is persisted');
    await request(p, [{ type: 'delete_folder', folderId: dest.id }], `m.type==='project_folders'&&!m.folders.some(f=>f.id===${JSON.stringify(dest.id)})`);
    for (const oldStorage of [false, true]) {
      if (oldStorage) await p.evaluate(`localStorage.setItem(${JSON.stringify(key)},JSON.stringify(JSON.parse(localStorage.getItem(${JSON.stringify(key)})).map(t=>({...t,folderId:${JSON.stringify(dest.id)}}))))`);
      const count = (await snapshot(p)).opens.filter(s => s.sessionId === launched.sessionId).length;
      await p.goto(url + (mobile ? '/m' : ''));
      if (!mobile) await p.evaluate(`document.querySelector('.sess-cwd[title="${cwd}"]').closest('.sess-item').click()`);
      await chrome.sleep(250);
      assert.ok((await snapshot(p)).opens.filter(s => s.sessionId === launched.sessionId).length > count, 'attach reaches the machine');
      assert.equal(await p.evaluate(`document.body.innerText.includes('文件夹不存在，或不是你的')`), false);
      assert.ok((await p.evaluate(`JSON.parse(localStorage.getItem(${JSON.stringify(key)}))`)).every(t => !('folderId' in t)));
    }
    await p.shot(path.join(output, `${mobile ? 'mobile' : 'desktop'}-refresh.png`));
  } finally { await p.close(); }
});

test('scroll during drag: folder center nests; session upper half inserts before the visible target', async () => {
  const p = await login();
  try {
    for (let i = 0; i < 25; i++) await create(p, `Scroll ${String(i).padStart(2, '0')}`);
    await p.clickEl('.folder-row[aria-label="文件夹 Project"]');
    await scrolledDrop(p, folder('Project'), folder('Scroll 10'), 'inside', 150);
    const data = await snapshot(p);
    assert.equal(data.folders.find(f => f.name === 'Project').parentId, data.folders.find(f => f.name === 'Scroll 10').id);
    await p.shot(path.join(output, 'scroll-folder-center.png'));
    const sorting = await create(p, 'Sort');
    await request(p, [{ type: 'move_folder', folderId: sorting.id, parentId: null, position: 0 }], `m.type==='project_folders'&&m.folders.filter(f=>f.parentId===null)[0].id===${JSON.stringify(sorting.id)}`);
    for (const mid of ['workbox', 'laptop-a', 'gpubox1']) await moveSession(p, mid, sorting.id);
    await p.goto(url);
    // Keep workbox in the middle of the sidebar, outside the auto-scroll edge.
    await scrolledDrop(p, row('gpubox1'), row('workbox'), 'before', 40);
    const ordered = (await snapshot(p)).sessions.filter(s => s.folderId === sorting.id).sort((a, b) => a.folderOrder - b.folderOrder);
    assert.deepEqual(ordered.map(s => s.machineId), ['gpubox1', 'workbox', 'laptop-a']);
    await p.shot(path.join(output, 'scroll-session-before.png'));
  } finally { await p.close(); }
});

test('mobile up/down uses visible neighbors, preserves hidden pins, and still permits moving a pinned session', async () => {
  const p = await login(true);
  try {
    const dest = await create(p, 'Phone order');
    await request(p, [{ type: 'move_folder', folderId: dest.id, parentId: null, position: 0 }], `m.type==='project_folders'&&m.folders.filter(f=>f.parentId===null)[0].id===${JSON.stringify(dest.id)}`);
    for (const mid of ['workbox', 'laptop-a', 'gpubox1']) await moveSession(p, mid, dest.id);
    await request(p, [{ type: 'pin_session', machineId: 'laptop-a', sessionId: 'main', pinned: true }], `m.type==='active_sessions'&&m.machineId==='laptop-a'&&m.sessions.some(s=>s.sessionId==='main'&&s.pinnedAt)`);
    const menu = (mid: string) => p.evaluate(`[...document.querySelectorAll('button[aria-label="会话操作"]')].find(b=>b.parentElement.textContent.startsWith('main')&&b.parentElement.textContent.includes('/home/alice/${mid}/project')).click()`);
    const visible = async () => (await snapshot(p)).sessions.filter(s => s.folderId === dest.id && s.machineId !== 'laptop-a').sort((a,b)=>a.folderOrder-b.folderOrder).map(s=>s.machineId);
    await menu('gpubox1'); await p.clickEl('button', '上移'); await chrome.sleep(200);
    assert.deepEqual(await visible(), ['gpubox1', 'workbox']);
    await p.evaluate(`document.querySelector('button[aria-label="文件夹操作 Phone order"]').parentElement.scrollIntoView({block:'center'})`);
    await p.shot(path.join(output, 'mobile-visible-up.png'));
    await menu('gpubox1');
    assert.equal(await p.evaluate(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='上移')`), false);
    await p.clickEl('button', '下移'); await chrome.sleep(200);
    assert.deepEqual(await visible(), ['workbox', 'gpubox1']);
    await menu('gpubox1');
    assert.equal(await p.evaluate(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='下移')`), false);
    await p.clickEl('button', '取消');
    await menu('laptop-a'); await p.clickEl('button span', '移动到文件夹…');
    await p.clickEl('button', 'Phone order'); await p.clickEl('button', '放在最后'); await chrome.sleep(200);
    await menu('laptop-a');
    assert.equal(await p.evaluate(`[...document.querySelectorAll('button span')].some(s=>s.textContent==='取消置顶')`), false);
    assert.equal(await p.evaluate(`[...document.querySelectorAll('button span')].some(s=>s.textContent==='置顶')`), true);
    await p.clickEl('button', '取消');
    await p.shot(path.join(output, 'mobile-visible-order.png'));
  } finally { await p.close(); }
});
