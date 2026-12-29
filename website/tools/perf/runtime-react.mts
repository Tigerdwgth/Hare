import assert from 'node:assert/strict';

type Fiber = {
  tag: number; flags: number; child: Fiber | null; sibling: Fiber | null; alternate: Fiber | null;
  memoizedProps: Record<string, unknown> | null;
};

// The production React renderer calls the same DevTools hook used by the extension.
// Only inspect the commit that actually changed the expected DOM node.
function installReactProbe() {
  let pending: (() => void) | null = null;
  let lastRoot: { current: Fiber } | null = null;
  const browser = window as typeof window & Record<string, any>;
  let snapshot: { commits: number; components: number } | null = null;
  browser.beginSnapshot = () => { snapshot = { commits: 0, components: 0 }; };
  browser.endSnapshot = () => { const result = snapshot; snapshot = null; return result; };
  browser.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, inject: () => 1,
    onCommitFiberRoot(_id: number, root: { current: Fiber }) {
      if (snapshot) {
        snapshot.commits++;
        snapshot.components += rendered(root.current).components;
      }
      lastRoot = root;
      if (pending) pending();
    },
  };
  function rendered(fiber: Fiber) {
    const count = { components: 0, rows: 0, folders: 0 };
    function visit(next: Fiber) {
      // React 19 PerformedWork. Bailouts share an entire child list with the
      // previous tree, whose old flags must not be counted a second time.
      if ([0, 1, 11, 15].includes(next.tag) && (next.flags & 1)) {
        count.components++;
        const props = next.memoizedProps!;
        if ('session' in props && 'filing' in props) count.rows++;
        if ('node' in props && 'collapse' in props && 'depth' in props) count.folders++;
      }
      if (next.alternate && next.child === next.alternate.child) return;
      for (let child = next.child; child; child = child.sibling) visit(child);
    }
    visit(fiber);
    return count;
  }
  browser.armRowProbe = (id: string, countsOnly: boolean) => {
    if (!lastRoot) throw Error('React DevTools hook did not receive the initial commit');
    const row = document.querySelector('.sess-item:not(.needs-you *)[data-session-key$="::' + CSS.escape(id) + '"]')!;
    const markerValue = () => row.querySelector('span[title]')!.getAttribute('title');
    const before = markerValue();
    browser.rowResult = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = null;
        reject(Error('No commit changed ' + id + ' light (initial value ' + before + ')'));
      }, 15000);
      pending = () => {
        if (before === markerValue()) return;
        const commit = countsOnly ? 0 : performance.now();
        pending = null;
        const counts = rendered(lastRoot!.current);
        if (countsOnly) {
          clearTimeout(timer);
          resolve(counts);
          return;
        }
        // The second callback bounds presentation of the frame following commit.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          clearTimeout(timer);
          resolve({ commit, paintedAt: performance.timeOrigin + performance.now(), ...counts });
        }));
      };
    });
  };
}

export const reactProbeScript = '(' + installReactProbe.toString() + ')()';

export async function runReact(env, page, countsOnly = false) {
  const { sessionId, machineId } = env.sessions[0];
  let navigationStart;
  if (!countsOnly) {
    await page.s('Performance.enable');
    const { metrics } = await page.s('Performance.getMetrics');
    navigationStart = metrics.find(m => m.name === 'NavigationStart').value;
  }
  await page.evaluate(`document.querySelector('.sess-item:not(.needs-you *)[data-session-key$="::${sessionId}"]').scrollIntoView({block:'center'})`);
  const observed = async (send: () => unknown) => {
    await page.evaluate(`armRowProbe(${JSON.stringify(sessionId)},${countsOnly})`);
    if (countsOnly) {
      await send();
      return page.evaluate('rowResult');
    }
    let receive: number | undefined;
    const off = page.on('Network.webSocketFrameReceived', ({ timestamp, response }) => {
      const msg = JSON.parse(response.payloadData);
      const matches = ['active_sessions', 'active_sessions_delta'].includes(msg.type) && msg.machineId === machineId;
      if (receive === undefined && matches) {
        receive = 1000 * (timestamp - navigationStart);
      }
    });
    try {
      const sent = performance.timeOrigin + performance.now();
      await send();
      const result = await page.evaluate('rowResult');
      assert.ok(receive !== undefined, 'Missing real relay frame');
      assert.ok(result.commit >= receive, 'Commit predates relay frame');
      return { ...result, receiveToCommit: result.commit - receive, sendToPaint: result.paintedAt - sent };
    } finally {
      off();
    }
  };
  const median = (n: number[]) => n.sort((a, b) => a - b)[Math.floor(n.length / 2)];
  const samples = [];
  for (const running of [false, true, false]) {
    samples.push(await observed(() => env.setRunning(running)));
  }
  await page.evaluate('beginSnapshot()');
  await env.unchangedSnapshot();
  const unchanged = await page.evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(endSnapshot()))))');
  const counts = {
    unchangedSnapshotCommits: unchanged.commits, unchangedSnapshotComponents: unchanged.components,
    activeComponents: median(samples.map(s => s.components)),
    activeSessionRows: median(samples.map(s => s.rows)),
    activeFolderRows: median(samples.map(s => s.folders)),
  };
  if (countsOnly) return counts;
  return {
    ...counts, activeCommitMs: median(samples.map(s => s.receiveToCommit)),
    lightPaintMs: median(samples.map(s => s.sendToPaint)),
  };
}
