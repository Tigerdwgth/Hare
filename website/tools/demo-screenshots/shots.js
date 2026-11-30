#!/usr/bin/env node
// 官网界面图：对着 demo-env.js 起的演示环境，用无头 Chrome 拍真实前端。
//   node shots.js <demoDir> <outDir>
// 应用现用的图标（/usagi.png）不是项目自有素材，截图时把页面上的这张图换成官网的自绘兔子标志；
// 除此之外不改页面上的任何东西。拍完用任意工具把 PNG 转成 WebP 放进 website/assets/img/screenshots/。
const fs = require('node:fs');
const path = require('node:path');
const { launch, sleep } = require('./cdp');

const [DEMO, OUT] = process.argv.slice(2);
if (!DEMO || !OUT) { console.error('usage: node shots.js <demoDir> <outDir>'); process.exit(1); }
const LOGO = fs.readFileSync(path.resolve(__dirname, '../../assets/img/icon-512.png')).toString('base64');

(async () => {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(DEMO, 'state.json'), 'utf8'));
  const base = `http://127.0.0.1:${port}`;
  fs.mkdirSync(OUT, { recursive: true });
  const b = await launch();

  async function open(opts, url, wait = 6000) {
    const p = await b.newPage(opts);
    await p.goto(`${base}/favicon-32.png`, 300);          // 先落到同源页面上，才能写 localStorage
    await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme', 'dark'); 1`);
    await p.goto(base + url, wait);
    await p.evaluate(`(() => {
      const src = 'data:image/png;base64,${LOGO}';
      const swap = () => document.querySelectorAll('img').forEach((i) => { if (i.getAttribute('src') === '/usagi.png') { i.src = src; i.style.imageRendering = 'pixelated'; } });
      swap();
      new MutationObserver(swap).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
      return 1;
    })()`);
    await sleep(400);
    return p;
  }
  const D = { width: 1360, height: 850, scale: 2 };
  const M = { width: 390, height: 780, scale: 3, mobile: true };

  // ① 有一个 agent 的提问还没人答时：桌面终端 + 手机提问卡片
  const p = await open(D, `/?open=${encodeURIComponent('workbox::shop-api')}`);
  await p.shot(path.join(OUT, 'desktop-terminal.png'));
  const q = await open(M, '/m', 5000);
  await q.shot(path.join(OUT, 'mobile-question.png'));
  await q.close();
  // ② 在页面上点选项回答这个问题（真实交互），之后的图里就没有提问浮层了
  await p.clickText('只用 v3');
  await sleep(2500);
  await p.clickText('📚 文档');
  await sleep(2000);
  await p.clickText('checkout-idempotency.md', 'button, a, li, [role=treeitem], [role=button], div');
  await sleep(5000);
  await p.shot(path.join(OUT, 'desktop-docs.png'));
  await p.clickText('📋 看板');
  await sleep(2500);
  await p.shot(path.join(OUT, 'desktop-board.png'));
  await p.clickText('🎮 像素');
  await sleep(10000);
  await p.shot(path.join(OUT, 'desktop-town.png'));
  if (p.logs.length) console.log('console:', JSON.stringify(p.logs.slice(0, 8)));
  await p.close();
  // ③ 手机：会话列表与终端
  const l = await open(M, '/m', 5000);
  await l.clickText('workbox');
  await sleep(1500);
  await l.shot(path.join(OUT, 'mobile-list.png'));
  await l.close();
  const t = await open(M, `/m?open=${encodeURIComponent('gpubox1::train-rover')}`, 7000);
  await t.shot(path.join(OUT, 'mobile-terminal.png'));
  await t.close();
  await b.close();
  console.log('done:', OUT);
})().catch((e) => { console.error(e); process.exit(1); });
