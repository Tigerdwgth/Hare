// Separate from timed traces: a production React DevTools commit walk itself costs time.
import assert from 'node:assert/strict';
import type { launch } from './cdp.js';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof launch>>['newPage']>>;
type Fiber = { tag: number; flags: number; child: Fiber | null; sibling: Fiber | null;
  alternate: Fiber | null; memoizedProps: Record<string, any> };

function observeUpdates() {
  const browser = window as typeof window & Record<string, any>;
  const hook = browser.__REACT_DEVTOOLS_GLOBAL_HOOK__;
  const previous = hook.onCommitFiberRoot;
  const counts = { lights: 0, untouchedFolder: 0, todoInputs: 0, markdownParses: 0 };
  // In this fixture the three active writers are in the first two projects.
  // Project 4 still has visible real sessions but receives no status changes.
  function visit(f: Fiber) {
    if ([0, 1, 11, 15].includes(f.tag) && (f.flags & 1)) {
      const p = f.memoizedProps;
      if ('filing' in p && 'session' in p && f.alternate &&
          p.session.isRunning !== f.alternate.memoizedProps.session.isRunning) counts.lights++;
      if ('setDropRef' in p && p.node.name === 'Project 4') counts.untouchedFolder++;
      if ('save' in p && 'value' in p && 'disabled' in p && 'label' in p) counts.todoInputs++;
      if ('rehypePlugins' in p && 'remarkPlugins' in p) counts.markdownParses++;
    }
    if (f.alternate && f.child === f.alternate.child) return;
    for (let child = f.child; child; child = child.sibling) visit(child);
  }
  hook.onCommitFiberRoot = function (id: number, root: {current: Fiber}, ...rest: unknown[]) {
    previous.call(this, id, root, ...rest);
    visit(root.current);
  };
  browser.scrollRenderCheck = { counts, stop: () => { hook.onCommitFiberRoot = previous; delete browser.scrollRenderCheck; } };
}

export async function checkDesktopRendering(page: Page, scenario: string) {
  const point = await page.evaluate(`(() => {
    const r = window.scrollBenchmarkTarget.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await page.evaluate('(' + observeUpdates.toString() + ')()');
  try {
    await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', ...point, deltaX: 0, deltaY: 180 });
    const counts = await page.evaluate(`new Promise((resolve, reject) => {
      const deadline = performance.now() + 15000;
      function read() {
        const counts = window.scrollRenderCheck.counts;
        if (counts.lights >= 6) resolve(counts);
        else if (performance.now() > deadline) reject(Error('Six real session light changes did not arrive'));
        else requestAnimationFrame(read);
      }
      read();
    })`);
    if (scenario === 'B-sidebar') {
      assert.equal(counts.untouchedFolder, 0, 'Unchanged folder header rendered on a session update');
      const rows = await page.evaluate(`Array.from(document.querySelectorAll('.xterm-rows > div'),
        row => getComputedStyle(row).contain)`);
      assert(rows.length > 0, 'The adjacent terminal must be displaying its rows');
      assert(!rows.some((contain: string) => /\b(paint|content|strict)\b/.test(contain)),
        'Per-row paint containment repaints every terminal row during sidebar scrolling');
    }
    if (scenario === 'E-project') {
      assert.equal(counts.todoInputs, 0, 'Unchanged project checklist rendered on a session update');
      const [top, surface, panel] = await page.evaluate(`(() => {
        const el = window.scrollBenchmarkTarget;
        return [el.scrollTop, getComputedStyle(el).backgroundColor,
          getComputedStyle(el.closest('[data-folder-project-panel]')).backgroundColor];
      })()`);
      assert(top > 0, 'Wheel input did not reach the project list');
      assert.equal(surface, panel, 'The project scroller must paint its own panel background');
      assert.match(surface, /^rgb\(/, 'The project scroller must be opaque for accelerated scrolling');
    }
    if (scenario === 'E-document') assert.equal(counts.markdownParses, 0, 'Unchanged document reparsed on a session update');
    console.log('PASS desktop scroll rendering', scenario, counts);
  } finally {
    await page.evaluate('window.scrollRenderCheck.stop()');
  }
}
