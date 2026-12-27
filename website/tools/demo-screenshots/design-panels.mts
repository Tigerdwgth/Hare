import type { DesignContext } from './design-driver.mts';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

async function projects(ctx: DesignContext) {
  const { click, wait, page, shot } = ctx;
  const project = '[data-folder-project-panel]';
  if (ctx.mobile) {
    await click('button[aria-label="文件夹操作 Project"]');
    await wait('document.querySelector(".hare-sheet-up")');
    await page.evaluate('Promise.all(document.querySelector(".hare-sheet-up").getAnimations().map(a => a.finished)).then(() => true)');
    await click('.hare-sheet-up button span', '项目面板');
  } else {
    await click('.folder-row[aria-label="文件夹 Project"] button[aria-label="项目面板"]');
  }
  await wait('document.querySelector(".project-page .pp-head h2")?.textContent === "Project"');
  await shot('project');
  if (ctx.mobile) await click('.pp-foot button', '添加');
  await click('.pp-add textarea');
  await page.s('Input.insertText', {text: 'Check layout'});
  await click('.pp-add button', '添加');
  // The phone keeps todos and documents folded; finished todos are folded everywhere
  const unfold = (title: string) => click('.pp-fold[aria-label^="' + title + '"] > button');
  if (ctx.mobile) { await unfold('待办'); await unfold('文档'); }
  const checkbox = project + ' input[aria-label="做完了: Check layout"]';
  await click(checkbox);
  await unfold('做完的');
  await wait('document.querySelector(' + JSON.stringify(checkbox) + ')?.checked');
  await click(project + ' .pp-more[aria-label*="Check layout"]');
  await click(ctx.mobile ? '.hare-sheet-up button' : '[role=menuitem]', '删除');
  await wait('!document.querySelector(' + JSON.stringify(checkbox) + ')');
  await click(project + ' article .pp-doc', 'README.md');
  await wait('document.querySelector(".md-body p")');
  await shot('local-document');
  await page.evaluate(`(() => {
    const text = document.querySelector('.md-body p').firstChild;
    const range = document.createRange(); range.setStart(text, 0); range.setEnd(text, 4);
    const selection = document.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  })()`);
  await click('.annotation-float');
  await click('.annotation-list textarea[aria-label="批注"]');
  await page.s('Input.insertText', {text: 'Check the release date.'});
  await click('.annotation-list form button', '添加');
  await wait('document.querySelector(".annotation-comment p")?.textContent === "Check the release date."');
  await shot('annotation');
  await click('.annotation-comment button', '删除条目');
  await wait('!document.querySelector(".annotation-comment p")');
  await click('.folder-document-header button[aria-label="返回列表"]');
  await click(project + ' article a', 'Release notes');
  await wait('document.querySelector("[data-feishu-embed] [role=alert]")?.textContent.includes("尚未配置飞书应用")');
  await shot('feishu-unconfigured');
  await click('.folder-document-header button[aria-label="返回列表"]');
  await click(ctx.mobile ? '.pp-head button[aria-label="返回"]' : '.doc-tab-close');
  await wait('!document.querySelector("[data-folder-project-panel]")');
}

async function usage(ctx: DesignContext) {
  const { click, wait, shot } = ctx;
  await click('button[aria-label="用量"]');
  await wait('document.querySelector(".usage-expand[title=workbox]")');
  await shot('usage-summary');
  await click('.usage-expand[title="workbox"]');
  await wait('document.querySelector(".usage-detail svg")');
  await shot('usage-detail');
  await click('.usage-switch button', '按 harness');
  await wait('document.querySelector(".usage-row-name strong")?.textContent === "Codex"');
}

async function openMachines({ click, wait }: DesignContext) {
  await click('button[aria-label="设置"]');
  await wait("!!document.querySelector('[role=dialog] [role=tab]')");
  await click('[role=tab]', '管理');
  await click('[role=dialog] button', '管理开发机');
}

async function answer(ctx: DesignContext) {
  const group = '[role="group"][aria-label$="的提问"]';
  // Each pass answers a real daemon question. Restore the fixture for the next viewport.
  await ctx.wait('document.querySelector(' + JSON.stringify(group) + ')');
  await ctx.shot('agent-question');
  if (!ctx.mobile) {
    await openMachines(ctx);
    await ctx.wait('document.querySelector("[data-machine=workbox]")');
    await ctx.shot('pending-question-modal');
    if (ctx.before) await ctx.click('.hare-pop button', '关闭');
    else await ctx.key('Escape');
    await ctx.wait('!document.querySelector("[data-machine=workbox]")');
    await ctx.click('button[aria-label="设置"]');
    await ctx.wait('document.querySelector(".hare-pop")?.textContent.includes("外观")');
    await ctx.shot('pending-question-settings');
    // On the original compact desktop the card covers Close; use the modal backdrop.
    if (ctx.before) {
      for (const type of ['mousePressed','mouseReleased']) await ctx.page.s('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,x:50,y:50});
    } else {
      await ctx.click('.hare-pop button','关闭');
    }
    await ctx.wait('!document.querySelector(".hare-pop")');
  }
  await ctx.click(group + ' button', '只用 v3');
  await ctx.wait('!document.querySelector(' + JSON.stringify(group) + ')');
}

function seedNextQuestion(ctx: DesignContext) {
  const base = path.join(ctx.demoDir, 'gpubox1');
  const home = path.join(base, 'alice');
  const env = { HOME: home, HARE_HOME: path.join(home, '.hare'), PATH: process.env.PATH,
    ZMX_SESSION: 'eval-nightly', ZMX_DIR: path.join(base, 'z') };
  const cli = fileURLToPath(new URL('../../../bin/cli.js', import.meta.url));
  execFileSync(process.execPath, [cli, 'msg', 'ask', '-m', '评测结果里有 v2 和 v3 两个划分，对比表用哪一个？', '--options','只用 v3|v2 和 v3 都列|先只出 v2', '--json'], {env, stdio:['ignore','pipe','pipe']});
}

async function machines(ctx: DesignContext) {
  const {page, click, wait, shot} = ctx;
  const paused = new Promise<string>(resolve => {
    page.on('Fetch.requestPaused', (request: { requestId: string }) => resolve(request.requestId));
  });
  await page.s('Fetch.enable', {patterns:[{urlPattern:ctx.base + '/api/machines'}]});
  await openMachines(ctx);
  const requestId = await paused;
  await wait('/(读取|加载)中…/.test(document.body.innerText)');
  await shot('machines-loading');
  await page.s('Fetch.failRequest', {requestId,errorReason:'InternetDisconnected'});
  await page.s('Fetch.disable');
  await wait('document.body.innerText.includes("连接失败")');
  await shot('machines-error');
  if (ctx.before) {
    await click('.hare-pop button', '关闭');
    await openMachines(ctx);
  } else {
    await click('[role=alert] button', '重试');
  }
  await wait('document.querySelector("[data-machine=workbox]")');
  await shot('machine-list');
  if (ctx.before) await click('.hare-pop button', '关闭');
  else await ctx.key('Escape');
  await wait('!document.querySelector("[data-machine=workbox]")');
}

export default async function panels(ctx: DesignContext) {
  const { page, wait, click, shot, key } = ctx;
  await answer(ctx);
  try {
    await projects(ctx);
    await usage(ctx);
    if (ctx.mobile) return; // Mobile list, threads and task drill-down are exercised in design-mobile.mts.
    await click('button.sidebar-btn[aria-label^="消息"]');
    await wait('document.querySelector(".msg-thread-row")');
    // Sender and recipient are separate terminal links. Tap the actual message preview.
    await click('.msg-thread-row > div > div:last-child > span:first-child');
    await wait('document.querySelector(".msg-thread-row[aria-expanded=true]")');
    await shot('message-thread');
    await click('[aria-label="会话间消息"] button', '失败的');
    await wait('!document.querySelector(".msg-thread-row")');
    await shot('message-empty');
    await click('[aria-label="会话间消息"] button', ctx.before ? '全部' : '清除筛选');
    await wait('document.querySelector(".msg-thread-row")');
    await key('Escape');
    await wait('!document.querySelector("[aria-label=会话间消息]")');
    await click('button[aria-label="看板"]');
    await wait('document.querySelector("[data-column=todo] .task-title")');
    await shot('task-board');
    await click('[data-column="todo"] .task-card:first-child .task-title');
    await wait('document.querySelector("button[aria-label=关闭任务抽屉]")');
    await shot('task-details');
    await key('Escape');
    await wait('!document.querySelector("button[aria-label=关闭任务抽屉]")');
    await machines(ctx);
    const point = await page.evaluate(`(() => {
      const e = [...document.querySelectorAll('.sess-name')].find(el => el.textContent.trim().includes('shop-web'));
      e.scrollIntoView({block:'nearest'}); const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`);
    for (const type of ['mousePressed','mouseReleased']) await page.s('Input.dispatchMouseEvent',{type,button:'right',clickCount:1,...point});
    await click('[role="menuitem"]', '迁移到…');
    await wait('document.querySelector(".migrate-candidate")');
    await shot('migration-target');
    await key('Escape');
    await wait('!document.querySelector(".migrate-overlay")');
    await ctx.go('/?open=workbox%3A%3Aarchived');
    await wait('document.querySelector(".hare-slide-in-right")');
    await shot('session-missing-notice');
    if (ctx.before) await click('.hare-slide-in-right');
    else {
      await page.evaluate('document.querySelector(".hare-slide-in-right").focus()');
      await key('Enter');
    }
    await wait('!document.querySelector(".hare-slide-in-right")');
  } finally { seedNextQuestion(ctx); }
}
