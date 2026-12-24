// packages/server/tests/cluster-simulation-random.test.mts
// 选主规则（docs/multi-relay.md 第 3 节）的模拟测试：几千段随机故障，再和旧规则比。逐个列出的情形在 cluster-simulation.test.mts，模拟器在 fixtures/cluster-sim.mts。
// 单独成文件：两个文件各要跑一阵，node --test 按文件并行。改了规则就 SIM_RUNS=20 多跑一些。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPLAY, finish, plan, play, report, seeds, setup } from './fixtures/cluster-sim.mts';
import type { Mode } from './fixtures/cluster-sim.mts';

const MINUTE = 60_000;

test('随机故障（全是新版、新旧混跑、边跑边升级回退，各上千段）：最后都只剩一台主；不会一起让位；写得多两倍的不会被盖掉；新版节点被覆盖的都有备份', () => {
  const seen = { demoted: 0, failed: 0, backups: 0 };
  for (const mode of ['new', 'mixed', 'rolling'] as const) {
    for (const seed of seeds(mode, mode === 'new' ? 1000 : 750)) {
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
