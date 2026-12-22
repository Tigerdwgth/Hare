// 文档面板交互的实测：真 relay + 真 daemon + 真 zmx 会话 + 真 Chrome，项目里约 100 篇文档、一篇几千行的长文、一个 MB 级 HTML 报告。
//
//   node website/tools/perf/docs.mts [--rtt 200] [--cpu 4] [--only a,b] [--output results.json]
//
// --rtt：浏览器与 relay 之间的往返毫秒数（HTTP 与 WebSocket 都经一个延迟代理；首屏加载完才开始加）。
// --cpu：Chrome 的 CPU 降速倍数（4 ≈ 普通笔记本 / 手机）。
// 每一步在页面里计时：从点下去到内容画出来（ms）、点下去后面板第一次有变化（feedback）、长任务、布局抖动、空白帧、
// 发给 relay 的消息数。数字随机器负载波动，比较两份代码时在同一台机器上交替跑。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { startAnnotationDemo } from '../../../tests/helpers/annotation-demo.mts';
import { serveFrontend } from '../../../tests/helpers/serve-frontend.mts';
import cdp from '../demo-screenshots/cdp.js';
import { writeProject } from './docs-fixture.mts';
import { INSTRUMENT } from './docs-page.mts';

const { values: args } = parseArgs({ options: { rtt: { type: 'string', default: '0' }, cpu: { type: 'string', default: '1' }, only: { type: 'string' }, output: { type: 'string' } } });
const rtt = Number(args.rtt);
const only = args.only?.split(',');

/** 浏览器与 relay 之间的代理：每个方向各压 delay 毫秒，字节顺序不变。 */
async function delayProxy(port: number) {
  const state = { delay: 0 };
  const sockets = new Set<net.Socket>();
  const pipe = (from: net.Socket, to: net.Socket) => {
    let last = 0;
    const later = (fn: () => void) => {
      const at = Math.max(last, performance.now() + state.delay);
      last = at;
      setTimeout(fn, at - performance.now());
    };
    from.on('data', chunk => later(() => to.write(chunk)));
    from.on('end', () => later(() => to.end()));
    from.on('close', () => later(() => to.destroy()));
    from.on('error', () => {});
  };
  const server = net.createServer(client => {
    client.setNoDelay(true);
    const upstream = net.connect(port, '127.0.0.1');
    upstream.setNoDelay(true);
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  return {
    state, port: (server.address() as net.AddressInfo).port,
    /** 掐断所有连接：浏览器随后自己重连。 */
    drop() { for (const s of sockets) s.destroy(); },
    close() { this.drop(); server.close(); },
  };
}

const demo = await startAnnotationDemo();
const results: Record<string, unknown> = {};
let browser: Awaited<ReturnType<typeof cdp.launch>> | undefined;
let proxy: Awaited<ReturnType<typeof delayProxy>> | undefined;
let pushing: ReturnType<typeof setInterval> | undefined;
try {
  const files = writeProject(demo.project);
  execFileSync('git', ['init', '-q', demo.project]);
  execFileSync('git', ['-C', demo.project, 'add', '-A']);
  execFileSync('git', ['-C', demo.project, '-c', 'user.name=alice', '-c', 'user.email=alice@example.com', 'commit', '-qm', 'docs']);
  demo.h.owners.setOwner('workbox', 'second', 'alice');
  demo.h.owners.setOwner('workbox', 'busy', 'alice');
  demo.iso.start('cc-second', ['/bin/sh'], { cwd: demo.project, env: demo.env });
  demo.iso.start('cc-busy', ['/bin/sh', '-c', 'while :; do seq 1 200; sleep 0.05; done'], { cwd: demo.project, env: demo.env });
  await serveFrontend(demo.h.server, demo.dir);
  proxy = await delayProxy(demo.h.port);
  const origin = `http://127.0.0.1:${proxy.port}`;
  browser = await cdp.launch();
  const page = await browser.newPage({ width: 1600, height: 900, scale: 1 });
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
  const wait = async (condition: string, ms = 20000) => {
    const end = Date.now() + ms;
    while (!(await page.evaluate(`Boolean(${condition})`))) {
      if (Date.now() > end) throw new Error(`Timed out: ${condition}\n${await page.evaluate('document.body.innerText.slice(0, 1500)')}`);
      await cdp.sleep(30);
    }
  };
  /** 在页面里做 action，等到 done 成立并画出来，再观察 settle 毫秒。 */
  const measure = (action: string, done: string, settle = 600) =>
    page.evaluate(`docsBench.measure(() => { ${action} }, () => ${done}, ${settle})`);
  const run = async (name: string, fn: () => Promise<unknown>) => {
    if (only && !only.includes(name)) return;
    try { results[name] = await fn(); } catch (error) { results[name] = { failed: String(error).slice(0, 200) }; process.exitCode = 1; }
    console.log(name.padEnd(20), JSON.stringify(results[name]));
  };
  const click = (sel: string) => `document.querySelector(${JSON.stringify(sel)}).click()`;
  const row = (rel: string) => `docsBench.click('[data-doc-path="${rel}"]')`;
  const tab = (name: string) => `docsBench.tab(${JSON.stringify(name)})`;
  const title = (text: string) => `docsBench.q('.md-body h1')?.textContent === ${JSON.stringify(text)}`;
  const openSession = async (id: string) => {
    await page.evaluate(`location.hash = 'open=' + encodeURIComponent('workbox::${id}')`);
    await wait(`document.title.includes('${id}')`);
  };

  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: demo.h.jwts.alice, 'hare:locale': 'zh-CN', viewMode: 'terminal' })})`);
  await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
  await wait("document.title.includes('review') && document.querySelector('.xterm-rows')");
  await cdp.sleep(4000);   // 首屏忙完，空闲时的预取也过去了
  proxy.state.delay = rtt / 2;
  await page.s('Emulation.setCPUThrottlingRate', { rate: Number(args.cpu) });

  // a. 打开面板 → 清单 → 第一篇
  await run('openPanel', () => measure("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '文档').click()", "docsBench.q('[data-doc-path]')"));
  await run('openDoc', () => measure(row('docs/guide-001.md'), title('Guide 1')));
  // b. 从清单再开一篇、文内链接、退回、标签之间切换、关掉再打开
  await run('openSecond', async () => {
    await page.evaluate(tab('list'));
    return measure(row('docs/guide-002.md'), title('Guide 2'));
  });
  await run('followLink', () => measure("docsBench.q('[data-doc-scroll]').scrollTop = 40; " + "docsBench.q('.md-body a[data-doc-link]').click()", title('Guide 3')));
  await run('goBack', async () => ({
    ...await measure(`docsBench.click('button[aria-label="回到上一篇"], .show-header button[title="回到上一篇"]')`, title('Guide 2')) as object,
    scrollTop: await page.evaluate("docsBench.q('[data-doc-scroll]').scrollTop"),
  }));
  await run('reopenClosed', async () => {
    await page.evaluate("docsBench.closeTab('guide-001.md')");
    await page.evaluate(tab('list'));
    return measure(row('docs/guide-001.md'), title('Guide 1'));
  });
  await run('openLong', async () => {
    await page.evaluate(tab('list'));
    return measure(row('docs/long.md'), title('Long design'), 2500);
  });
  await run('switchToShort', () => measure(tab('guide-001.md'), title('Guide 1')));
  await run('switchToLong', () => measure(tab('long.md'), title('Long design')));
  // c. 长文滚动
  const scroll = () => page.evaluate("docsBench.scroll(docsBench.q('[data-doc-scroll]'), 120, 150)");
  await run('scrollLong', scroll);
  // d. 开发机上改了一段：正文动了多少、跳没跳、选区还在不在
  const refresh = async (change: () => void, expected: string) => {
    await page.evaluate("docsBench.anchor()");
    change();
    const cost = await page.evaluate(`docsBench.measure(() => {}, () => docsBench.q('.md-body').textContent.includes(${JSON.stringify(expected)}), 800)`) as object;
    return { ...cost, ms: undefined, ...await page.evaluate('docsBench.kept()') as object };
  };
  const edit = (from: string, to: string) => fs.writeFileSync(files.long, fs.readFileSync(files.long, 'utf8').replace(from, to));
  await run('refreshEdit', () => refresh(() => edit('Section 150 opens', 'Section 150 now opens'), 'Section 150 now opens'));
  await run('refreshInsertAbove', () => refresh(() => edit('## Section 3\n', 'Inserted above.\n\n'.repeat(12) + '## Section 3\n'), 'Inserted above.'));
  await run('refreshButton', async () => {
    await page.evaluate('docsBench.anchor()');
    const cost = await measure("docsBench.click('.show-header button[title=\"刷新\"]')", title('Long design'), 1500) as object;
    return { ...cost, ...await page.evaluate('docsBench.kept()') as object };
  });
  const pushes = async (fn: () => Promise<unknown>) => {
    let n = 0;
    pushing = setInterval(() => {
      const machine = demo.h.relay.machines.get('workbox');
      for (const s of machine.sessions) s.title = `step ${++n}`;
      demo.h.relay._pushSessions('alice');
    }, 100);
    try { return await fn(); } finally { clearInterval(pushing); }
  };
  // g. 拖宽度
  await run('dragWidth', () => page.evaluate('docsBench.drag(60)'));
  // h. HTML 报告
  await run('openReport', async () => {
    await page.evaluate(tab('list'));
    return measure(row('reports/large.html'), 'docsBench.reports.length === 1', 800);
  });
  await run('reportSwitchBack', async () => {
    await page.evaluate(tab('list'));
    await cdp.sleep(300);
    return measure(tab('large.html'), "docsBench.q('iframe')", 800);
  });
  await run('reportRefresh', async () => {
    const before = await page.evaluate('docsBench.reports.length') as number;
    fs.writeFileSync(files.data, JSON.stringify({ step: 2 }));
    return page.evaluate(`docsBench.measure(() => {}, () => docsBench.reports.length > ${before}, 500)`)
      .then(r => ({ ...r as object, ms: undefined }));
  });
  // i. 切换会话再回来
  await run('sessionAndBack', async () => {
    await page.evaluate(tab('long.md'));
    await cdp.sleep(500);
    await page.evaluate("docsBench.anchor()");
    await openSession('second');
    await cdp.sleep(700);
    const cost = await measure("location.hash = 'open=' + encodeURIComponent('workbox::review')", title('Long design')) as object;
    return { ...cost, ...await page.evaluate('docsBench.kept()') as object };
  });
  // j. 连接断开后重连：HTML 报告和正文是不是重来一遍
  await run('reconnect', async () => {
    await page.evaluate(tab('large.html'));
    await cdp.sleep(300);
    const before = await page.evaluate('[docsBench.reports.length, docsBench.sockets]') as number[];
    proxy!.drop();
    await wait(`docsBench.sockets > ${before[1]}`);
    const cost = await page.evaluate("docsBench.measure(() => {}, () => true, 4000)") as object;
    return { ...cost, ms: undefined, reportReloads: await page.evaluate('docsBench.reports.length') as number - before[0] };
  });
  // f. 旁边的终端刷屏、会话列表每 100ms 更新一次；panelClosed 是关掉面板的对照组
  if (!only || only.includes('busyScroll')) {
    await openSession('busy');
    await wait("[...document.querySelectorAll('.xterm-rows')].some(e => e.getClientRects().length && /\\d{2}/.test(e.textContent))");
    await run('busyPanelClosed', () => pushes(() => page.evaluate('docsBench.idle(2000)') as Promise<unknown>));
    await page.evaluate("[...document.querySelectorAll('button')].find(b => b.textContent.trim() === '文档').click()");
    await wait("docsBench.q('[data-doc-path]')");
    await page.evaluate(row('docs/long.md'));
    await wait(title('Long design'));
    await cdp.sleep(3000);
    await run('busyScroll', () => pushes(scroll));
  }
  // e. 批注：独立文档页（项目文件夹里打开的文档同一个组件）
  if (!only || only.includes('annotate')) {
    proxy.state.delay = 0;
    await page.goto(`${origin}/?${new URLSearchParams({ machine: 'workbox', document: files.long })}`, 0);
    await wait("document.querySelector('.md-body h1')");
    await cdp.sleep(2500);
    proxy.state.delay = rtt / 2;
    await run('annotate', async () => {
      const select = await page.evaluate("docsBench.measure(() => docsBench.select('Section 40 opens'), () => document.querySelector('.annotation-float'), 300)");
      const drag = await page.evaluate("docsBench.dragSelect('Section 40 opens', 20)");
      const compose = await page.evaluate("docsBench.measure(() => document.querySelector('.annotation-float').click(), () => document.querySelector('.annotation-list textarea'), 300)");
      const keys = await page.evaluate("docsBench.type(document.querySelector('.annotation-list textarea'), 'Please check this paragraph again.')");
      const add = await page.evaluate("docsBench.measure(() => document.querySelector('.annotation-list form button').click(), () => document.querySelector('.annotation-comment'), 600)");
      return { select, drag, compose, keys, add };
    });
    await run('annotatedRefresh', async () => {
      edit('Section 200 opens', 'Section 200 now opens');
      return { ...await page.evaluate("docsBench.measure(() => {}, () => document.querySelector('.md-body').textContent.includes('Section 200 now opens'), 800)") as object, ms: undefined };
    });
  }
  if (page.logs.length) console.log('console:', page.logs.slice(0, 8));
  if (args.output) fs.writeFileSync(args.output, JSON.stringify({ rtt, results }, null, 2) + '\n');
} finally {
  clearInterval(pushing);
  await browser?.close();
  proxy?.close();
  await demo.close();
}
process.exit();
