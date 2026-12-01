#!/usr/bin/env node
// 官网界面图：对着 demo-env.js 起的演示环境，用无头 Chrome 拍真实前端。
//   node shots.js <demoDir> <outDir>
// 不改页面上的任何东西。界面一律按 title / aria-label 定位元素、在页面里调 click()（cdp.js 的 clickEl），
// 绝不按坐标点 —— 点错一个按钮（例如「新建会话」）就会开出真实的登录 shell，把主机名拍进去。
// 拍完用 cwebp 转成 WebP 放进 website/assets/img/screenshots/（命令见 website/README.md）。
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { launch, sleep } = require('./cdp');

const [DEMO, OUT] = process.argv.slice(2);
if (!DEMO || !OUT) { console.error('usage: node shots.js <demoDir> <outDir>'); process.exit(1); }

(async () => {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(DEMO, 'state.json'), 'utf8'));
  const base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(OUT, { recursive: true });
  const b = await launch();

  async function open(opts, url, wait = 6000) {
    const p = await b.newPage(opts);
    await p.goto(`${base}/favicon-32.png`, 300);          // 先落到同源页面上，才能写 localStorage
    // 新建表单的上次选择记成 workbox；会话列表始终显示全部机器
    await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme', 'dark'); localStorage.setItem('hare:locale', 'zh-CN'); localStorage.setItem('preferredMachine', 'workbox'); 1`);
    await p.goto(base + url, wait);
    await sleep(400);
    if (opts.mobile) assert.equal(await p.evaluate(`!!document.querySelector('button[aria-label="会话列表"]')`), true, 'Mobile route must render MobileShell');
    return p;
  }
  const D = { width: 1360, height: 850, scale: 2 };
  const M = { width: 390, height: 780, scale: 3, mobile: true };
  const pill = (name) => `button.view-pill[aria-label="${name}"]`;

  // ① 有一个 agent 的提问还没人答时：桌面终端（zmx 会话 shop-api）+ 手机提问卡片
  const p = await open(D, `/?open=${encodeURIComponent('workbox::shop-api')}`);
  await p.shot(path.join(OUT, 'desktop-terminal.png'));
  const q = await open(M, '/m', 5000);
  await q.shot(path.join(OUT, 'mobile-question.png'));
  await q.close();
  // ② 在页面上点选项回答这个问题（真实交互），之后的图里就没有提问浮层了。
  //    选项按钮没有自己的 aria-label：用提问卡片的 aria-label 限定范围，再认按钮的完整文字
  await p.clickEl('[role="group"][aria-label="gpubox1/eval-nightly 的提问"] button', '只用 v3');
  await sleep(2500);
  await p.clickEl(pill('文档'));
  await sleep(2000);
  await p.clickEl('button[data-doc-path="docs/checkout-idempotency.md"]');
  await sleep(5000);
  await p.shot(path.join(OUT, 'desktop-docs.png'));
  await p.clickEl(pill('看板'));
  await sleep(2500);
  await p.shot(path.join(OUT, 'desktop-board.png'));
  await p.clickEl(pill('像素'));
  await sleep(10000);
  await p.shot(path.join(OUT, 'desktop-town.png'));
  if (p.logs.length) console.log('console:', JSON.stringify(p.logs.slice(0, 8)));
  await p.close();
  // ③ 手机：会话列表（全部开发机）与终端（zmx 会话 train-rover）
  const l = await open(M, '/m', 5000);
  await sleep(1500);
  await l.shot(path.join(OUT, 'mobile-list.png'));
  await l.close();
  const t = await open(M, `/m?open=${encodeURIComponent('gpubox1::train-rover')}`, 7000);
  await t.shot(path.join(OUT, 'mobile-terminal.png'));
  await t.close();
  await b.close();
  console.log('done:', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
