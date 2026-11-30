#!/usr/bin/env node
// 官网截图用的演示占位程序：放在私有 zmx / tmux 会话里（按绝对路径直接启动），代替真实 agent TUI。
// 只做两件事：打印一段中性的演示输出；经仓库里真实的 hooks/status.js 上报状态（与真实 agent 走同一条链路）。
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = process.env.DEMO_REPO_ROOT;
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const argv = process.argv.slice(2);
const AS = argv[argv.indexOf('--as') + 1] || 'claude';
const MODE = process.env.DEMO_MODE || 'done';
const SCRIPT = process.env.DEMO_SCRIPT || 'generic';
const SESSION = `demo-${SCRIPT}-${process.pid}`;

function hook(event, extra = {}) {
  spawnSync(process.execPath, [STATUS], {
    input: JSON.stringify({ hook_event_name: event, session_id: SESSION, cwd: process.cwd(), hare_agent: AS, ...extra }),
    env: process.env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
  });
}

const C = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', y: '\x1b[33m', r: '\x1b[31m', c: '\x1b[36m', m: '\x1b[35m', x: '\x1b[0m' };
const say = (s = '') => process.stdout.write(`${s}\r\n`);
const banner = () => {
  say(`${C.dim}demo-agent · placeholder standing in for ${AS} (Hare website demo, not a real agent session)${C.x}`);
  say();
};

const SCRIPTS = {
  'shop-api': {
    prompt: 'Add an idempotency key to POST /checkout and cover it with tests',
    body: [
      `${C.c}●${C.x} Reading src/checkout/handler.ts, src/checkout/store.ts`,
      `${C.c}●${C.x} Plan`,
      '    1. accept an Idempotency-Key header, reject malformed keys with 400',
      '    2. store (key, request hash, response) for 24 h',
      '    3. replay the stored response on a repeated key, 409 on hash mismatch',
      `${C.c}●${C.x} Edit src/checkout/handler.ts  ${C.g}+41${C.x} ${C.r}-6${C.x}`,
      `${C.c}●${C.x} Edit src/checkout/store.ts    ${C.g}+58${C.x} ${C.r}-0${C.x}`,
      `${C.c}●${C.x} Write test/checkout.idempotency.test.ts  ${C.g}+96${C.x}`,
      `${C.c}●${C.x} Run npm test -- checkout`,
    ],
    tick: (n) => `    ${C.dim}test/checkout.idempotency.test.ts${C.x}  ${C.g}✓${C.x} case ${n}  ${C.dim}(${12 + (n * 7) % 31} ms)${C.x}`,
  },
  'shop-web': {
    prompt: 'Cart total is off by one cent for three-item carts — find and fix',
    body: [
      `${C.c}●${C.x} Reading web/cart/total.ts, web/cart/total.test.ts`,
      `${C.c}●${C.x} Cause: each line is rounded before summing; the tax line is rounded again`,
      `${C.c}●${C.x} Edit web/cart/total.ts  ${C.g}+9${C.x} ${C.r}-11${C.x}`,
      `${C.c}●${C.x} Run npm test -- cart   ${C.g}18 passed${C.x}`,
      '',
      `${C.y}Permission needed${C.x}`,
      '  Run command:  git push origin fix/cart-total',
      `  ${C.b}1.${C.x} Yes    ${C.b}2.${C.x} Yes, and don't ask again for git push    ${C.b}3.${C.x} No`,
    ],
  },
  'docs-site': {
    prompt: 'Add a deployment chapter to the docs site',
    body: [
      `${C.c}●${C.x} Reading docs/index.md, docs/install.md`,
      `${C.c}●${C.x} Write docs/deploy.md  ${C.g}+124${C.x}`,
      `${C.c}●${C.x} Edit docs/index.md   ${C.g}+3${C.x} ${C.r}-0${C.x}`,
      `${C.c}●${C.x} Run npm run build   ${C.g}built 14 pages${C.x}`,
      '',
      'Added docs/deploy.md (reverse proxy, HTTPS, upgrade steps) and linked it from the index.',
      'Nothing was pushed; the change is on branch main, uncommitted.',
    ],
  },
  'train-rover': {
    prompt: 'Run the learning-rate sweep (5 values) and summarise the curves',
    body: [
      `${C.m}›${C.x} Reading configs/sweep.yaml, train.py`,
      `${C.m}›${C.x} Launching run 3/5  lr=3e-4  seed=0`,
    ],
    tick: (n) => `    step ${String(n * 200).padStart(6)}  loss ${(1.92 * Math.exp(-n / 70) + 0.21 + ((n * 37) % 11) / 900).toFixed(4)}  ${C.dim}${(3.1 + (n % 5) * 0.02).toFixed(2)} it/s${C.x}`,
  },
  'eval-nightly': {
    prompt: 'Write up last night\'s evaluation as a comparison table',
    body: [
      `${C.c}●${C.x} Reading results/nightly/*.json  (6 files)`,
      `${C.c}●${C.x} Two evaluation splits are present: v2 (1 200 items) and v3 (1 450 items)`,
      `${C.c}●${C.x} Asked the owner which split to report (hare_ask) — waiting for the answer`,
    ],
  },
};

const script = SCRIPTS[SCRIPT] || { prompt: 'demo', body: ['demo'] };
banner();
say(`${C.b}>${C.x} ${script.prompt}`);
say();
hook('UserPromptSubmit', { prompt: script.prompt });
for (const line of script.body) say(line);

if (MODE === 'running') {
  // 滚动窗口：最多留 WINDOW 行进度，之后原地重画，开头的提问与计划一直留在屏幕上
  const WINDOW = Number(process.env.DEMO_WINDOW || 6);
  const lines = [];
  let n = 1;
  hook('PreToolUse', { tool_name: 'Bash' });
  setInterval(() => {
    const line = script.tick ? script.tick(n) : `    … ${n}`;
    if (lines.length >= WINDOW) {
      lines.shift();
      lines.push(line);
      process.stdout.write(`\x1b[${WINDOW}A`);
      for (const l of lines) process.stdout.write(`\x1b[2K${l}\r\n`);
    } else {
      lines.push(line);
      say(line);
    }
    n += 1;
    if (n % 3 === 0) hook('PreToolUse', { tool_name: 'Bash' });
  }, 1500);
} else if (MODE === 'waiting') {
  hook('Notification', { notification_type: 'permission_prompt' });
  setInterval(() => {}, 1 << 30);
} else {
  hook('Stop', { last_assistant_message: 'done' });
  setInterval(() => {}, 1 << 30);
}
