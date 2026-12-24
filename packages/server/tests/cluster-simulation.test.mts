// packages/server/tests/cluster-simulation.test.mts
// 选主规则（docs/multi-relay.md 第 3 节）的模拟测试：先是几千段随机故障，再是逐个列出的情形。模拟器在 fixtures/cluster-sim.mts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FAILOVER, ISOLATED, POLL, REPLAY, RESPAWN, Sim, cluster, exclusive, finish, plan, play, report, seeds, setup } from './fixtures/cluster-sim.mts';
import type { Data, Mode, Node } from './fixtures/cluster-sim.mts';
import { compareHistory } from '../cluster-history.mts';
import type { History } from '../cluster-history.mts';

const MINUTE = 60_000;

test('随机故障（全是新版、新旧混跑、边跑边升级回退，各几千段）：最后都只剩一台主；不会一起让位；写得多两倍的不会被盖掉；新版节点被覆盖的都有备份', () => {
  const seen = { demoted: 0, failed: 0, backups: 0 };
  for (const mode of ['new', 'mixed', 'rolling'] as const) {
    for (const seed of seeds(mode, mode === 'new' ? 2000 : 1500)) {
      const { sim, size } = setup(mode, seed);
      play(sim, plan(seed, size, 10, { failures: true, upgrades: mode === 'rolling' }));
      const { dwarfed } = finish(sim);
      if (REPLAY) console.log(report(sim, mode, seed));
      // 旧版只看届数和排名，不管写了多久：有它在时留下的可能写得少，和旧规则比（下一条）
      assert.deepEqual([...sim.problems, ...(sim.hadOld ? [] : dwarfed)], [], report(sim, mode, seed));
      seen.demoted += sim.demotions.length;
      seen.failed += sim.failures;
      seen.backups += sim.nodes.reduce((sum, n) => sum + n.disk.backups.length, 0);
    }
  }
  if (!REPLAY) assert.ok(seen.demoted > 500 && seen.failed > 200 && seen.backups > 500, `这些情形都真的发生过：${JSON.stringify(seen)}`);
});

/** 和旧规则比，留下的明显少的就这几段，每段看过原因。 */
const UNSURE = '新版的主冷启动后还没核对过旧版的主，分不清它是不是正当接过班，让给它；都升级之后没有这种情况';
const OLD_RANK = '两台主里有旧版：旧版只按排名让，不管写了多久';
const WORSE: Record<string, string> = {
  'mixed4:29': UNSURE, 'mixed4:108': UNSURE, 'mixed4:178': UNSURE, 'mixed4:873': UNSURE,
  'rolling4:29': UNSURE, 'rolling4:115': UNSURE, 'rolling4:978': UNSURE,
  'rolling4:924': OLD_RANK,
};

test('同样的事故跑一遍旧规则：留下的数据不比旧规则明显少，除了列出来的；总的算更多', (t) => {
  const total = { better: 0, worse: 0, now: 0, before: 0 };
  const worse: string[] = [];
  for (const mode of ['new', 'mixed', 'rolling'] as const) {
    for (const seed of seeds(`${mode}4`, 1000)) {
      const events = plan(seed, 4, 8, { upgrades: mode === 'rolling' });
      const run = (m: Mode) => {
        const { sim } = setup(m, seed, 4);
        // 旧规则那边照样重启，只是不换版本
        play(sim, m === 'old' ? events.map((e) => (e.what === '换版本' ? { what: '停', n: e.n, ms: e.ms, why: '重启' } : e)) : events);
        const { kept } = finish(sim);
        if (REPLAY) console.log(report(sim, m === mode ? `${m}4` : m, seed));
        return kept;
      };
      const [now, before] = [run(mode), run('old')];
      total.now += now;
      total.before += before;
      if (now > before + 10 * MINUTE) total.better++;
      if (before > now + 10 * MINUTE) { total.worse++; if (!WORSE[`${mode}4:${seed}`]) worse.push(`${mode}4:${seed}：留下 ${Math.round(now / MINUTE)}，旧规则 ${Math.round(before / MINUTE)}（分钟 × 台数）`); }
    }
  }
  t.diagnostic(`明显更好 ${total.better} 段，更差 ${total.worse} 段；一共留下 ${Math.round(total.now / MINUTE)}，旧规则 ${Math.round(total.before / MINUTE)}`);
  assert.deepEqual(worse, []);
  if (!REPLAY) assert.ok(total.better > 2 * total.worse && total.now > total.before, JSON.stringify(total));
});

// ── 四台：a 是主，b、c 是固定节点，d 是排在最后的成员。都从旧版逐台升上来（先入口、最后主）──────────────

/** old 里的几台留在旧版。 */
function four(seed: number, old: readonly string[] = []): { sim: Sim; a: Node; b: Node; c: Node; d: Node } {
  const sim = cluster({ oldNodes: [true, true, true, true], seed });
  const [a, b, c, d] = sim.nodes as [Node, Node, Node, Node];
  for (const n of [b, c, d, a]) if (!old.includes(n.id)) { n.old = false; sim.down(n, 3000, '升级'); sim.run(30_000); }
  assert.deepEqual([sim.serving(), sim.demotions], [[a], []]);
  return { sim, a, b, c, d };
}
/** d 在另一边：连通之后留下的是 team 这台（那时）的数据，d 单独写的在备份里。 */
function teamStays(sim: Sim, d: Node, name: string) {
  const team = sim.serving().find((n) => n !== d)!;
  const [had, alone] = [team.disk.data!, d.disk.data!];
  sim.heal();
  sim.run(5 * POLL);
  const left = sim.settle(3 * MINUTE)!;
  assert.deepEqual(sim.problems, [], name);
  assert.ok(left !== d && exclusive(had, left.disk.data!) === 0, `${name}：留下的是 ${left.id}`);
  assert.ok(d.disk.backups.some((x) => exclusive(alone, x) <= 5 * POLL), `${name}：d 写的在备份里`);
}

test('d 被单独隔开几小时，另一边的主这时换人、一起重启、系统时间跳了、卡住过：留下的都是另一边的数据', { skip: !!REPLAY }, () => {
  const HOURS = 4 * 60 * MINUTE;
  for (let seed = 1; seed <= 3; seed++) {
    // 主在断开前后各种时刻崩溃，十分钟后回来；换成 b 当主
    for (const after of [-20, -5, 0, 5, 10, 15, 30]) {
      const { sim, a, d } = four(seed);
      if (after < 0) sim.down(a, 10 * MINUTE, '崩溃');
      sim.run(Math.max(0, -after) * 1000);
      sim.split([0, 0, 0, 1]);
      sim.run(Math.max(0, after) * 1000);
      if (after >= 0) sim.down(a, 10 * MINUTE, '崩溃');
      sim.run(HOURS);
      teamStays(sim, d, `断开 ${after} 秒后主崩溃，种子 ${seed}`);
    }
    // 三台一起停一阵再起来（那边整个断电）
    for (const down of [5, 20, 60]) {
      for (const after of [-60, -20, -5, 0, 10, 15, 300, 3600]) {
        const { sim, a, b, c, d } = four(seed);
        const off = () => { for (const n of [a, b, c]) sim.down(n, down * 1000, '断电'); };
        if (after < 0) off();
        sim.run(Math.max(0, -after) * 1000);
        sim.split([0, 0, 0, 1]);
        sim.run(Math.max(0, after) * 1000);
        if (after >= 0) off();
        sim.run(HOURS);
        teamStays(sim, d, `断开 ${after} 秒后三台一起停 ${down} 秒，种子 ${seed}`);
      }
    }
    // 什么都没停：系统时间往前跳，或进程卡住
    for (const how of ['jump', 'pause'] as const) {
      for (const ms of [10_000, 14_000, 14_500, 30_000]) {
        const { sim, a, d } = four(seed);
        sim.split([0, 0, 0, 1]);
        sim.run(5 * MINUTE);
        sim[how](a, ms);
        sim.run(HOURS);
        if (how === 'jump') assert.deepEqual(sim.serving(), [a, d]);
        teamStays(sim, d, `${how} ${ms}，种子 ${seed}`);
      }
    }
  }
});

test('升级途中一台升级好的入口断了网，主之后才升级（或者没升级就崩溃、换了主）：它一回来，留下的还是其余几台的数据', { skip: !!REPLAY }, () => {
  // 断开之后旧版的主又写了多久没有记下来，单看记下的时长，断开的那台写得久得多
  for (const who of [1, 3]) {
    for (const first of ['三台入口都升级了', '只升级了它，断开之后才升级另外两台'] as const) {
      for (const then of ['升级主', '主崩溃', '主崩溃，换成新版再起来'] as const) {
        // 断开很久、主那边刚动完就连通；和断开得短、主那边服务了一阵再连通
        for (const [cut, heal] of [[30, 0.5], [30, 10], [2, 0.5]] as const) {
          for (let seed = 1; seed <= 2; seed++) {
            const only = first !== '三台入口都升级了';
            const { sim, a, b, c, d } = four(seed, ['a', 'b', 'c', 'd'].filter((_, i) => (only ? i !== who : i === 0)));
            const gone = sim.nodes[who]!;
            const name = `断开的是 ${gone.id}，${first}，${then}，断开 ${cut} 分钟、之后 ${heal} 分钟连通，种子 ${seed}`;
            // 它早就升级好了：旧版主这一任，它量到的比后来才升级的几台都长
            if (only) sim.run(60 * MINUTE);
            sim.split(sim.nodes.map((n) => Number(n === gone)));
            sim.run(cut * MINUTE);
            assert.deepEqual(sim.serving(), [a, gone], name);
            for (const n of [b, c, d]) if (n.old) { n.old = false; sim.down(n, 3000, '升级'); sim.run(15_000); }
            if (then !== '主崩溃') a.old = false;
            sim.down(a, then === '升级主' ? 3000 : MINUTE, then === '升级主' ? '升级' : '崩溃');
            sim.run(heal * MINUTE);
            teamStays(sim, gone, name);
          }
        }
      }
    }
  }
});

test('升级途中一台升级好的入口断了网，旧版的主随后崩溃或一起断电，网络先回来：其余几台跟了它，覆盖之前都留了一份旧版主写的', { skip: !!REPLAY }, () => {
  // 盖掉和旧规则一样，差别在有没有备份：断开的那台量到的时长可能更久（它升级得早，别的入口在它断开之后才升级、从零量起），也不能当成没有多写
  for (const then of ['主崩溃', '其余几台一起断电'] as const) {
    for (const first of ['都升级了', '断开之后才升级其余的入口'] as const) {
      for (const who of [1, 3]) {
        for (let seed = 1; seed <= 3; seed++) {
          const only = first !== '都升级了';
          const { sim, a, b, c, d } = four(seed, ['a', 'b', 'c', 'd'].filter((_, i) => (only ? i !== who : i === 0)));
          const gone = sim.nodes[who]!;
          const rest = [b, c, d].filter((n) => n !== gone);
          const name = `断开的是 ${gone.id}，${first}，${then}，种子 ${seed}`;
          if (only) sim.run(10 * MINUTE);
          sim.split(sim.nodes.map((n) => Number(n === gone)));
          if (only) for (const n of rest) { n.old = false; sim.down(n, 3000, '升级'); sim.run(15_000); }
          sim.run(40_000);
          assert.deepEqual(sim.serving(), [a, gone], name);
          const had = a.disk.data!;
          if (then === '主崩溃') { sim.down(a, RESPAWN, '崩溃'); sim.run(5000); }
          else { for (const n of [a, ...rest]) sim.down(n, 15_000, '断电'); sim.run(16_000); }
          sim.heal();
          assert.equal(sim.settle(3 * MINUTE), gone, name);
          for (const n of rest) assert.ok(n.disk.backups.some((x) => exclusive(had, x) <= 5 * POLL), `${name}：${n.id} 留了一份`);
          assert.deepEqual(sim.problems, [], name);
        }
      }
    }
  }
});

test('升级途中主是别的节点（n3）、中间又用旧版重启过一次：断开的入口排在它前面，主刚升级完就回来，留下的也是主的数据', { skip: !!REPLAY }, () => {
  for (const seconds of [4, 8, 60]) {
    const sim = cluster({ oldNodes: [false, false, true, false], seed: 91 }, 2);
    const [, b, c] = sim.nodes as [Node, Node, Node, Node];
    sim.run(5 * MINUTE);
    sim.split([0, 1, 0, 0]);
    sim.run(10 * MINUTE);
    sim.down(c, 3000, '重启');
    sim.run(20 * MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['b', 'c']);
    c.old = false;
    sim.down(c, 3000, '升级');
    while (!sim.serving().includes(c)) sim.step();
    sim.run(seconds * 1000);
    teamStays(sim, b, `升级好 ${seconds} 秒后连通`);
  }
});

test('d 被隔开几小时，另一边的主正好在重启或停着时连通：跟着它的入口不去跟 d', { skip: !!REPLAY }, () => {
  for (const down of [3000, RESPAWN, 10 * MINUTE]) {
    for (let seed = 1; seed <= 5; seed++) {
      const { sim, a, b, d } = four(seed);
      sim.split([0, 0, 0, 1]);
      sim.run(10_000);
      sim.down(a, Infinity, '崩溃');
      sim.run(4 * 60 * MINUTE);
      assert.deepEqual(sim.serving(), [b, d]);
      const had = b.disk.data!;
      sim.down(b, down, '崩溃');
      sim.run(1000);
      sim.heal();
      sim.run(3 * MINUTE);
      const [left, ...more] = sim.serving() as [Node];
      assert.deepEqual([...sim.problems, ...more], []);
      assert.ok(left !== d && exclusive(had, left.disk.data!) <= 3 * POLL, `b 停 ${down}，种子 ${seed}：留下的是 ${left.id}`);
    }
  }
});

test('关了一阵才回来的节点不顶掉在服务的主，哪怕它排得更前、单独当过主', { skip: !!REPLAY }, () => {
  for (let seed = 1; seed <= 5; seed++) {
    // a 一台隔在外面当主，另外三台换成 b；a 停了，连通之后很久才回来
    const { sim, a, b } = four(seed);
    sim.split([1, 0, 0, 0]);
    sim.run(30 * MINUTE);
    sim.down(a, Infinity, '关机');
    sim.heal();
    sim.run(20 * MINUTE);
    const had = b.disk.data!;
    a.bootAt = sim.now;
    sim.run(2 * MINUTE);
    assert.deepEqual([sim.serving().map((n) => n.id), sim.demotions, sim.problems], [['b'], [], []]);
    assert.ok(exclusive(had, b.disk.data!) === 0 && a.disk.backups.length > 0);
  }
  // 只停了十来秒也一样：它停着的时候网络通了，回来看得到 b 在当主
  for (let seed = 1; seed <= 5; seed++) {
    const { sim, a, b } = four(seed);
    sim.split([1, 0, 0, 0]);
    sim.run(30 * MINUTE);
    const had = b.disk.data!;
    sim.down(a, RESPAWN, '崩溃');
    sim.run(5 * POLL);
    sim.heal();
    sim.run(2 * MINUTE);
    assert.deepEqual([sim.serving().map((n) => n.id), sim.demotions, sim.problems], [['b'], [], []]);
    assert.ok(exclusive(had, b.disk.data!) === 0 && a.disk.backups.length > 0);
  }
});

test('刚连通才转过来跟它的节点不算在它那一边', { skip: !!REPLAY }, () => {
  // b 一台隔在外面几小时；a 带着 c、d，断线前刚换成 c。旧版的 d 一连通就按排名改跟 b
  for (let seed = 1; seed <= 5; seed++) {
    const { sim, a, b, c } = four(seed, ['d']);
    sim.split([0, 1, 0, 0]);
    sim.run(2 * 60 * MINUTE);
    sim.down(a, Infinity, '崩溃');
    sim.run(20 * POLL);
    assert.deepEqual(sim.serving().map((n) => n.id), ['b', 'c']);
    const had = c.disk.data!;
    sim.heal();
    sim.run(2 * MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['c'], `种子 ${seed}`);
    assert.ok(exclusive(had, c.disk.data!) === 0);
  }
});

test('错过升级的旧版 d 关了几天，回来时先隔着网络单独当了主：a 这两天断过电、跳过时间、卡住过都留得下；全停之后 d 先开机也一样。d 单独启动过几次的留不下，都有备份', { skip: !!REPLAY }, () => {
  const upgradedWithout = (seed: number) => {
    const sim = cluster({ oldNodes: [true, true, true, true], seed });
    const [a, b, c, d] = sim.nodes as [Node, Node, Node, Node];
    sim.down(d, Infinity, '关机');
    sim.run(MINUTE);
    for (const n of [b, c, a]) { n.old = false; sim.down(n, 3000, '升级'); sim.run(30_000); }
    sim.run(2 * 60 * MINUTE);
    return { sim, abc: [a, b, c] as const, a, d };
  };
  for (let seed = 1; seed <= 5; seed++) {
    for (const [what, happens, boots] of [
      ['没出事', () => {}, 1],
      ['断电', (sim: Sim, abc: readonly Node[]) => { for (const n of abc) sim.down(n, 5 * MINUTE, '断电'); }, 1],
      ['跳时间', (sim: Sim, [a]: readonly Node[]) => sim.jump(a!, 30_000), 1],
      ['卡住', (sim: Sim, [a]: readonly Node[]) => sim.pause(a!, 14_500), 1],
      ['断电', (sim: Sim, abc: readonly Node[]) => { for (const n of abc) sim.down(n, 5 * MINUTE, '断电'); }, 3],
    ] as Array<[string, (sim: Sim, abc: readonly Node[]) => void, number]>) {
      const { sim, abc, d } = upgradedWithout(seed);
      happens(sim, abc);
      sim.run(2 * 60 * MINUTE);
      const had = sim.serving()[0]!.disk.data!;
      sim.split([0, 0, 0, 1]);
      for (let i = 0; i < boots; i++) { if (sim.up(d)) sim.down(d, Infinity, '关机'); d.bootAt = sim.now; sim.run(15_000); }
      sim.heal();
      sim.run(5 * POLL);
      const left = sim.settle(3 * MINUTE)!;
      assert.deepEqual(sim.problems, []);
      assert.equal(left !== d && exclusive(had, left.disk.data!) === 0, boots === 1, `${what}，d 启动 ${boots} 次，种子 ${seed}`);
      if (left === d) assert.ok(sim.nodes.some((n) => n.disk.backups.some((x) => exclusive(had, x) <= 5 * POLL)));
    }
    // a、b、c 全停，d 早几秒启动、自己当了主：a 不跟它
    for (const lead of [2, 5, 10, 60]) {
      const { sim, abc, a, d } = upgradedWithout(seed);
      const had = a.disk.data!;
      for (const n of abc) sim.down(n, (30 + lead) * 1000, '断电');
      d.bootAt = sim.now + 30_000;
      sim.run(3 * MINUTE);
      assert.equal(sim.settle(3 * MINUTE), a, `d 早 ${lead} 秒`);
      assert.ok(exclusive(had, a.disk.data!) <= POLL);
    }
  }
});

// ── 逐个列出的情形：每种新旧搭配、每种排名都跑一遍，做不到的列在期望里 ─────────────────────────

/** 名字按排名写：'新旧' = a 新、b 旧 */
const label = (oldNodes: boolean[]) => oldNodes.map((o) => (o ? '旧' : '新')).join('');
const versions = (size: number) => Array.from({ length: 2 ** size }, (_, bits) => Array.from({ length: size }, (_, i) => !!(bits >> i & 1)));

/**
 * 三台：lead 当主写了半小时，stale 手里是半小时前的数据，third 是普通的一台。stale 以各种方式回来，看 lead 写的还在不在。
 * 返回丢没丢；覆盖掉的那份必须有备份（全是旧版的不查：旧版跟随之前不备份）。
 */
function staleReturns(oldNodes: boolean[], stale: number, lead: number, was: string, back: string, seed: number): boolean {
  const name = `${label(oldNodes)}，${'abc'[stale]} 拿着旧数据（${was}），主是 ${'abc'[lead]}，${back}`;
  const sim = cluster({ oldNodes, seed }, was === '当过主' ? stale : lead);
  const [s, l, t] = [sim.nodes[stale]!, sim.nodes[lead]!, sim.nodes[3 - stale - lead]!];
  const cutOff = (n: number) => { sim.net = [0, 1, 2].map((i) => (i === n ? 1 : 0)); };
  sim.down(s, Infinity, '关机');
  if (was === '当过主') { sim.down(t, Infinity, '关机'); sim.run(40_000); t.bootAt = sim.now; }
  sim.run(30 * MINUTE);
  if (was === '自己启动过几次') {
    cutOff(stale);
    for (let i = 0; i < 3; i++) { s.bootAt = sim.now; sim.run(25_000); sim.down(s, Infinity, '关机'); }
    sim.net = [0, 0, 0];
  }
  assert.deepEqual(sim.serving(), [l], name);
  if (back === '主崩溃时启动' || back === '主重启时启动') {
    if (back === '主崩溃时启动') sim.down(l, RESPAWN, '崩溃'); else sim.down(l, 3000, '重启');
    sim.run(seed * 700);
    s.bootAt = sim.now;
  } else if (back === '和第三台一起隔着网络启动') {
    // 第三台是空的：不会替旧数据作证
    cutOff(lead);
    sim.down(t, 100, '重装');
    t.disk.data = t.disk.state = null;
    s.bootAt = sim.now + 100;
    sim.run(MINUTE);
  } else { cutOff(stale); s.bootAt = sim.now; sim.run(back === '隔着网络启动半分钟' ? MINUTE / 2 : 10 * MINUTE); }
  const had = l.disk.data!;
  sim.heal();
  sim.run(5 * POLL);
  const left = sim.settle(3 * MINUTE);
  assert.deepEqual(sim.problems, [], name);
  const lost = exclusive(had, left!.disk.data!) > 5 * POLL;
  if (lost && oldNodes.includes(false)) assert.ok(sim.nodes.some((n) => n.disk.backups.some((d) => exclusive(had, d) < FAILOVER + POLL)), `${name}：没有备份`);
  return lost;
}

test('拿着旧数据的节点回来（三台、每种新旧搭配和排名）：盖不掉主的数据；做不到的只有旧版节点排在主的前面，或它和主都是旧版，这时都有备份', { skip: !!REPLAY }, () => {
  let seed = 0;
  for (const was of ['当过主', '只跟过', '自己启动过几次']) {
    for (const back of ['主崩溃时启动', '主重启时启动', '隔着网络启动半分钟', '隔着网络启动十分钟', '和第三台一起隔着网络启动']) {
      for (const oldNodes of versions(3)) {
        for (const [stale, lead] of [[0, 1], [0, 2], [1, 0], [1, 2], [2, 0], [2, 1]] as const) {
          // 旧版的拿着旧数据：开机 3 秒没看到主就自己当，从不让给排在后面的；旧版的主回来看到有主就跟
          const hopeless = oldNodes[stale] && (stale < lead || oldNodes[lead]);
          seed = seed % 7 + 1;
          const lost = staleReturns(oldNodes, stale, lead, was, back, seed);
          if (!hopeless) assert.ok(!lost, `${label(oldNodes)}，${'abc'[stale]} 拿着旧数据（${was}），主是 ${'abc'[lead]}，${back}，种子 ${seed}`);
        }
      }
    }
  }
});

test('新版的主停了十几秒以上、排在后面的旧版节点拿着旧数据启动：有新版入口排在它前面就挡得住，没有就被它盖掉（有备份）', { skip: !!REPLAY }, () => {
  for (const [third, kept] of [[0, true], [2, false]] as const) {
    // 名字顺序：third 在最前或最后；主是剩下两台里靠前的，旧版的靠后
    const [lead, stale] = third === 0 ? [1, 2] : [0, 1];
    const sim = cluster({ oldNodes: [0, 1, 2].map((i) => i === stale), seed: 51 }, lead);
    sim.down(sim.nodes[stale]!, Infinity, '关机');
    sim.run(30 * MINUTE);
    const had = sim.nodes[lead]!.disk.data!;
    sim.down(sim.nodes[lead]!, MINUTE, '机器重启');
    sim.run(1000);
    sim.nodes[stale]!.bootAt = sim.now;
    sim.run(2 * MINUTE);
    const left = sim.settle(MINUTE)!;
    assert.deepEqual(sim.problems, []);
    assert.equal(exclusive(had, left.disk.data!) < 5 * POLL, kept);
    if (!kept) assert.ok(sim.nodes.filter((n) => !n.old).every((n) => n.disk.backups.some((d) => exclusive(had, d) < 5 * POLL)), '主和入口都各自备份了');
  }
});

test('隔开期间原来的主这边重启、崩溃、换主多少次，连通后留下的都是这边', { skip: !!REPLAY }, () => {
  const often = (sim: Sim, times: number, one: (i: number) => void) => { for (let i = 0; i < times; i++) { one(i); sim.run(5 * MINUTE); } };
  for (let seed = 1; seed <= 5; seed++) {
    for (const [how, times] of [['崩溃', 1], ['崩溃', 6], ['重启', 1], ['重启', 8], ['换主', 6]] as const) {
      // a 是主，b 跟着它，c 一台在另一边
      const sim = cluster({ oldNodes: [false, false, false], seed });
      sim.net = [0, 0, 1];
      sim.run(65 * MINUTE);
      often(sim, times, () => {
        const lead = sim.serving().find((n) => n.id !== 'c')!;
        sim.down(lead, how === '换主' ? MINUTE : how === '崩溃' ? RESPAWN : 3000, how === '重启' ? '重启' : '崩溃');
      });
      const lead = sim.serving().find((n) => n.id !== 'c')!;
      const had = lead.disk.data!;
      sim.heal();
      sim.run(5 * POLL);
      const name = `${how} ${times} 次，种子 ${seed}`;
      assert.equal(sim.settle(MINUTE)?.id, lead.id, name);
      assert.ok(exclusive(had, lead.disk.data!) === 0, name);
      assert.deepEqual(sim.problems, [], name);

      // a 拿着换主之前的旧数据隔着网络启动，b、c 那边先只当了一分钟主，之后同样折腾
      const stale = cluster({ oldNodes: [false, false, false], seed });
      const [a] = stale.nodes as [Node];
      stale.down(a, Infinity, '关机');
      stale.run(MINUTE);
      stale.net = [1, 0, 0];
      a.bootAt = stale.now;
      often(stale, times, () => {
        const now = stale.serving().find((n) => n !== a)!;
        stale.down(now, how === '换主' ? MINUTE : how === '崩溃' ? RESPAWN : 3000, how === '重启' ? '重启' : '崩溃');
      });
      stale.run(2 * 60 * MINUTE);
      const right = stale.serving().find((n) => n !== a)!;
      const theirs = right.disk.data!;
      stale.heal();
      stale.run(5 * POLL);
      assert.equal(stale.settle(MINUTE)?.id, right.id, `旧数据，${name}`);
      assert.ok(exclusive(theirs, right.disk.data!) === 0, `旧数据，${name}`);
    }
  }
  // 只有两台、谁都没法作证：主只停了一下，靠自己的时钟知道没换过主
  const two = cluster({ oldNodes: [false, false], seed: 6 });
  two.net = [0, 1];
  two.run(60 * MINUTE);
  often(two, 5, () => two.down(two.nodes[0]!, RESPAWN, '崩溃'));
  two.heal();
  two.run(5 * POLL);
  assert.equal(two.settle(MINUTE)?.id, 'a');
});

test('两台新版主只有一个方向连得上、时长不一：不会一起让位，最后剩一台，原来那任主写的还在', { skip: !!REPLAY }, () => {
  for (let seconds = 2; seconds <= 40; seconds++) {
    for (let seed = 1; seed <= 12; seed++) {
      for (const one of ['a>b', 'b>a']) {
        const name = `${one} 不通 ${seconds} 秒，种子 ${seed}`;
        const sim = cluster({ oldNodes: [false, false], seed }, 1);
        const b = sim.nodes[1]!;
        sim.net = [0, 1];
        sim.run(10 * MINUTE);
        assert.equal(sim.serving().length, 2);
        const had = b.disk.data!;
        sim.heal();
        sim.blocked.add(one);
        sim.run(seconds * 1000 + seed * 80);
        sim.blocked.clear();
        sim.run(5 * POLL);
        const left = sim.settle(2 * MINUTE)!;
        assert.deepEqual(sim.problems, [], name);
        assert.equal(sim.demotions.length, 1, `${name}：让位的只有一台`);
        assert.ok(exclusive(had, left.disk.data!) === 0 || b.disk.backups.some((d) => exclusive(had, d) === 0), name);
        // 等不到裁定满 isolatedMs 才预告、按排名让
        if (seconds * 1000 < ISOLATED - 2 * POLL) assert.equal(left.id, 'b', name);
      }
    }
  }
});

test('谁都连不上 d、d 连得上别人（防火墙只放行出去的）：主冷启动之后 d 比过数据，照样跟它或让位；d 的更新就留着，不被盖掉', { skip: !!REPLAY }, () => {
  const blocked = (seed: number) => {
    const all = four(seed);
    for (const n of ['a', 'b', 'c']) all.sim.blocked.add(`${n}>d`);
    all.sim.run(MINUTE);
    assert.deepEqual(all.sim.serving(), [all.a]);
    return all;
  };
  for (let seed = 1; seed <= 5; seed++) {
    for (const [name, off] of [['三台一起停', 'abc'], ['四台一起停', 'abcd']] as const) {
      const { sim, a, d } = blocked(seed);
      const had = a.disk.data!;
      for (const id of off) sim.down(sim.node(id), 20_000, '断电');
      sim.run(2 * MINUTE);
      assert.deepEqual([sim.serving().map((n) => n.id), d.run?.following], [['a'], 'a'], `${name}，种子 ${seed}`);
      assert.ok(exclusive(had, a.disk.data!) <= POLL);
      // d 那边也算核对过了：之后 a 再重启就是普通的重启
      sim.run(MINUTE);
      assert.ok(!JSON.parse(a.disk.state!).history.some((r: { cold?: true }) => r.cold), name);
      assert.deepEqual(sim.problems, []);
    }
    // 三台停了几小时，这期间只有 d 在服务：它们回来也不顶掉它，防火墙放开后留下的是它的数据
    const { sim, a, b, c, d } = blocked(seed);
    for (const n of [a, b, c]) sim.down(n, 3 * 60 * MINUTE, '断电');
    sim.run(3 * 60 * MINUTE + 5 * MINUTE);
    assert.ok(sim.serving().includes(d) && !sim.demotions.some((x) => x.from === 'd'));
    const had = d.disk.data!;
    sim.heal();
    assert.ok(exclusive(had, sim.settle(2 * MINUTE)!.disk.data!) === 0);
  }
  // a 拿着换主之前的旧数据单独启动，它谁都问不到、别人都问得到它：在服务的主和它的入口都不理它
  for (let seed = 1; seed <= 5; seed++) {
    const { sim, a, b } = four(seed);
    sim.down(a, Infinity, '关机');
    sim.run(30 * MINUTE);
    assert.deepEqual(sim.serving(), [b]);
    const had = b.disk.data!;
    for (const n of ['b', 'c', 'd']) sim.blocked.add(`a>${n}`);
    a.bootAt = sim.now;
    sim.run(10 * MINUTE);
    assert.deepEqual([sim.demotions, sim.nodes.map((n) => n.run?.following)], [[], [null, null, 'b', 'b']]);
    assert.ok(exclusive(had, b.disk.data!) === 0);
  }
});

test('升级过一半：从旧版升上来、已经同步过的节点当了主，更早的入口回来也不会被当成更新的（U2）', { skip: !!REPLAY }, () => {
  for (let seed = 1; seed <= 10; seed++) {
    const sim = cluster({ oldNodes: [true, true, false, false], seed });
    const [a, b, c, d] = sim.nodes as [Node, Node, Node, Node];
    sim.run(MINUTE);
    sim.down(d, Infinity, '关机');
    sim.down(a, Infinity, '崩溃');
    sim.run(MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['b']);
    sim.down(c, Infinity, '关机');
    a.old = false;
    a.bootAt = sim.now;
    sim.run(20_000);
    sim.down(b, Infinity, '断电');
    sim.run(2 * MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['a']);
    for (const n of [d, c]) {
      const had = a.disk.data!;
      n.bootAt = sim.now;
      sim.run(MINUTE);
      assert.deepEqual(sim.serving().map((x) => x.id), ['a'], `${n.id} 回来之后，种子 ${seed}`);
      assert.equal(n.run?.following, 'a');
      assert.ok(exclusive(had, a.disk.data!) === 0);
    }
    assert.deepEqual([...sim.problems, ...sim.demotions.filter((x) => x.from === 'a')], []);
  }
});

test('入口手里有别处拿不到的数据，跟随一台没有这些数据的主之前先备份：主那边服务更久、或是旧版的拿着旧数据，都一样', { skip: !!REPLAY }, () => {
  // b 接 a 的班写了几秒，c 跟着同步过；b、c 都停了，a 自己启动服务得更久；b 再也不回来，那几秒只在 c 手里
  const sim = cluster({ oldNodes: [false, false, false], seed: 61 });
  const [a, b, c] = sim.nodes as [Node, Node, Node];
  sim.down(a, Infinity, '崩溃');
  sim.run(2 * FAILOVER + 8 * POLL);
  assert.deepEqual(sim.serving().map((n) => n.id), ['b']);
  sim.run(10 * POLL);
  sim.down(c, Infinity, '崩溃');
  sim.down(b, Infinity, '崩溃');
  const only = c.disk.data!;
  a.bootAt = sim.now;
  sim.run(5 * MINUTE);
  c.bootAt = sim.now;
  sim.run(MINUTE);
  assert.deepEqual(sim.serving().map((n) => n.id), ['a']);
  assert.equal(c.run?.following, 'a');
  assert.ok(c.disk.backups.some((d) => exclusive(only, d) === 0));
  assert.deepEqual(sim.problems, []);

  // 主 b 是旧版的，崩溃时旧版的 a 拿着旧数据回来当了主，b 回来就跟它、不备份：只有新版的 c 能留下一份
  const old = cluster({ oldNodes: [true, true, false], seed: 62 }, 1);
  const [oa, ob, oc] = old.nodes as [Node, Node, Node];
  old.down(oa, Infinity, '关机');
  old.run(30 * MINUTE);
  const had = ob.disk.data!;
  old.down(ob, RESPAWN, '崩溃');
  oa.bootAt = old.now;
  old.run(MINUTE);
  assert.deepEqual(old.serving(), [oa]);
  assert.equal(oc.disk.backups.filter((d) => exclusive(had, d) < 5 * POLL).length, 1);
});

test('旧主隔着网络单独当主多久都一样：新主那边只要还有人接着服务，留下的就是新主的数据', { skip: !!REPLAY }, () => {
  for (const stale of [0, 1, 2]) {
    for (const reign of [1, 5, 30]) {
      for (const alone of [0.5, 10, 120]) {
        // 连通时新主在；新主正好在重启；新主再也不回来，只剩从它那里同步过的跟随者
        for (const then of ['在', '重启', '不在'] as const) {
          const name = `旧主是 ${'abc'[stale]}，新主当了 ${reign} 分钟，旧主单独 ${alone} 分钟，连通时新主${then}`;
          const sim = cluster({ oldNodes: [false, false, false], seed: 11 }, stale);
          sim.down(sim.nodes[stale]!, Infinity, '关机');
          sim.run(2 * FAILOVER + 5 * POLL);
          const now = sim.serving()[0]!;
          sim.run(reign * MINUTE);
          const had = now.disk.data!;
          sim.net[stale] = 1;
          sim.nodes[stale]!.bootAt = sim.now;
          sim.run(alone * MINUTE + ISOLATED);
          if (then !== '在') sim.down(now, then === '重启' ? RESPAWN : Infinity, then);
          sim.heal();
          sim.run(2 * MINUTE);
          assert.equal(sim.serving().length, 1, name);
          assert.ok(exclusive(had, sim.serving()[0]!.disk.data!) < 5 * POLL, name);
        }
      }
    }
  }
  // 新主那边整个停着、只有旧主在服务：两边都写过对方没有的，留下服务得久的那边，另一边有备份
  for (const [reign, alone, left] of [[10, 1, 'b'], [1, 10, 'a']] as const) {
    const sim = cluster({ oldNodes: [false, false], seed: 12 });
    const [a, b] = sim.nodes as [Node, Node];
    sim.down(a, Infinity, '关机');
    sim.run(reign * MINUTE);
    sim.down(b, Infinity, '关机');
    a.bootAt = sim.now;
    sim.run(alone * MINUTE);
    const had = { a: a.disk.data!, b: b.disk.data! };
    b.bootAt = sim.now;
    sim.run(5 * POLL);
    assert.equal(sim.settle(2 * MINUTE)?.id, left);
    const [other, lost] = left === 'a' ? [b, had.b] : [a, had.a];
    assert.ok(other.disk.backups.some((d) => exclusive(lost, d) === 0), '另一边写的在备份里');
  }
});

test('主正常重启或崩溃后被拉起（RestartSec=10）：主不变', { skip: !!REPLAY }, () => {
  const changed: string[] = [];
  for (const oldNodes of versions(3)) {
    for (const lead of [0, 1, 2]) {
      for (const [how, down] of [['重启', 2000], ['崩溃', RESPAWN]] as const) {
        for (let seed = 1; seed <= 5; seed++) {
          const sim = cluster({ oldNodes, seed }, lead);
          sim.down(sim.nodes[lead]!, down, how);
          sim.run(3 * FAILOVER);
          if (sim.serving()[0] !== sim.nodes[lead]) { changed.push(`${label(oldNodes)}，${'abc'[lead]} 是主，${how}`); break; }
        }
      }
    }
  }
  // 旧版的主回来时先等排在前面、有数据的节点：前面有旧版节点，主就换成它（新版节点会让它先来）
  const expected = versions(3).flatMap((oldNodes) => [0, 1, 2]
    .filter((lead) => oldNodes[lead] && oldNodes.slice(0, lead).includes(true))
    .flatMap((lead) => ['重启', '崩溃'].map((how) => `${label(oldNodes)}，${'abc'[lead]} 是主，${how}`)));
  assert.deepEqual(changed, expected);
});

test('逐台升级（先入口、最后主）：每一步都有主，主不变，没有节点让位；再逐台回退也只剩一台主、数据不丢', { skip: !!REPLAY }, () => {
  for (const lead of [0, 1, 2, 3]) {
    const sim = cluster({ oldNodes: [true, true, true, true], seed: lead + 1 }, lead);
    const order = [...sim.nodes.filter((_, i) => i !== lead), sim.nodes[lead]!];
    const restart = (n: Node, old: boolean) => {
      n.old = old;
      sim.down(n, 3000, old ? '回退' : '升级');
      sim.run(90_000);
    };
    for (const n of order) {
      restart(n, false);
      assert.deepEqual(sim.serving(), [sim.nodes[lead]], `主是 ${'abcd'[lead]}，升级 ${n.id} 之后`);
    }
    assert.deepEqual(sim.demotions, []);
    const had = sim.nodes[lead]!.disk.data!;
    for (const n of order) restart(n, true);
    const left = sim.settle(MINUTE);
    assert.deepEqual(sim.problems, []);
    assert.ok(exclusive(had, left!.disk.data!) < 5 * POLL);
  }
});

test('关着机错过升级的旧主：离线升级好再联网，不盖掉新主的数据，哪怕它升级前用旧版单独当过几次主、届数比新主还大', { skip: !!REPLAY }, () => {
  for (const others of versions(2)) {
    const sim = cluster({ oldNodes: [true, ...others], seed: 21 });
    const a = sim.nodes[0]!;
    sim.down(a, Infinity, '关机');
    sim.run(10 * MINUTE);
    const [lead] = sim.serving() as [Node];
    sim.net[0] = 1;
    for (let i = 0; i < 4; i++) { a.bootAt = sim.now; sim.run(20_000); sim.down(a, Infinity, '关机'); }
    a.old = false;
    a.bootAt = sim.now;
    sim.run(MINUTE);
    const term = (n: Node) => JSON.parse(n.disk.state!).term;
    assert.ok(sim.serving().includes(a) && term(a) > term(lead), '离线时自己当着主');
    const had = lead.disk.data!;
    sim.heal();
    sim.run(5 * POLL);
    const left = sim.settle(2 * MINUTE)!;
    assert.deepEqual(sim.problems, []);
    assert.equal(left, lead, label([false, ...others]));
    assert.ok(exclusive(had, left.disk.data!) < 5 * POLL);
  }
});

test('旧版主升级时一台入口都不在：它接着当主，之后回来的入口拿着当时的数据也不顶掉它', { skip: !!REPLAY }, () => {
  for (const lead of [0, 1]) {
    for (const restarts of [0, 1]) {
      const sim = cluster({ oldNodes: [lead === 0, lead === 1], seed: 31 }, lead);
      const [l, f] = [sim.nodes[lead]!, sim.nodes[1 - lead]!];
      sim.run(MINUTE);
      sim.down(f, Infinity, '关机');
      l.old = false;
      sim.down(l, 3000, '升级');
      sim.run(30 * MINUTE);
      if (restarts) { sim.down(l, 3000, '重启'); sim.run(30 * MINUTE); }
      const had = l.disk.data!;
      f.bootAt = sim.now;
      sim.run(5 * POLL);
      assert.equal(sim.settle(MINUTE), l, `主是 ${l.id}，重启 ${restarts} 次`);
      assert.deepEqual([...sim.problems, ...sim.demotions], []);
      assert.ok(exclusive(had, l.disk.data!) < POLL);
    }
  }
});

test('没有来历的数据按最旧的算：刚升级、还没同步过就接任的，原来的主回来后让位，写的在备份里；隔开时另一边由旧版当过主，也还是原来的主留下', { skip: !!REPLAY }, () => {
  const saved = (n: Node, data: Data) => n.disk.backups.some((d) => exclusive(data, d) === 0);
  const era = cluster({ oldNodes: [false, true, false], seed: 41 });
  era.net = [0, 1, 1];
  era.run(5 * MINUTE);
  assert.deepEqual(era.serving().map((n) => n.id), ['a', 'b']);
  era.down(era.nodes[1]!, Infinity, '关机');
  era.run(MINUTE);
  const c = era.nodes[2]!.disk.data!;
  era.heal();
  era.run(MINUTE);
  assert.deepEqual(era.serving().map((n) => n.id), ['a']);
  assert.ok(saved(era.nodes[2]!, c));

  const unmarked = cluster({ oldNodes: [false, true], seed: 42 });
  unmarked.run(20 * MINUTE);
  unmarked.down(unmarked.nodes[0]!, Infinity, '关机');
  unmarked.nodes[1]!.old = false;
  unmarked.down(unmarked.nodes[1]!, 3000, '升级');
  unmarked.run(5 * MINUTE);
  const b = unmarked.nodes[1]!.disk.data!;
  unmarked.nodes[0]!.bootAt = unmarked.now;
  unmarked.run(5 * POLL);
  assert.equal(unmarked.settle(MINUTE)?.id, 'a');
  assert.ok(saved(unmarked.nodes[1]!, b));
});

test('等着更新的新版节点接任时，照样替它挡住排在它前面的旧版节点', { skip: !!REPLAY }, () => {
  // a 新、b 旧，都拿着半小时前的数据；c 一直跟着主 d。d 再也不回来，a、b 启动：b 只看排在前面的 a 有没有数据
  for (let seed = 1; seed <= 5; seed++) {
    const sim = cluster({ oldNodes: [false, true, false, false], seed }, 3);
    const [a, b, c, d] = sim.nodes as [Node, Node, Node, Node];
    sim.down(a, Infinity, '关机');
    sim.down(b, Infinity, '关机');
    sim.run(30 * MINUTE);
    const had = d.disk.data!;
    sim.down(d, Infinity, '断电');
    a.bootAt = b.bootAt = sim.now;
    sim.run(MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['c'], `种子 ${seed}`);
    assert.ok(exclusive(had, c.disk.data!) < 5 * POLL);
    assert.deepEqual(sim.problems, []);
  }
});

test('没人作证当上的主被别的节点接过班，之后又自己启动：另记一任，盖不掉接班的那台写的', { skip: !!REPLAY }, () => {
  const sim = cluster({ oldNodes: [false, false, false], seed: 81 });
  const [a, b, c] = sim.nodes as [Node, Node, Node];
  // b 一直不在，a 就一直没和每台核对过
  sim.down(b, Infinity, '关机');
  sim.down(a, MINUTE, '断电');
  sim.down(c, MINUTE, '断电');
  sim.run(10 * MINUTE);
  assert.deepEqual(sim.serving().map((n) => n.id), ['a']);
  sim.down(a, Infinity, '关机');
  sim.run(10 * MINUTE);
  assert.deepEqual(sim.serving().map((n) => n.id), ['c']);
  sim.net = [1, 0, 0];
  a.bootAt = sim.now;
  sim.run(120 * MINUTE);
  assert.equal(sim.serving().length, 2);
  const had = c.disk.data!;
  sim.heal();
  sim.run(MINUTE);
  assert.deepEqual(sim.serving().map((n) => n.id), ['c']);
  assert.equal(a.run?.following, 'c');
  assert.ok(exclusive(had, c.disk.data!) === 0);
  assert.deepEqual(sim.problems, []);
});

test('三台都在当主、三份数据两两比较是一个圈：让位的不再回来挑战，两次让位就定下来', { skip: !!REPLAY }, () => {
  const parts: Array<Array<[number, number]>> = [[[0, 1000]], [[0, 800], [1, 300]], [[0, 800], [1, 150], [2, 280]]];
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const sim = new Sim({ oldNodes: [false, false, false], seed: 1 });
    const at = (i: number) => sim.nodes[order[i]!]!;
    parts.forEach((part, i) => {
      const history = part.map(([w, s]) => ({ id: `r${w}`, by: at(w).id, term: w + 1, ms: s * 1000 }));
      const n = at(i);
      n.disk.data = part.map(([w, s]) => ({ lead: -1 - w, ms: s * 1000 }));
      n.disk.state = JSON.stringify({ term: i + 1, history, led: { reign: history.at(-1)!.id, wall: sim.now - POLL, up: sim.now - POLL, ms: history.at(-1)!.ms } });
      n.bootAt = sim.now;
    });
    sim.net = [0, 1, 2];
    sim.run(9 * POLL);
    assert.equal(sim.serving().length, 3);
    const newer = (i: number, k: number) => compareHistory(...([i, k].map((x) => JSON.parse(at(x).disk.state!).history) as [History, History]), at(0).cfg) > 0;
    assert.ok(newer(0, 1) && newer(1, 2) && newer(2, 0), '两两比较是一个圈');
    sim.heal();
    sim.run(5 * MINUTE);
    assert.ok(sim.settle(MINUTE));
    assert.equal(sim.demotions.length, 2, `${order}`);
    assert.deepEqual(sim.problems, []);
  }
});

test('一直没和每台核对过的主：换过主、重启过也不当成核对过；碰到旧版的主还是先让（代价写在文档里），碰到新版的照常比', { skip: !!REPLAY }, () => {
  // b 是主，a 和 c 拿着 b 当主之前的数据一起隔开启动；a 当了主、又换到 c：连通后 b 写的还在
  for (const bOld of [false, true]) {
    for (const then of ['重启', '换主']) {
      const sim = cluster({ oldNodes: [false, bOld, false], seed: 71 });
      const [a, b, c] = sim.nodes as [Node, Node, Node];
      sim.down(a, Infinity, '关机');
      sim.down(c, Infinity, '关机');
      sim.run(30 * MINUTE);
      sim.net = [0, 1, 0];
      a.bootAt = c.bootAt = sim.now;
      sim.run(5 * MINUTE);
      sim.down(sim.serving().find((n) => n !== b)!, then === '重启' ? 3000 : 2 * MINUTE, then);
      sim.run(MINUTE);
      const had = b.disk.data!;
      sim.heal();
      sim.run(5 * POLL);
      assert.equal(sim.settle(2 * MINUTE)?.id, 'b', `b ${bOld ? '旧' : '新'}，${then}`);
      assert.ok(exclusive(had, b.disk.data!) === 0);
      assert.deepEqual(sim.problems, []);
    }
  }
  // 反过来：全断电之后 a 当主好几天，关着机的旧版 d 隔着网络启动又连上。a 分不清 d 是不是接过班，让给它，写的在备份里；d 是新版就不会
  for (const dOld of [false, true]) {
    const sim = cluster({ oldNodes: [false, false, false, dOld], seed: 72 });
    const [a, b, c, d] = sim.nodes as [Node, Node, Node, Node];
    sim.down(d, Infinity, '关机');
    sim.run(30 * MINUTE);
    for (const n of [a, b, c]) sim.down(n, 5 * MINUTE, '断电');
    sim.run(3 * 60 * MINUTE);
    assert.deepEqual(sim.serving().map((n) => n.id), ['a']);
    sim.net = [0, 0, 0, 1];
    d.bootAt = sim.now;
    sim.run(MINUTE);
    const had = a.disk.data!;
    sim.heal();
    sim.run(5 * POLL);
    const left = sim.settle(3 * MINUTE)!;
    assert.deepEqual(sim.problems, []);
    assert.equal(left === d, dOld);
    if (dOld) assert.ok(a.disk.backups.some((x) => exclusive(had, x) === 0));
    else assert.ok(exclusive(had, left.disk.data!) === 0);
  }
});

test('网络隔开后两边各自当了主再连通：只留一台', { skip: !!REPLAY }, () => {
  const stayed: Record<string, string> = {};
  for (const oldNodes of versions(2)) {
    for (const lead of [0, 1]) {
      const sim = cluster({ oldNodes, seed: 7 }, lead);
      sim.net = [0, 1];
      sim.run(10 * MINUTE);
      assert.equal(sim.serving().length, 2);
      sim.heal();
      sim.run(5 * POLL);
      const left = sim.settle(MINUTE);
      assert.deepEqual(sim.problems, []);
      stayed[`${label(oldNodes)}，原来的主是 ${'ab'[lead]}`] = left!.id;
    }
  }
  assert.deepEqual(stayed, {
    // 都是新版：原来的主留下
    '新新，原来的主是 a': 'a', '新新，原来的主是 b': 'b',
    // 有旧版在：旧版只认排名，排在前面的留下
    '旧新，原来的主是 a': 'a', '旧新，原来的主是 b': 'a', '新旧，原来的主是 a': 'a', '新旧，原来的主是 b': 'a',
    '旧旧，原来的主是 a': 'a', '旧旧，原来的主是 b': 'a',
  });
});

test('只剩一台、全部断电后重来：都在几十秒内有主', { skip: !!REPLAY }, () => {
  const worst = { 跟随者只剩自己: 0, 断电后只回来一台: 0, 断电后都回来: 0 };
  const wait = (sim: Sim, name: keyof typeof worst) => {
    const from = sim.now;
    while (!sim.serving().length && sim.now - from < 5 * MINUTE) sim.step();
    worst[name] = Math.max(worst[name], (sim.now - from) / 1000);
  };
  for (const oldNodes of versions(3)) {
    for (let seed = 1; seed <= 5; seed++) {
      const alone = cluster({ oldNodes, seed });
      alone.down(alone.nodes[0]!, Infinity, '关机');
      alone.down(alone.nodes[1]!, Infinity, '关机');
      wait(alone, '跟随者只剩自己');
      const reboot = cluster({ oldNodes, seed });
      for (const n of reboot.nodes) reboot.down(n, Infinity, '断电');
      reboot.nodes[2]!.bootAt = reboot.now;
      reboot.step();
      wait(reboot, '断电后只回来一台');
      const all = cluster({ oldNodes, seed });
      for (const n of all.nodes) all.down(n, RESPAWN, '断电');
      all.run(RESPAWN);
      wait(all, '断电后都回来');
    }
  }
  assert.ok(worst.跟随者只剩自己 < 20 && worst.断电后只回来一台 < 25 && worst.断电后都回来 < 10, JSON.stringify(worst));
});

test('接任失败：交给下一台，自己不挡路；全都起不来时轮流隔一阵再试，修好就恢复', { skip: !!REPLAY }, () => {
  for (const oldNodes of versions(2)) {
    // a 是主；b 新版、排在最前的跟随者，接任会失败；c、d 是后面的
    const sim = cluster({ oldNodes: [false, false, ...oldNodes], seed: 3 });
    sim.nodes[1]!.broken = true;
    sim.down(sim.nodes[0]!, Infinity, '关机');
    sim.run(2 * FAILOVER + 3 * POLL + 20 * POLL);
    assert.equal(sim.failures, 1, label(oldNodes));
    // c、d 的数据一样新；c 等 b 的时候对旧版的 d 报的是「不用等我」，所以旧版的 d 可能先接任
    const next = sim.serving().map((n) => n.id);
    assert.ok(next.length === 1 && (next[0] === 'c' || (next[0] === 'd' && oldNodes[1])), `${label(oldNodes)}：接任的是 ${next}`);
    sim.run(MINUTE);
    assert.equal(sim.nodes[1]!.run?.following, next[0], 'b 重新起来后跟着新主');
    assert.equal(sim.nodes[1]!.disk.backups.length, 1, 'b 自己的数据覆盖之前备份过一次');
    assert.deepEqual(sim.problems, []);
  }
  // 三台都起不来：每台都轮到过，之间隔着一分钟左右；其中一台修好后，轮到它就恢复
  const all = cluster({ oldNodes: [false, false, false], seed: 4 });
  for (const n of all.nodes) { n.broken = true; all.down(n, RESPAWN, '断电'); }
  const tried = new Set<string>();
  for (const end = all.now + 10 * MINUTE; all.now < end;) { all.step(); for (const n of all.nodes) if (n.readyAt) tried.add(n.id); }
  assert.deepEqual([...tried].sort(), ['a', 'b', 'c']);
  assert.ok(all.failures >= 5 && all.failures <= 20, `十分钟里试了 ${all.failures} 次`);
  assert.equal(all.nodes.reduce((sum, n) => sum + n.disk.backups.length, 0), 0, '没有被覆盖就不备份，反复重试不会把盘写满');
  all.nodes[2]!.broken = false;
  assert.equal(all.settle(5 * MINUTE)?.id, 'c');
  assert.deepEqual(all.problems, []);
});

test('旧版节点接任失败后一直报自己是主：新版节点不跟它，照样有主；还跟着它的旧版节点要等它重启', { skip: !!REPLAY }, () => {
  const sim = cluster({ oldNodes: [false, true, false, true], seed: 5 });
  sim.nodes[1]!.broken = true;
  sim.down(sim.nodes[0]!, Infinity, '关机');
  sim.run(2 * MINUTE);
  assert.equal(sim.nodes[1]!.run!.status('c', sim.now).role, 'leader');
  assert.deepEqual(sim.serving(), [sim.nodes[2]], 'c 接任，不让给 b');
  assert.equal(sim.nodes[3]!.run?.following, 'b', '旧版的 d 只看 b 报的角色');
  sim.nodes[1]!.broken = false;
  sim.down(sim.nodes[1]!, RESPAWN, '有人重启了它');
  sim.run(MINUTE);
  assert.deepEqual(sim.serving(), [sim.nodes[2]]);
  assert.deepEqual([sim.nodes[1]!.run?.following, sim.nodes[3]!.run?.following], ['c', 'c']);
  assert.deepEqual(sim.problems, []);
});
