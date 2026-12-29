// packages/server/tests/placement.test.js
// 推荐打分（placement.js，设计 2.7 / 4.3 节）：纯函数 —— 硬条件逐条触发 blockers、每个加分项进 reasons、同输入同输出。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rankMachines, sanitizeStats } = require('../placement.js');

const stats = (extra = {}) => ({
  at: 1, os: { platform: 'linux', arch: 'x64', release: '6.8' },
  cpu: { cores: 8, load1: 1, util: 0.2 }, mem: { totalMB: 1000, availMB: 600 },
  gpus: [{ index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0, memUsedMB: 1024, memTotalMB: 46080 }],
  gpuError: null, disk: [{ path: '/', freeGB: 100 }], agents: { claude: '2.1.329', codex: '0.171.0' }, ...extra,
});
const mach = (machineId, extra = {}) => ({
  machineId, online: true, capabilities: ['messaging/1'], stats: stats(), running: 0, mine: true, ...extra,
});

test('rankMachines 硬条件：离线、缺能力、没装 agent、迁移版本低、磁盘', () => {
  const cases = [
    [mach('ok'), null],
    [mach('off', { online: false }), /离线/],
    [mach('nomig', { capabilities: ['migrate/1'] }), /缺 migrate\/2/],
    [mach('noagent', { stats: stats({ agents: { claude: '2.1.329' } }) }), /没装 codex/],
    [mach('oldver', { stats: stats({ agents: { codex: '0.100.0' } }) }), /版本 0\.100\.0 低于源机的 0\.171\.0/],
    [mach('disk', { stats: stats({ disk: [{ path: '/', freeGB: 1 }, { path: '/n', freeGB: 2.5 }] }) }), /磁盘可用 2\.5GB，不足 3GB/],
  ];
  for (const [m] of cases) if (m.machineId !== 'nomig') m.capabilities = ['migrate/2'];
  const ranked = rankMachines({
    machines: cases.map(([m]) => m), purpose: 'migrate', agent: 'codex',
    source: { agentVersion: '0.171.0', sizeGB: 1 },
  });
  assert.equal(ranked[0].machineId, 'ok');
  for (const [m, re] of cases.slice(1)) {
    const c = ranked.find((x) => x.machineId === m.machineId);
    assert.equal(c.blockers.length, 1, `${m.machineId}: ${JSON.stringify(c.blockers)}`);
    assert.match(c.blockers[0], re);
  }
  assert.throws(() => rankMachines({ machines: [], purpose: 'bogus' }), /purpose/);
});

test('rankMachines 软分：CPU、内存、在跑会话数；每项进 reasons', () => {
  const [c] = rankMachines({ machines: [mach('a', { running: 2 })], purpose: 'new_session' });
  const expected = 0.8 * (30 + 25 * 30 / 55) + 0.6 * (25 + 25 * 25 / 55) + 20 * (1 - 2 / 8);
  assert.equal(c.score, Math.round(expected * 10) / 10);
  assert.deepEqual(c.reasons, ['CPU 空闲 80%', '内存可用 60%', '在跑 2 个 agent 会话']);
  const [mig] = rankMachines({ machines: [mach('a', { capabilities: ['migrate/2'], hasRepo: true })], purpose: 'migrate' });
  assert.ok(mig.reasons.includes('已有同一仓库'));
});

test('rankMachines 排序：有 blocker 的最后；没负载数据（旧 daemon）排在有数据的后面但不排除；不是我的机器排后面', () => {
  const machines = [
    mach('blocked', { online: false }), mach('old', { stats: null }), mach('other', { mine: false, stats: stats({ cpu: { cores: 8, util: 0 } }) }),
    mach('mine-busy', { running: 8 }), mach('mine-idle'),
  ];
  const ranked = rankMachines({ machines, purpose: 'new_session' });
  assert.deepEqual(ranked.map((c) => c.machineId), ['mine-idle', 'mine-busy', 'other', 'old', 'blocked']);
  assert.ok(ranked.find((c) => c.machineId === 'other').reasons.includes('不是我的机器'));
  assert.ok(ranked.find((c) => c.machineId === 'old').reasons.includes('没有负载数据'));
  assert.deepEqual(rankMachines({ machines, purpose: 'new_session' }), ranked, '同输入同输出');
});

test('sanitizeStats：只收已知字段、限个数；非对象为 null', () => {
  assert.equal(sanitizeStats(null), null);
  assert.equal(sanitizeStats([1]), null);
  const s = sanitizeStats({
    type: 'machine_stats', at: 5, evil: { x: 1 }, cpu: { cores: 4, util: 0.5, junk: 1 }, mem: { totalMB: 'x' },
    gpus: Array.from({ length: 40 }, (_, i) => ({ index: i })), disk: [{ path: '/', freeGB: 3 }, 'bad'],
    agents: { claude: '1.0', rogue: '9' }, gpuError: null,
  });
  assert.equal(s.evil, undefined);
  assert.equal(s.type, undefined);
  assert.deepEqual(s.cpu, { cores: 4, load1: null, util: 0.5 });
  assert.deepEqual(s.mem, { totalMB: null, availMB: null });
  assert.equal(s.gpus.length, 16);
  assert.deepEqual(s.disk, [{ path: '/', freeGB: 3 }]);
  assert.deepEqual(s.agents, { claude: '1.0' });
});

test('每条理由和硬条件的同一位置都有 code（页面按它翻译）', () => {
  const machines = rankMachines({
    machines: [mach('a', { capabilities: ['migrate/2'] }), mach('b', { online: false, capabilities: [], stats: null, mine: false })],
    purpose: 'migrate', agent: 'claude',
  });
  for (const c of machines) {
    for (const kind of ['reason', 'blocker']) {
      assert.equal(c[`${kind}Codes`].length, c[`${kind}s`].length, `${c.machineId} ${kind}`);
      assert.ok(c[`${kind}Codes`].every(({ code }) => /^place_[a-z_]+$/.test(code)));
    }
  }
});
