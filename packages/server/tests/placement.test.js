// packages/server/tests/placement.test.js
// 推荐打分（placement.js，设计 2.7 / 4.3 节）：纯函数 —— 硬条件逐条触发 blockers、每个加分项进 reasons、同输入同输出。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rankSessions, rankMachines, withoutCodes, sanitizeStats, pathRelation, compareVersions } = require('../placement.js');

const NOW = 10_000_000;
const stats = (extra = {}) => ({
  at: 1, os: { platform: 'linux', arch: 'x64', release: '6.8' },
  cpu: { cores: 8, load1: 1, util: 0.2 }, mem: { totalMB: 1000, availMB: 600 },
  gpus: [{ index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0, memUsedMB: 1024, memTotalMB: 46080 }],
  gpuError: null, disk: [{ path: '/', freeGB: 100 }], agents: { claude: '2.1.329', codex: '0.171.0' }, ...extra,
});
const sess = (sessionId, extra = {}) => ({
  machineId: 'm1', sessionId, phase: 'idle', agent: 'claude', cwd: '/w/rover', owner: 'alice',
  capabilities: ['messaging/1', 'tasks/1'], busy: false, idleSince: NOW, stats: stats(), ...extra,
});

test('pathRelation：同目录 / 子目录 / 上级 / 同名仓库 / 无关', () => {
  assert.equal(pathRelation('/w/rover/', '/w/rover'), 'same');
  assert.equal(pathRelation('/w/rover/src', '/w/rover'), 'sub');
  assert.equal(pathRelation('/w', '/w/rover'), 'parent');
  assert.equal(pathRelation('/home/sam/rover', '/Users/kai/rover'), 'repo');
  assert.equal(pathRelation('/w/rexy', '/w/rover'), null, '前缀不是路径边界不算');
  assert.equal(compareVersions('2.1.10', '2.1.9') > 0, true);
});

test('rankSessions 硬条件：每一条都单独进 blockers，带 blocker 的排最后但不删', () => {
  const req = { machine: 'm1', agent: 'claude', cwd: '/w/rover', gpu: { minFreeMB: 40_000 } };
  const cases = [
    [sess('ok'), null],
    [sess('shell', { agent: 'shell' }), /不是 agent 会话/],
    [sess('busyphase', { phase: 'running' }), /不空闲（running）/],
    [sess('oldd', { capabilities: ['messaging/1'] }), /tasks\/1/],
    [sess('bob', { owner: 'bob' }), /主人不是任务主人/],
    [sess('working', { busy: true }), /进行中的任务/],
    [sess('m2', { machineId: 'm2' }), /不在要求的机器 m1/],
    [sess('codex', { agent: 'codex' }), /agent 不是 claude/],
    [sess('elsewhere', { cwd: '/w/other' }), /目录与 \/w\/rover 无关/],
    [sess('nostats', { stats: null }), /没有负载数据，无法确认 GPU/],
    [sess('gpuerr', { stats: stats({ gpuError: 'Driver/library version mismatch' }) }), /GPU 不可用：Driver/],
    [sess('fullgpu', { stats: stats({ gpus: [{ index: 0, name: 'x', util: 1, memUsedMB: 40_000, memTotalMB: 46_080 }] }) }), /没有空闲显存 ≥ 40000MB/],
  ];
  const ranked = rankSessions({ sessions: cases.map(([s]) => s), requirements: req, principal: 'alice', now: NOW });
  assert.equal(ranked.length, cases.length);
  assert.equal(ranked[0].sessionId, 'ok');
  assert.deepEqual(ranked[0].blockers, []);
  for (const [s, re] of cases.slice(1)) {
    const c = ranked.find((x) => x.sessionId === s.sessionId);
    // shell 会话同时也不满足 agent=claude 的要求
    assert.equal(c.blockers.length, s.sessionId === 'shell' ? 2 : 1, `${s.sessionId}: ${JSON.stringify(c.blockers)}`);
    assert.match(c.blockers[0], re);
  }
});

test('rankSessions 软分：目录 40/25/10、CPU×15、内存×10、GPU×20、空闲每分钟 +1 封顶 15，每项都写进 reasons', () => {
  const base = { stats: null, idleSince: NOW };
  const ranked = rankSessions({
    sessions: [sess('same', base), sess('sub', { ...base, cwd: '/w/rover/a' }), sess('repo', { ...base, cwd: '/x/rover' })],
    requirements: { cwd: '/w/rover' }, principal: 'alice', now: NOW,
  });
  assert.deepEqual(ranked.map((c) => [c.sessionId, c.score]), [['same', 40], ['sub', 25], ['repo', 10]]);
  assert.ok(ranked[0].reasons.includes('目录相同'));
  assert.ok(ranked[2].reasons.includes('同名仓库'));

  const [c] = rankSessions({
    sessions: [sess('full', { idleSince: NOW - 40 * 60_000 })], requirements: { gpu: { minFreeMB: 1000 } }, principal: 'alice', now: NOW,
  });
  // CPU 空闲 0.8×15=12，内存 0.6×10=6，GPU (45056/46080)×20≈19.6，空闲 40 分钟封顶 15
  assert.equal(c.score, Math.round((12 + 6 + (45056 / 46080) * 20 + 15) * 10) / 10);
  assert.deepEqual(c.reasons, ['m1 CPU 空闲 80%', '内存可用 60%', 'GPU 3（NVIDIA L20）空闲显存 44GB', '空闲 40 分钟']);
});

test('rankSessions 同分按 machineId/sessionId 字典序，同输入同输出', () => {
  const input = { sessions: [sess('b'), sess('a', { machineId: 'm2' }), sess('a')], requirements: {}, principal: 'alice', now: NOW };
  const r1 = rankSessions(input);
  assert.deepEqual(r1.map((c) => `${c.machineId}/${c.sessionId}`), ['m1/a', 'm1/b', 'm2/a']);
  assert.deepEqual(rankSessions(input), r1);
});

const mach = (machineId, extra = {}) => ({
  machineId, online: true, capabilities: ['messaging/1', 'tasks/1'], stats: stats(), running: 0, mine: true, cwds: [], ...extra,
});

test('rankMachines 硬条件：离线、缺能力、没装 agent、迁移版本低、GPU、gpuError、磁盘', () => {
  const cases = [
    [mach('ok'), null],
    [mach('off', { online: false }), /离线/],
    [mach('nomig', { capabilities: ['migrate/1'] }), /缺 migrate\/2/],
    [mach('noagent', { stats: stats({ agents: { claude: '2.1.329' } }) }), /没装 codex/],
    [mach('oldver', { stats: stats({ agents: { codex: '0.100.0' } }) }), /版本 0\.100\.0 低于源机的 0\.171\.0/],
    [mach('gpuerr', { stats: stats({ gpuError: 'nvidia-smi 超时' }) }), /GPU 不可用/],
    [mach('disk', { stats: stats({ disk: [{ path: '/', freeGB: 1 }, { path: '/n', freeGB: 2.5 }] }) }), /磁盘可用 2\.5GB，不足 3GB/],
  ];
  for (const [m] of cases) if (m.machineId !== 'nomig') m.capabilities = ['migrate/2'];
  const ranked = rankMachines({
    machines: cases.map(([m]) => m), purpose: 'migrate', requirements: { agent: 'codex', gpu: { minFreeMB: 1000 } },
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

test('rankMachines 软分：无 GPU 要求时 25 分摊给 CPU / 内存；在跑会话数；同目录会话 +10；每项进 reasons', () => {
  const [c] = rankMachines({ machines: [mach('a', { running: 2, cwds: ['/w/rover'] })], purpose: 'new_session', requirements: { cwd: '/w/rover' } });
  const expected = 0.8 * (30 + 25 * 30 / 55) + 0.6 * (25 + 25 * 25 / 55) + 20 * (1 - 2 / 8) + 10;
  assert.equal(c.score, Math.round(expected * 10) / 10);
  assert.deepEqual(c.reasons, ['CPU 空闲 80%', '内存可用 60%', '在跑 2 个 agent 会话', '已有同目录的会话']);
  const [g] = rankMachines({ machines: [mach('a')], purpose: 'task', requirements: { gpu: { minFreeMB: 1 } } });
  assert.ok(g.reasons.includes('GPU 3（NVIDIA L20）空闲显存 44GB'));
  const [mig] = rankMachines({ machines: [mach('a', { capabilities: ['migrate/2'], hasRepo: true })], purpose: 'migrate' });
  assert.ok(mig.reasons.includes('已有同一仓库'));
});

test('rankMachines 排序：有 blocker 的最后；没负载数据（旧 daemon）排在有数据的后面但不排除；不是我的机器排后面；mineOnly 只留我的', () => {
  const machines = [
    mach('blocked', { online: false }), mach('old', { stats: null }), mach('other', { mine: false, stats: stats({ cpu: { cores: 8, util: 0 } }) }),
    mach('mine-busy', { running: 8 }), mach('mine-idle'),
  ];
  const ranked = rankMachines({ machines, purpose: 'task' });
  assert.deepEqual(ranked.map((c) => c.machineId), ['mine-idle', 'mine-busy', 'other', 'old', 'blocked']);
  assert.ok(ranked.find((c) => c.machineId === 'other').reasons.includes('不是我的机器'));
  assert.ok(ranked.find((c) => c.machineId === 'old').reasons.includes('没有负载数据'));
  assert.deepEqual(rankMachines({ machines, purpose: 'task', mineOnly: true }).map((c) => c.machineId).includes('other'), false);
  assert.deepEqual(rankMachines({ machines, purpose: 'task' }), ranked, '同输入同输出');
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

test('每条理由和硬条件的同一位置都有 code（页面按它翻译）；给 agent 的那份只留句子', () => {
  const sessions = rankSessions({
    sessions: [sess('ok'), sess('bad', { agent: 'shell', phase: 'running', capabilities: [], owner: 'bob', busy: true, machineId: 'm2', cwd: '/x', stats: null })],
    requirements: { machine: 'm1', agent: 'claude', cwd: '/w/rover', gpu: { minFreeMB: 1 } }, principal: 'alice', now: NOW,
  });
  const machines = rankMachines({
    machines: [mach('a', { capabilities: ['migrate/2'] }), mach('b', { online: false, capabilities: [], stats: null, mine: false })],
    purpose: 'migrate', requirements: { agent: 'claude', machine: 'a' },
  });
  for (const c of [...sessions, ...machines]) {
    for (const kind of ['reason', 'blocker']) {
      assert.equal(c[`${kind}Codes`].length, c[`${kind}s`].length, `${c.machineId} ${kind}`);
      assert.ok(c[`${kind}Codes`].every(({ code }) => /^place_[a-z_]+$/.test(code)));
    }
  }
  const [plain] = withoutCodes(machines);
  assert.deepEqual(Object.keys(plain).filter((key) => key.endsWith('Codes')), []);
  assert.deepEqual(plain.reasons, machines[0].reasons);
});
