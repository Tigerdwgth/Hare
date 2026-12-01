import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DesignContext } from './design-driver.mts';

const folder = '.folder-row[aria-label="文件夹 Project"]';
const row = (name: string) => '.sess-item:has(.sess-name[title="' + name + '"])';
const visibleComposer = 'textarea[aria-label="终端输入框"]';

async function pointer(ctx: DesignContext, selector: string, button: 'right' | 'none') {
  const {page} = ctx;
  await ctx.wait('!!document.querySelector(' + JSON.stringify(selector) + ')');
  await page.evaluate('Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>undefined)))');
  const [x,y] = await page.evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)});
    e.scrollIntoView({block:'nearest'}); const r=e.getBoundingClientRect(); return [r.left+8,r.top+r.height/2] })()`);
  await page.s('Input.dispatchMouseEvent', {type:'mouseMoved', x, y});
  if (button === 'right') {
    for (const type of ['mousePressed','mouseReleased']) {
      await page.s('Input.dispatchMouseEvent', {type, x, y, button, clickCount:1});
    }
    await ctx.wait('!!document.querySelector("[role=menu]")');
    await page.evaluate('Promise.all(document.querySelector("[role=menu]").getAnimations().map(a=>a.finished))');
  }
}

async function fill(ctx: DesignContext, selector: string, value: string) {
  await ctx.click(selector);
  await ctx.page.s('Input.dispatchKeyEvent', {type:'keyDown', key:'a', code:'KeyA', modifiers:2, windowsVirtualKeyCode:65});
  await ctx.page.s('Input.dispatchKeyEvent', {type:'keyUp', key:'a', code:'KeyA', modifiers:2, windowsVirtualKeyCode:65});
  await ctx.page.s('Input.insertText', {text:value});
  assert.equal(await ctx.page.evaluate('document.activeElement.value'), value);
}

async function fileNotes(ctx: DesignContext, filed: boolean) {
  // The DOM updates optimistically; reload only after the relay has acknowledged the move.
  const signal = AbortSignal.timeout(12000);
  let sent = false;
  const ack = Promise.withResolvers<void>();
  const unsubscribeSent = ctx.page.on('Network.webSocketFrameSent', ({response}) => {
    const message = JSON.parse(response.payloadData);
    if (message.type !== 'move_session') return;
    if (message.sessionId !== 'notes' || message.machineId !== 'workbox' || Boolean(message.folderId) !== filed) {
      ack.reject(new Error('The folder action selected the wrong session'));
    }
    sent = true;
  });
  const unsubscribeReceived = ctx.page.on('Network.webSocketFrameReceived', ({response}) => {
    const message = JSON.parse(response.payloadData);
    if (!sent || message.machineId !== 'workbox') return;
    const matches = (s: {sessionId: string; folderId?: string}) => s.sessionId === 'notes' && Boolean(s.folderId) === filed;
    if (message.type === 'active_sessions' && message.sessions.some(matches)) ack.resolve();
    if (message.type === 'active_sessions_delta' && message.changes.some(([,s]) => matches(s))) ack.resolve();
  });
  const timedOut = () => ack.reject(new Error('The relay did not acknowledge filing notes'));
  signal.addEventListener('abort', timedOut, {once:true});
  try { await Promise.all([ctx.click('[role=menuitem]',filed ? 'Project' : '移出文件夹'),ack.promise]); }
  finally { unsubscribeSent(); unsubscribeReceived(); signal.removeEventListener('abort',timedOut); }
}

export default async function workspace(ctx: DesignContext) {
  const {page, wait, click, key, shot, go, before} = ctx;
  await wait('!!document.querySelector(' + JSON.stringify(row('shop-api')) + ')');
  for (const [session, destination] of [['shop-api','Project'],['notes','移出文件夹']]) {
    const filed = await page.evaluate('!!document.querySelector(' + JSON.stringify('.folder-children ' + row(session)) + ')');
    if (filed !== (session === 'shop-api')) {
      await pointer(ctx,row(session),'right');
      await click('[role=menuitem]',destination);
      await wait('!!document.querySelector(' + JSON.stringify((filed ? '.unfiled-list ' : '.folder-children ') + row(session)) + ')');
    }
  }
  await shot('workspace');
  const inputs = '[role=dialog] input[aria-invalid]';
  await pointer(ctx,folder,'none');
  await click(folder+' .folder-launch');
  await wait('!!document.querySelector("[role=dialog] select")');
  await click('[role=dialog] button','bash');
  await shot('folder-launch');
  await fill(ctx,inputs,path.join(ctx.demoDir,'does-not-exist'));
  await click('[role=dialog] button','在这里启动');
  await wait('document.querySelector("[role=alert]")?.textContent.includes("目录")');
  await shot('launch-directory-error');
  await key('Escape');
  if (before && await page.evaluate('!!document.querySelector("[role=dialog]")')) {
    await click('[role=dialog] button','取消');
  }
  await wait('!document.querySelector("[role=dialog]")');

  await click(row('eval-nightly')+' .sess-name');
  await wait('document.title.includes("eval-nightly") && document.title.startsWith("●")');
  await click(row('shop-api')+' .sess-name');
  await wait('document.title.includes("shop-api") && !document.title.startsWith("●")');
  await wait('!!document.querySelector(".xterm-screen")');
  await shot('terminal');

  await pointer(ctx,row('notes'),'right');
  await shot('session-menu');
  await fileNotes(ctx,true);
  // Reopen the workspace to verify the persisted placement and its authoritative row order.
  await go('/');
  await wait('!!document.querySelector(".folder-children .sess-name[title=notes]")');
  await pointer(ctx,row('notes'),'right');
  await fileNotes(ctx,false);
  await wait('!!document.querySelector(".unfiled-list .sess-name[title=notes]")');
  await click(row('notes')+' .sess-name');
  await wait('document.title.includes("notes")');
  await click('.tab-btn[aria-label^="历史"]');
  await wait('!!document.querySelector(".hist-item")');
  await pointer(ctx,'.hist-item:has(button[title="claude --resume shop-api"])','none');
  await shot('history');
  if (!before) {
    await fill(ctx,'input[type=search]','idempotency');
    await wait('document.querySelectorAll(".hist-item").length === 1');
  }
  await click('.hist-btn[title="claude --resume shop-api"]');
  await wait('document.title.includes("shop-api")');
  await click('.tab-btn[aria-label^="会话"]');
  if (!before) {
    await fill(ctx,'input[type=search]','notes');
    await wait('document.querySelectorAll(".sess-item").length === 1');
  }
  await click(row('notes')+' .sess-name');
  await wait('document.title.includes("notes")');
  const marker = path.join(ctx.demoDir,'composer-' + ctx.width + (ctx.dark ? '-dark' : '-light'));
  await fs.rm(marker,{force:true});
  await click(visibleComposer);
  await page.s('Input.insertText', {text:"printf verified > '"+marker+"'"});
  await click('button[title^="回车："]');
  const until = Date.now() + 10000;
  while (!existsSync(marker)) {
    assert(Date.now()<until,'The private shell did not receive the submitted line');
    await sleep(80);
  }
  assert.equal(await fs.readFile(marker,'utf8'),'verified');

  const {targetInfo} = await page.s('Target.getTargetInfo');
  await page.s('Browser.grantPermissions',{origin:ctx.base,browserContextId:targetInfo.browserContextId,
    permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
  await click(visibleComposer);
  await page.evaluate(`(async () => { const canvas=document.createElement('canvas'); canvas.width=48; canvas.height=32;
    const g=canvas.getContext('2d'); g.fillStyle='#36577d'; g.fillRect(0,0,48,32);
    const png=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    await navigator.clipboard.write([new ClipboardItem({'image/png':png})]); })()`);
  for (const type of ['keyDown','keyUp']) await page.s('Input.dispatchKeyEvent',{type,key:'v',code:'KeyV',modifiers:2,windowsVirtualKeyCode:86});
  await wait('!!document.querySelector("[role=listitem][data-status=ready]")');
  await shot('attachment');
  await click('[role=listitem] button[aria-label^="移除"]');
  await wait('!document.querySelector("[role=listitem][data-status]")');

  await go('/');
  await wait('!!document.querySelector(' + JSON.stringify(folder) + ')');
  const handle = await page.evaluate(`(() => {const e=[...document.querySelectorAll('div')].find(e=>e.style.cursor==='col-resize');const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+20}})()`);
  await page.s('Input.dispatchMouseEvent',{type:'mousePressed',...handle,button:'left',clickCount:1});
  await page.s('Input.dispatchMouseEvent',{type:'mouseMoved',x:196,y:handle.y,buttons:1});
  await page.s('Input.dispatchMouseEvent',{type:'mouseReleased',x:196,y:handle.y,button:'left',clickCount:1});
  await wait('!!document.querySelector(".sidebar-compact")');
  await shot('sidebar-compact');
  await click('button[title="折叠侧边栏"]');
  await wait('!!document.querySelector("button[title=展开侧边栏]")');
  await shot('sidebar-rail');
  await click('button[title="展开侧栏，看「历史」"]');
  await wait('!!document.querySelector(".hist-item")');

  await go('/');
  await pointer(ctx,folder,'none');
  await click(folder+' .folder-launch');
  const machine = '[role=dialog] select';
  await wait('!!document.querySelector("[role=dialog] select option[value=workbox]")');
  const target = await page.evaluate(`[...document.querySelector(${JSON.stringify(machine)}).options].find(o=>!o.selected&&!o.disabled).value`);
  await page.evaluate(`document.querySelector(${JSON.stringify(machine)}).focus()`);
  await key((await page.evaluate(`document.querySelector(${JSON.stringify(machine)}).selectedIndex`)) === 0 ? 'ArrowDown' : 'ArrowUp');
  await wait('document.querySelector("[role=dialog] select").value===' + JSON.stringify(target));
  const cwd = await fs.mkdtemp(path.join(ctx.demoDir,target,'alice','workspace-'));
  await click('[role=dialog] button','bash');
  await fill(ctx,inputs,cwd);
  await click('[role=dialog] button','在这里启动');
  await wait('!document.querySelector("[role=dialog]")');
  const newSession = row(path.basename(cwd));
  await wait('!!document.querySelector(' + JSON.stringify('.folder-children '+newSession) + ')');
  assert.equal(await page.evaluate('document.querySelector(' + JSON.stringify(newSession+' .sess-machine') + ').textContent'),target);
  await pointer(ctx,newSession,'none');
  const endDialog = page.on('Page.javascriptDialogOpening',async ({message})=>{
    assert(message.includes(path.basename(cwd)) && message.includes(target),'The confirmation must identify the shell created in this run');
    await page.s('Page.handleJavaScriptDialog',{accept:true});
  });
  try { await click(newSession+' .sess-stop'); await wait('!document.querySelector(' + JSON.stringify(newSession) + ')'); }
  finally { endDialog(); }
  ctx.setRelayOnline(false);
  const offline = '[role=status][title="连接中断，正在重连…"]';
  try {
    await wait('!!document.querySelector(' + JSON.stringify(offline) + ')');
    await shot('disconnected');
  } finally { ctx.setRelayOnline(true); }
  await wait('!document.querySelector(' + JSON.stringify(offline) + ')');
  await click(row('shop-api')+' .sess-name');
  await wait('document.title.includes("shop-api")');
}
