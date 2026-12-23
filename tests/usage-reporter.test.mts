// tests/usage-reporter.test.mts
// daemon 自带的用量上报（lib/usage-reporter.mts）走一遍真链路：Hare 依赖里的 ccusage 读临时 HOME 下的
// Claude Code 会话日志，报给本进程起的真 relay，再从 /api/usage/summary 读回来。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { UsageReporter } from '../lib/usage-reporter.mts';

const require = createRequire(import.meta.url);
const collector = require('../lib/usage-collector.js');
const { startRealRelay } = require('./helpers/real-relay.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-usage-reporter-'));
// ccusage 按 HOME 找各家 CLI 的日志：整个进程换到临时 HOME，只看得到下面造的几条
process.env.HOME = path.join(root, 'home');
for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME']) delete process.env[key];
const transcript = path.join(process.env.HOME, '.claude', 'projects', '-tmp-proj', 's1.jsonl');

/** n 天前本地中午：ccusage 按本地自然日归组 */
function daysAgo(n: number) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(12, 0, 0, 0);
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return { iso: d.toISOString(), date };
}
const OLD = daysAgo(60);
const RECENT = daysAgo(1);

function appendMessage(id: string, at: string, input: number, output: number, cacheRead = 0) {
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.appendFileSync(transcript, JSON.stringify({
    type: 'assistant', timestamp: at, sessionId: 's1', requestId: `req_${id}`, cwd: '/tmp/proj',
    message: { id: `msg_${id}`, model: 'claude-opus-5-5', usage: { input_tokens: input, output_tokens: output, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead } },
  }) + '\n');
}

let relay: Awaited<ReturnType<typeof startRealRelay>>;
let adminJwt: string;

before(async () => {
  relay = await startRealRelay({ dataDir: fs.mkdtempSync(path.join(root, 'relay-')), machineId: 'workbox' });
  adminJwt = (await relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body.token;
});
after(async () => {
  await relay.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function tokensOn(date: string): Promise<number> {
  const { status, body } = await relay.request('GET', `/api/usage/summary?groupBy=machine&since=${date}&until=${date}`, { token: adminJwt });
  assert.equal(status, 200);
  return body.groups.find((g: { key: string }) => g.key === 'workbox')?.totalTokens ?? 0;
}

test('第一次补全部历史，之后只回溯近几天；机器名取顶层 machineId', async () => {
  appendMessage('old1', OLD.iso, 1000, 200, 5000);
  appendMessage('recent1', RECENT.iso, 2000, 300);
  // 只有顶层 machineId、centralServer 里没写：从前会按 hostname 报，被 relay 以机器名不符拒掉
  const config = { machineId: 'workbox', centralServer: { url: relay.wsUrl, machineToken: relay.machineToken }, usage: { username: 'kai' } };
  const statePath = path.join(root, 'state', 'usage-report-state.json');
  const lines: string[] = [];
  const reporter = new UsageReporter({ config, relayUrl: () => relay.wsUrl, log: line => lines.push(line), statePath });

  const first = reporter.runOnce();
  assert.equal(reporter.runOnce(), first, '上一次没跑完时不另起一次');
  await first;
  assert.match(lines.join('\n'), /用量上报（全部历史）：2\/2 条/);
  assert.equal(await tokensOn(OLD.date), 6200, '60 天前的也补上了');
  assert.equal(await tokensOn(RECENT.date), 2300);
  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).backfilled, [`workbox@${relay.wsUrl}`]);

  // 补过以后只回溯 7 天：60 天前新冒出来的那条不会再报，昨天新增的会
  appendMessage('old2', OLD.iso, 100, 0);
  appendMessage('recent2', RECENT.iso, 400, 0);
  await reporter.runOnce();
  assert.match(lines.at(-1)!, /用量上报（近 7 天）：1\/1 条/);
  assert.equal(await tokensOn(OLD.date), 6200);
  assert.equal(await tokensOn(RECENT.date), 2700);

  const { body } = await relay.request('GET', '/api/usage/summary?groupBy=user&days=30', { token: adminJwt });
  assert.deepEqual(body.groups.map((g: { key: string }) => g.key), ['kai'], '记在 usage.username 名下');
});

test('上报失败只记日志，补历史的记号不落下，下次还补', async () => {
  const config = { machineId: 'workbox', centralServer: { url: relay.wsUrl, machineToken: 'not-a-token' } };
  const statePath = path.join(root, 'state-fail', 'usage-report-state.json');
  const lines: string[] = [];
  await new UsageReporter({ config, relayUrl: () => relay.wsUrl, log: line => lines.push(line), statePath }).runOnce();
  assert.match(lines.join('\n'), /用量上报（全部历史）失败，下个小时再试：上报失败 HTTP 401/);
  assert.equal(fs.existsSync(statePath), false);
});

test('状态文件损坏：记一条日志、重新补全部历史，成功后写回好的；读不了的路径也只记日志', async () => {
  const config = { machineId: 'workbox', centralServer: { url: relay.wsUrl, machineToken: relay.machineToken } };
  const statePath = path.join(root, 'state-corrupt', 'usage-report-state.json');
  fs.mkdirSync(path.dirname(statePath));
  const lines: string[] = [];
  const report = async (file: string) => {
    lines.length = 0;
    await new UsageReporter({ config, relayUrl: () => relay.wsUrl, log: line => lines.push(line), statePath: file }).runOnce();
  };
  for (const content of ['', 'null']) {
    fs.writeFileSync(statePath, content);
    await report(statePath);
    assert.equal(lines.filter(l => l.includes('读不懂')).length, 1, lines.join('\n'));
    assert.match(lines.at(-1)!, /用量上报（全部历史）/);
    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, 'utf8')).backfilled, [`workbox@${relay.wsUrl}`]);
  }
  await report(path.dirname(statePath));
  assert.match(lines.join('\n'), /用量上报失败，下个小时再试：.*EISDIR/);
});

test('超过 relay 单次 2000 条上限时分批报', async () => {
  const records = Array.from({ length: 2001 }, (_, i) => ({
    username: 'kai', machineId: 'workbox', agent: 'codex', date: OLD.date, model: `batch-model-${i}`,
    inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, totalTokens: 1, costUSD: 0,
  }));
  const result = await collector.report(records, { url: collector.reportUrlFrom(relay.wsUrl), machineToken: relay.machineToken });
  assert.equal(result.written, 2001);
});

test('机器名：centralServer.machineId 优先，其次顶层 machineId，都没有才用 hostname', () => {
  assert.equal(collector.reportMachineId({ machineId: 'laptop-a', centralServer: { machineId: 'workbox' } }), 'workbox');
  assert.equal(collector.reportMachineId({ machineId: 'laptop-a', centralServer: {} }), 'laptop-a');
  assert.equal(collector.reportMachineId({ centralServer: {} }), os.hostname());
});
