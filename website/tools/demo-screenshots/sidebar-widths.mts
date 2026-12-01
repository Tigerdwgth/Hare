// Run against demo-env.js after building the frontend:
// node website/tools/demo-screenshots/sidebar-widths.mts <demoDir> <outputDir> [before|after]
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
const [demo, output, phase = 'after'] = process.argv.slice(2);
assert.ok(['before', 'after'].includes(phase));
const { port, token } = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
const base = `http://127.0.0.1:${port}`;
const browser = await launch();
try {
  const page = await browser.newPage({ width: 1200, height: 850, scale: 2 });
  async function wait(expression: string) {
    for (let i = 0; i < 100; i++) {
      if (await page.evaluate(expression)) return;
      await sleep(100);
    }
    throw new Error(expression);
  }
  await page.goto(base + '/favicon-32.png');
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('hare:locale','zh-CN'); localStorage.setItem('theme','light')`);
  // Prepare a pinned folder with active and waiting sessions on both demo machines.
  await page.evaluate(`new Promise((resolve,reject) => {
    const ws = new WebSocket('ws://' + location.host + '/ws?token=' + ${JSON.stringify(encodeURIComponent(token))});
    ws.onerror = () => reject(new Error('Demo connection failed'));
    ws.onmessage = ({data}) => {
      const m = JSON.parse(data);
      if (m.type === 'folder_error') { ws.close(); reject(new Error(m.error)); }
      if (m.type !== 'project_folders') return;
      const folder = m.folders.find(f => f.name === 'Workspace documents');
      if (!folder) ws.send(JSON.stringify({type:'create_folder',name:'Workspace documents',parentId:null}));
      else if (folder.pinnedOrder == null) ws.send(JSON.stringify({type:'pin_folder',folderId:folder.id,pinned:true}));
      else {
        for (const [machineId, sessionId] of [['gpubox1','eval-nightly'], ['workbox','shop-api'], ['gpubox1','train-rover']]) {
          ws.send(JSON.stringify({type:'move_session',machineId,sessionId,folderId:folder.id}));
        }
        ws.close(); resolve(true);
      }
    };
  })`);
  fs.mkdirSync(output, { recursive: true });
  // Measure the rendered boxes and the actual text lines (a flex button can
  // keep its own height while its anonymous text item wraps inside it).
  const layout = () => {
    const one = (selector: string) => document.querySelector<HTMLElement>(selector)!;
    const sidebar = one('.sidebar-create-actions').parentElement!;
    const compact = sidebar.classList.contains('sidebar-compact');
    const failures: string[] = [];
    const views = one('.view-pill').parentElement!;
    const toolbar = one('.sidebar-btn').parentElement!;
    const tabs = one('.tab-btn').parentElement!;
    const checkRow = (row: Element, singleLine = true) => {
      const children = Array.from(row.children).filter(e => e.getClientRects().length);
      const rects = children.map(e => e.getBoundingClientRect());
      const box = row.getBoundingClientRect();
      for (const [i, rect] of rects.entries()) {
        if (rect.left < box.left - 1 || rect.right > box.right + 1)
          failures.push('outside row: ' + children[i].outerHTML.slice(0, 100));
        if (!i) continue;
        const prev = rects[i - 1];
        if (singleLine && (prev.right > rect.left + 1 || prev.bottom <= rect.top || rect.bottom <= prev.top))
          failures.push('wrapped/overlapping row: ' + row.textContent);
      }
      if (row.scrollWidth > row.clientWidth + 1) failures.push('overflows: ' + row.textContent);
    };
    checkRow(views, compact);
    for (const row of [toolbar, tabs, one('.sidebar-create-actions'), one('.pinned-toggle'),
      ...sidebar.querySelectorAll('.folder-row, .sess-item > div:first-child')]) checkRow(row);
    if (sidebar.scrollWidth > sidebar.clientWidth) failures.push('sidebar overflows');
    for (const el of sidebar.querySelectorAll('.tab-btn, .pinned-toggle span')) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent!.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        if (new Set(Array.from(range.getClientRects()).map(r => r.top)).size > 1)
          failures.push('wrapped text: ' + node.textContent);
      }
    }
    if (compact) {
      for (const row of sidebar.querySelectorAll('.sess-meta')) checkRow(row);
      for (const tab of tabs.querySelectorAll('button:has(span)')) {
        if (!tab.title.includes(tab.textContent!.trim().match(/\d+$/)![0]) || tab.title !== tab.getAttribute('aria-label'))
          failures.push('missing tab count: ' + tab.title);
      }
      for (const button of views.querySelectorAll('button')) {
        if (!button.title || !button.getAttribute('aria-label') || button.innerText.trim())
          failures.push('icon-only view missing name or showing text: ' + button.textContent);
      }
      for (const name of sidebar.querySelectorAll<HTMLElement>('.folder-name, .sess-name')) {
        const range = document.createRange();
        const text = Array.from(name.childNodes).find(n => n.nodeType === Node.TEXT_NODE)!;
        range.setStart(text, 0);
        range.setEnd(text, Math.min(8, text.textContent!.length));
        if (range.getBoundingClientRect().width > name.clientWidth || name.title !== name.textContent!.trim())
          failures.push('name clipped too early or missing tooltip: ' + name.textContent);
      }
      if (!one('.group-summary').title || !one('.view-pill[aria-pressed="true"]')) failures.push('missing status');
    }
    return {width: sidebar.offsetWidth, failures};
  };
  for (const width of [phase === 'before' ? 160 : 196, 200, 240, 320]) {
    await page.evaluate(`localStorage.setItem('sidebar-width','${width}')`);
    await page.goto(base);
    await wait("document.querySelectorAll('.folder-node .sess-item').length === 3");
    await page.evaluate("[...document.querySelectorAll('.folder-node .sess-item')].find(e => e.textContent.includes('eval-nightly')).click()");
    await wait("!!document.querySelector('.folder-node .sess-item button[title][aria-label]:not(.sess-stop)')");
    await page.evaluate('document.fonts.ready.then(()=>true)');
    if (phase === 'after') {
      const measured = await page.evaluate(`(${layout.toString()})()`);
      assert.deepEqual(measured, {width, failures:[]});
      if (width < 240) {
        await page.clickEl('[popovertarget="sidebar-more"]');
        assert.equal(await page.evaluate("document.querySelectorAll('#sidebar-more:popover-open button').length"), 4);
        await page.s('Input.dispatchKeyEvent', {type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await page.s('Input.dispatchKeyEvent', {type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
        await wait("!document.querySelector(':popover-open')");
        await page.evaluate('document.activeElement.blur()');
      }
    }
    await page.shot(path.join(output, `${phase}-${width}.png`), {clip:{x:0,y:0,width,height:850}});
  }
  const mobile = await browser.newPage({width:390,height:780,mobile:true,scale:2});
  await mobile.goto(base + '/m');
  assert.ok(await mobile.evaluate("!!document.querySelector('button[aria-label=\"会话列表\"]')"));
  await mobile.evaluate(`[...document.querySelectorAll('button[aria-expanded="true"]')].find(e => e.textContent.includes('问题等你回答'))?.click()`);
  await mobile.shot(path.join(output, phase + '-mobile.png'));
  if (phase === 'after') {
    const setLanguage = async (language: string) => {
      const response = await fetch(base + '/api/profile', {
        method:'PATCH', headers:{Authorization:'Bearer ' + token, 'Content-Type':'application/json'},
        body:JSON.stringify({language}),
      });
      assert.equal(response.status, 200);
    };
    await setLanguage('en');
    try {
      await page.evaluate("localStorage.setItem('sidebar-width','160')");
      await page.setViewport(768, 850);
      await page.goto(base);
      await wait("!!document.querySelector('.sess-name') && document.querySelector('.tab-btn').title.startsWith('Sessions')");
      assert.deepEqual(await page.evaluate(`(${layout.toString()})()`), {width:196, failures:[]});
      await page.clickEl('[popovertarget="sidebar-more"]');
      await page.clickEl('#sidebar-more button:has([data-icon="key"])');
      await wait("!!document.querySelector('input[type=password]') && !document.querySelector(':popover-open')");
    } finally { await setLanguage('zh-CN'); }
  }
} finally { await browser.close(); }
