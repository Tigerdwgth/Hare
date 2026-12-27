import type { DesignContext } from './design-driver.mts';
import assert from 'node:assert/strict';

async function terminalChecks({page, click, wait, shot, setRelayOnline, before}: DesignContext) {
  // Shift+Insert invokes Chromium's native paste while xterm owns Ctrl+V.
  const { targetInfo } = await page.s('Target.getTargetInfo');
  const webOrigin = await page.evaluate('location.origin');
  await page.s('Browser.grantPermissions', {origin: webOrigin, browserContextId:targetInfo.browserContextId,
    permissions:['clipboardReadWrite', 'clipboardSanitizedWrite']});
  await page.evaluate(`(async()=>{const blob=await (await fetch('/favicon-32.png')).blob();
    await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);})()`);
  const toggleDirect = async (direct: boolean) => {
    if (!before) await click('.mobile-terminal-keys button[popovertarget]');
    const mode = direct ? '按键直达终端' : '输入框模式';
    await click('button[title^=' + JSON.stringify((before ? '当前：' : '') + mode) + ']');
  };
  await toggleDirect(false);
  await wait("document.activeElement.classList.contains('xterm-helper-textarea')");
  for (const type of ['rawKeyDown','keyUp'])
    await page.s('Input.dispatchKeyEvent', {type,key:'Insert',code:'Insert',modifiers:8,windowsVirtualKeyCode:45});
  await wait("document.body.innerText.includes('已插入')");
  await shot('mobile-image');
  await toggleDirect(true);
  const composer = "[...document.querySelectorAll('textarea[aria-label=\"终端输入框\"]')].find(el => el.clientWidth)";
  if (!before) {
    await page.evaluate(composer + '.focus()');
    await page.s('Input.insertText', { text: '草稿' });
    await wait(composer + ".value.includes('草稿')");
  }

  setRelayOnline(false);
  const offline = before ? "document.body.innerText.includes('连接中断，正在重连')" : "!!document.querySelector('.terminal-reconnect')";
  await wait(offline);
  if (!before) await wait(composer + '.disabled');
  await shot('mobile-disconnected');
  setRelayOnline(true);
  await wait('!(' + offline + ')');
  if (!before) await wait('!' + composer + '.disabled && ' + composer + ".value.includes('草稿')");
}

/** Run once per fresh design demo: this answers a question and launches a bash session. */
export default async function mobile(ctx: DesignContext) {
  const { page, click, wait, key, shot, before } = ctx;
  const has = (selector: string) => `!!document.querySelector(${JSON.stringify(selector)})`;
  const appears = (selector: string) => wait(has(selector));
  const disappears = (selector: string) => wait('!' + has(selector));
  const label = (text: string) => `button[aria-label=${JSON.stringify(text)}]`;
  const tap = async (selector: string, text?: string) => { await appears(selector); await click(selector, text); };
  const insert = (text: string) => page.s('Input.insertText', { text });
  const shotStage = async (name: string, selector: string) => { await appears(selector); await shot(name); };
  const menu = '.hare-sheet-up';
  await wait(`document.querySelectorAll('button[aria-label="会话操作"]').length === 6`);
  await shotStage('mobile-question', '[role=group] button[title]');
  await tap('[role=group] button', '只用 v3');
  await disappears('[role=group] button[title]');
  if (!before) await appears('div:has(> button[aria-label="eval-nightly"]) > .sess-msg-badge');
  await shotStage('mobile-sessions', label('文件夹操作 Project'));
  if (!before) {
    // Round the original 390px demo rows up to whole CSS pixels.
    const heightLimits = { 'shop-api': 69, 'train-rover': 71, notes: 59, 'docs-site': 69, 'shop-web': 71, 'eval-nightly': 59 };
    for (const [name, height] of Object.entries(heightLimits)) {
      const row = await page.evaluate(`(() => {
        const target = document.querySelector(${JSON.stringify(label(name))});
        const [title, metadata] = target.children;
        return { height: target.parentElement.getBoundingClientRect().height,
          gap: metadata.getBoundingClientRect().top - title.getBoundingClientRect().bottom,
          target: target.getBoundingClientRect().height };
      })()`);
      assert(row.gap >= 4 && row.height <= height && row.target >= 44, name + ': ' + JSON.stringify(row));
    }
  }
  await tap(label('开发机负载'));
  await shotStage('mobile-machines', 'div[aria-label="开发机负载"]');
  await tap(label('开发机负载'));
  await disappears('div[aria-label="开发机负载"]');
  await tap(label('新建文件夹'));
  await shotStage('mobile-folder-prompt', menu + ' input');
  await insert('Review'); await tap(menu + ' button', '创建');
  await appears(label('文件夹操作 Review'));
  await tap(label('文件夹操作 Project'));
  await shotStage('mobile-folder-actions', menu);
  await tap(menu + ' button span', '项目面板');
  const project = '[data-folder-project-panel]';
  await shotStage('mobile-project', project);
  const check = project + ' input[aria-label="做完了: Review the release notes"]';
  // The phone keeps todos and documents folded; a finished todo moves to the last fold
  const unfold = (title: string) => tap('.pp-fold[aria-label^="' + title + '"] > button');
  await unfold('待办'); await unfold('文档');
  await tap(check); await unfold('做完的'); await wait(`document.querySelector(${JSON.stringify(check)}).checked`);
  await tap(project + ' article button', 'README.md');
  await shotStage('mobile-document', '.annotation-body h1');
  await appears('.annotation-list');
  await tap(label('返回列表'));
  await appears('.project-page'); await unfold('文档');
  await tap(project + ' article a', 'Release notes');
  await shotStage('mobile-feishu-error', '[data-feishu-embed] [role=alert]');
  await tap(label('返回列表'));
  await appears('.project-page');
  await tap('.pp-head ' + label('返回'));
  await disappears(project);
  await tap('button[title="会话间消息"]');
  await shotStage('mobile-messages', '[data-thread-id]');
  const trainingThread = await page.evaluate(`[...document.querySelectorAll('[data-thread-id]')].find(row => row.textContent.includes('train-rover')).dataset.threadId`);
  await tap('[data-thread-id=' + JSON.stringify(trainingThread) + ']');
  await shotStage('mobile-thread', label('返回消息列表'));
  await tap(label('返回消息列表')); await appears(label('关闭消息'));
  await tap(label('关闭消息')); await disappears(label('关闭消息'));
  await tap(label('看板'));
  await shotStage('mobile-tasks', '[aria-label="任务列表"]');
  await tap('section[data-status=in_review] [data-task-id]');
  await shotStage('mobile-task-detail', label('返回任务列表'));
  await tap(label('返回任务列表')); await appears('[aria-label="任务列表"]');
  if (before) {
    // The original sheet has no Close control. Touch its exposed backdrop.
    await page.s('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints:[{x:12,y:56}]});
    await page.s('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints:[]});
  } else await tap(menu + ' button[aria-label="关闭"]');
  await disappears(menu);
  await tap(label(before ? '个人信息' : '设置'));
  await shotStage('mobile-profile', '#profile-nickname');
  await (before ? tap('button', '取消') : tap(label('关闭'))); await disappears('#profile-nickname');
  if (before) await tap(label('用量'));
  else {
    await tap('.mobile-header-more');
    await tap(menu + ' button', '用量');
  }
  await shotStage('mobile-usage', '.usage-rows');
  await tap(label('关闭')); await disappears('.usage-panel');
  await tap('div[aria-label="文件夹 Project"] button[title="在这里新建会话"]');
  const dialog = '[role=dialog]';
  await appears(dialog + ' select');
  // Native select popups are hosted outside the DOM in mobile Chrome.
  // Focus the real picker and use its keyboard type-ahead to select workbox.
  await page.evaluate(`document.querySelector('${dialog} select').focus()`);
  for (const type of ['keyDown','keyUp']) await page.s('Input.dispatchKeyEvent', {
    type, key:'w', code:'KeyW', windowsVirtualKeyCode:87, ...(type === 'keyDown' ? {text:'w'} : {}),
  });
  await wait(`document.querySelector('${dialog} select').value === 'workbox'`);
  await shot('mobile-create');
  await tap(dialog + ' button', 'bash');
  const directory = dialog + ' input[aria-label]';
  await tap(directory);
  await page.s('Input.dispatchKeyEvent', {type:'keyDown', key:'a', code:'KeyA', modifiers:2, windowsVirtualKeyCode:65});
  await page.s('Input.dispatchKeyEvent', {type:'keyUp', key:'a', code:'KeyA', modifiers:2, windowsVirtualKeyCode:65});
  await insert('/missing-demo-directory');
  await tap(dialog + ' button', '在这里启动');
  await shotStage('mobile-directory-error', dialog + ' [role=alert]');
  await tap(dialog + ' button[title]');
  await wait(`document.querySelector(${JSON.stringify(directory)}).value.endsWith('/shop')`);
  await tap(dialog + ' button', '在这里启动');
  const composer = 'textarea[aria-label]:not(.xterm-helper-textarea)';
  await appears(composer);
  await wait(`document.title.includes('shop · workbox')`);
  await tap(composer); await insert('printf mobile-review');
  await key('Enter'); await wait(`document.querySelector(${JSON.stringify(composer)}).value === ''`);
  await wait(`document.querySelector('.xterm-rows').innerText.includes('mobile-reviewalice@workbox')`);
  await shotStage('mobile-terminal', 'button[title=Escape]');
  await tap(label('会话列表'));
  await shotStage('mobile-drawer', label('文件夹操作 Project'));
  if (!before) {
    const search = 'input[type=search]';
    await tap(search); await insert('notes');
    await wait(`document.querySelectorAll('button[aria-label="会话操作"]').length === 1`);
    await shot('mobile-search');
    await tap(label('会话操作'));
    await shotStage('mobile-session-actions', menu);
    await key('Escape'); await disappears(menu);
    await tap(label('notes')); await wait(`document.title.includes('notes')`);
    await terminalChecks(ctx);
  } else {
    // Open the menu belonging to notes via its visible session name.
    await tap('div', 'notes');
    await wait(`document.title.includes('notes')`);
    await tap(label('会话列表'));
    const index = await page.evaluate(`(() => { const row = [...document.querySelectorAll('button[aria-label="会话操作"]')].find(b => b.parentElement.textContent.includes('notes')).parentElement;
      return [...row.parentElement.children].indexOf(row) + 1; })()`);
    await tap(`div:nth-child(${index}) > button[aria-label="会话操作"]`);
    await shotStage('mobile-session-actions', menu);
    await tap(menu + ' button', '取消'); await disappears(menu);
    await tap(label('会话列表'));
    await terminalChecks(ctx);
  }
}
