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
async function moveSession(p: Page, machineId: string, folderId: string | null) {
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

// Wait for browser rendering, not a timed retry of a failed drag.
const painted = (p: Page) => p.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
async function drop(p: Page, source: string, target: string, fraction = 0.5) {
  await p.evaluate(`(${source}).scrollIntoView({block:'center'})`);
  await painted(p);
  const start = await rect(p, source);
  await p.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: start.x, y: start.y, button: 'left', buttons: 1, clickCount: 1 });
  await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: start.x + 10, y: start.y, buttons: 1 });
  await painted(p);
  await p.evaluate(`(${target}).scrollIntoView({block:'center'})`);
  await painted(p);
  const end = await rect(p, target, fraction);
  assert.equal(await p.evaluate(`(${target}).contains(document.elementFromPoint(${end.x},${end.y}))`), true, 'pointer hits the visible destination');
  await p.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end.x, y: end.y, buttons: 1 });
  await painted(p);
  await p.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end.x, y: end.y, button: 'left', buttons: 0, clickCount: 1 });
  await painted(p);
}

for (const pinned of [false, true]) for (const nested of [false, true]) {
  test(`${pinned ? 'pinned' : 'ordinary'} ${nested ? 'nested' : 'root'} folder: real session drag destinations`, async t => {
    const p = await login();
    const prefix = `${pinned ? 'Pinned' : 'Ordinary'} ${nested ? 'nested' : 'root'}`;
    const source = await create(p, prefix);
    const other = await create(p, prefix + ' other');
    const pin = await create(p, prefix + ' pin');
    const edits: object[] = [{ type: 'pin_folder', folderId: pin.id, pinned: true }];
    if (nested) edits.push({ type: 'move_folder', folderId: source.id, parentId: other.id });
    if (pinned) edits.push({ type: 'pin_folder', folderId: source.id, pinned: true });
    await request(p, edits, `m.type==='project_folders'&&m.folders.some(f=>f.id===${JSON.stringify(source.id)}&&${nested ? `f.parentId===${JSON.stringify(other.id)}` : 'true'}&&${pinned ? 'f.pinnedOrder!==undefined' : 'true'})&&m.folders.some(f=>f.id===${JSON.stringify(pin.id)}&&f.pinnedOrder!==undefined)`);
    try {
      for (const [name, target, destination] of [
        ['title', `document.querySelector('.unfiled-title')`, null],
        ['list-bottom', `document.querySelector('.unfiled-list')`, null],
        ['list-row', `document.querySelector('.unfiled-list .sess-item')`, null],
        ['strip', `document.querySelector('.project-unfile')`, null],
        ['ordinary-folder', folder(other.name), other.id],
        ['pinned-folder', folder(pin.name), pin.id],
        ['reorder', row('laptop-a'), source.id],
      ] as const) await t.test(name, async () => {
        await moveSession(p, 'workbox', source.id);
        await moveSession(p, 'laptop-a', source.id);
        await p.goto(url);
        await drop(p, row('workbox'), target, name === 'reorder' ? 0.8 : name === 'list-bottom' ? 0.99 : 0.5);
        const sessions = (await snapshot(p)).sessions;
        assert.equal(sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, destination);
        if (name === 'reorder') assert.deepEqual(sessions.filter(s=>s.folderId===source.id).sort((a,b)=>a.folderOrder-b.folderOrder).map(s=>s.machineId), ['laptop-a','workbox']);
      });
      await t.test('empty-unfiled-list', async () => {
        const visiblePaths = await p.evaluate(`[...document.querySelectorAll('.unfiled-list .sess-cwd')].map(e=>e.title)`);
        const loose = (await snapshot(p)).sessions.filter(s=>visiblePaths.includes(s.cwd));
        for (const session of loose) await request(p, [{type:'move_session', machineId:session.machineId, sessionId:session.sessionId, folderId:source.id}], `m.type==='active_sessions'&&m.machineId===${JSON.stringify(session.machineId)}&&m.sessions.some(s=>s.sessionId===${JSON.stringify(session.sessionId)}&&s.folderId===${JSON.stringify(source.id)})`);
        await moveSession(p, 'workbox', source.id); await p.goto(url);
        assert.equal(await p.evaluate(`document.querySelectorAll('.unfiled-list .sess-item').length`), 0);
        await drop(p, row('workbox'), `document.querySelector('.unfiled-list')`, 0.8);
        assert.equal((await snapshot(p)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, null);
        for (const session of loose) await request(p, [{type:'move_session', machineId:session.machineId, sessionId:session.sessionId, folderId:null}], `m.type==='active_sessions'&&m.machineId===${JSON.stringify(session.machineId)}&&m.sessions.some(s=>s.sessionId===${JSON.stringify(session.sessionId)}&&s.folderId===null)`);
      });
      for (const destination of [other, pin]) await t.test(`folder into ${destination.name} and back to root`, async () => {
        await request(p, [{type:'move_folder',folderId:source.id,parentId:null}], `m.type==='project_folders'&&m.folders.some(f=>f.id===${JSON.stringify(source.id)}&&f.parentId===null)`);
        await p.goto(url); await drop(p, folder(source.name), folder(destination.name));
        let f = (await snapshot(p)).folders.find(f=>f.id===source.id);
        assert.equal(f.parentId, destination.id); assert.equal(f.pinnedOrder!==undefined, pinned);
        await p.goto(url); await drop(p, folder(source.name), `document.querySelector('.project-unnest')`);
        f = (await snapshot(p)).folders.find(f=>f.id===source.id);
        assert.equal(f.parentId, null); assert.equal(f.pinnedOrder!==undefined, pinned);
      });
      await t.test('outside-to-folder', async () => {
        await moveSession(p, 'workbox', null); await p.goto(url);
        await drop(p, row('workbox'), folder(source.name));
        assert.equal((await snapshot(p)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, source.id);
      });
      await p.shot(path.join(output, `${prefix.replaceAll(' ', '-')}.png`));
    } finally {
      for (const f of [source, other, pin]) await request(p, [{type:'delete_folder',folderId:f.id}], `m.type==='project_folders'&&!m.folders.some(f=>f.id===${JSON.stringify(f.id)})`);
      await p.close();
    }
  });
}

test('pinned folders: center nests, edge reorders, root strip preserves pin; mobile moves sessions out', async t => {
  const p = await login();
  const source = await create(p, 'Pin source');
  const target = await create(p, 'Pin target');
  for (const f of [source, target]) await request(p, [{type:'pin_folder',folderId:f.id,pinned:true}], `m.type==='project_folders'&&m.folders.some(f=>f.id===${JSON.stringify(f.id)}&&f.pinnedOrder!==undefined)`);
  try {
    await t.test('center nests two pins', async () => {
      await p.goto(url); await drop(p, folder(source.name), folder(target.name));
      assert.equal((await snapshot(p)).folders.find(f=>f.id===source.id).parentId, target.id);
    });
    await t.test('root strip while projects are collapsed', async () => {
      await request(p, [{type:'move_folder',folderId:source.id,parentId:target.id}], `m.type==='project_folders'&&m.folders.some(f=>f.id===${JSON.stringify(source.id)}&&f.parentId===${JSON.stringify(target.id)})`);
      await p.goto(url); await p.clickEl('.project-toggle');
      await drop(p, folder(source.name), `document.querySelector('.project-unnest')`);
      const f = (await snapshot(p)).folders.find(f=>f.id===source.id);
      assert.equal(f.parentId, null); assert.equal(typeof f.pinnedOrder, 'number');
    });
    await t.test('edge reorders pins', async () => {
      await p.goto(url); await drop(p, folder(target.name), folder(source.name), 0.1);
      const pins = (await snapshot(p)).folders.filter(f=>f.pinnedOrder!==undefined).sort((a,b)=>a.pinnedOrder-b.pinnedOrder);
      assert.ok(pins.findIndex(f=>f.id===target.id)<pins.findIndex(f=>f.id===source.id));
    });
    await t.test('unfile strip while projects are collapsed', async () => {
      await moveSession(p, 'workbox', source.id); await p.goto(url);
      await drop(p, row('workbox'), `document.querySelector('.project-unfile')`);
      assert.equal((await snapshot(p)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, null);
    });
    await t.test('unpinned child inside pinned subtree: drag session out and back in', async () => {
      const child = await create(p, 'Pin child');
      try {
        await request(p, [{type:'move_folder',folderId:child.id,parentId:source.id}], `m.type==='project_folders'&&m.folders.some(f=>f.id===${JSON.stringify(child.id)}&&f.parentId===${JSON.stringify(source.id)})`);
        await moveSession(p, 'workbox', child.id); await p.goto(url);
        await drop(p, row('workbox'), `document.querySelector('.project-unfile')`);
        assert.equal((await snapshot(p)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, null);
        await p.goto(url); await drop(p, row('workbox'), folder(child.name));
        assert.equal((await snapshot(p)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, child.id);
      } finally { await request(p, [{type:'delete_folder',folderId:child.id}], `m.type==='project_folders'&&!m.folders.some(f=>f.id===${JSON.stringify(child.id)})`); }
    });
    await t.test('mobile move menu from pinned folder', async () => {
      const phone = await login(true);
      try {
        for (const destination of [null, target.id]) {
          await moveSession(phone, 'workbox', source.id); await phone.goto(url+'/m');
          await phone.evaluate(`[...document.querySelectorAll('button[aria-label="会话操作"]')].find(b=>b.parentElement.textContent.includes('/home/alice/workbox/project')).click()`);
          await phone.clickEl('button span', '移动到文件夹…');
          await phone.clickEl('button', destination === null ? '不放进文件夹（回到未归类列表）' : target.name);
          if (destination !== null) await phone.clickEl('button', '放在最后');
          await painted(phone);
          assert.equal((await snapshot(phone)).sessions.find(s=>s.machineId==='workbox'&&s.sessionId==='main').folderId, destination);
        }
        await phone.shot(path.join(output,'pinned-mobile-move.png'));
      } finally { await phone.close(); }
    });
  } finally {
    for (const f of [source,target]) await request(p, [{type:'delete_folder',folderId:f.id}], `m.type==='project_folders'&&!m.folders.some(f=>f.id===${JSON.stringify(f.id)})`);
    await p.close();
  }
});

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
