// docs.mts 注入页面的计时工具（window.docsBench）。
function install() {
  if (window.top !== window) return;
  const long: { at: number; ms: number }[] = [], shifts: { at: number; value: number }[] = [], sent: { at: number; type: string }[] = [];
  new PerformanceObserver(list => { for (const e of list.getEntries()) long.push({ at: e.startTime, ms: e.duration }); }).observe({ type: 'longtask', buffered: true });
  new PerformanceObserver(list => { for (const e of list.getEntries() as any[]) shifts.push({ at: e.startTime, value: e.value }); }).observe({ type: 'layout-shift', buffered: true });
  const painted = new WeakSet<object>();   // 已经把报告画出来的那些 iframe
  const bench: any = { reports: [], sockets: 0 };
  (window as any).docsBench = bench;
  addEventListener('message', e => { if (!e.data?.docsBenchReport) return;
    painted.add(e.source!);
    bench.reports.push({ at: performance.now(), step: e.data.docsBenchReport });
  });
  const Native = WebSocket;
  (window as any).WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols as any);
      this.addEventListener('open', () => { bench.sockets++; });
    }
    send(data: any) {
      if (typeof data === 'string') sent.push({ at: performance.now(), type: JSON.parse(data).type });
      super.send(data);
    }
  };
  const frame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const round = (n: number) => Math.round(n * 10) / 10;
  const panel = () => document.querySelector('.docs-panel[data-active="true"]') ?? document.querySelector('.folder-doc-viewer');
  const active = () => panel()?.querySelector('.doc-tab-panel[data-active="true"]') ?? panel();
  bench.q = (sel: string) => [...(active()?.querySelectorAll(sel) ?? [])].find(e => (e as HTMLElement).getClientRects().length);
  bench.click = (sel: string) => {
    const el = bench.q(sel);
    if (!el) throw new Error('nothing to click: ' + sel);
    el.click();
  };
  const tabButton = (name: string) => [...panel()!.querySelectorAll<HTMLElement>('[role=tab]')]
    .find(b => name === 'list' ? b.dataset.tab === 'list' : b.textContent === name)!;
  bench.tab = (name: string) => tabButton(name).click();
  bench.closeTab = (name: string) => (tabButton(name).nextElementSibling as HTMLElement).click();
  /** 面板里看得见正文、清单或网页；都没有就是空白（「加载中」也算）。 */
  const filled = () => {
    const box = active();
    if (!box) return false;
    return !!box.querySelector('.md-body > *, [data-doc-path]')
      || [...box.querySelectorAll('iframe')].some(frame => painted.has(frame.contentWindow!));
  };
  /** 用户看得出变化的那几样：在哪个标签、标题是什么、有没有「正在读」的标记。 */
  const look = () => [panel()?.querySelector('[role=tab][aria-selected=true]')?.getAttribute('data-tab'),
    active()?.querySelector('.show-header strong')?.textContent, !!panel()?.querySelector('[aria-busy=true]')].join();
  async function observe(run: () => Promise<void>, start: number) {
    let blank = 0, last = performance.now(), watching = true, first = 0, added = 0;
    const before = look();
    const observer = new MutationObserver(records => {
      for (const r of records) if ((r.target as Element).closest?.('.md-body')) added += r.addedNodes.length;
    });
    const root = panel();
    if (root) observer.observe(root, { childList: true, subtree: true, attributes: true });
    void (async () => {
      while (watching) {
        const at = await frame();
        if (!filled()) blank += at - last;
        if (!first && look() !== before) first = performance.now();
        last = at;
      }
    })();
    await run();
    watching = false;
    observer.disconnect();
    await sleep(60);
    const tasks = long.filter(t => t.at + t.ms > start);
    const types: Record<string, number> = {};
    for (const s of sent) if (s.at >= start) types[s.type] = (types[s.type] ?? 0) + 1;
    for (const noise of ['ping', 'pong', 'pty_input', 'terminal_resize', 'scan_active', 'site_changes', 'show_seen', 'show_view']) delete types[noise];
    return {
      feedback: first ? round(first - start) : null,
      longTasks: tasks.length, longest: round(Math.max(0, ...tasks.map(t => t.ms))), longTotal: round(tasks.reduce((sum, t) => sum + t.ms, 0)),
      shift: Math.round(shifts.filter(s => s.at >= start).reduce((sum, s) => sum + s.value, 0) * 1000) / 1000,
      blank: round(blank), bodyNodesAdded: added, sent: types,
    };
  }
  bench.measure = async (action: () => void, done: () => unknown, settle: number) => {
    let ms = 0;
    const start = performance.now();
    const rest = await observe(async () => {
      action();
      while (!done()) {
        if (performance.now() - start > 25000) throw new Error('Timed out: ' + done);
        await frame();
      }
      await frame(); await frame();
      ms = performance.now() - start;
      await sleep(settle);
    }, start);
    return { ms: round(ms), ...rest };
  };
  const frames = (times: number[]) => {
    const gaps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
    return { frameP50: round(gaps[Math.floor(gaps.length / 2)]), frameP95: round(gaps[Math.floor(gaps.length * 0.95)]), frameMax: round(gaps.at(-1)!) };
  };
  bench.scroll = async (box: HTMLElement, steps: number, by: number) => {
    box.scrollTop = 0;
    await sleep(300);
    const start = performance.now(), times: number[] = [];
    const rest = await observe(async () => {
      for (let i = 0; i < steps; i++) { box.scrollTop += by; times.push(await frame()); }
    }, start);
    return { ...frames(times), longTasks: rest.longTasks, longTotal: rest.longTotal };
  };
  /** 什么都不做，只看 ms 毫秒里的帧间隔（对照组）。 */
  bench.idle = async (ms: number) => {
    const start = performance.now(), times: number[] = [];
    const rest = await observe(async () => { while (performance.now() - start < ms) times.push(await frame()); }, start);
    return { ...frames(times), longTasks: rest.longTasks, longTotal: rest.longTotal };
  };
  bench.drag = async (steps: number) => {
    const handle = document.querySelector<HTMLElement>('[role=separator][title]')!;
    const box = handle.getBoundingClientRect(), x = box.x + box.width / 2;
    const fire = (type: string, target: EventTarget, dx: number) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x + dx, clientY: 300, pointerId: 1 }));
    const start = performance.now(), times: number[] = [];
    const rest = await observe(async () => {
      fire('pointerdown', handle, 0);
      await frame();
      for (let i = 0; i < steps; i++) { fire('pointermove', window, (i < steps / 2 ? i : steps - i) * -6); times.push(await frame()); }
      fire('pointerup', window, 0);
      await sleep(300);
    }, start);
    return { ...frames(times), longTasks: rest.longTasks, longTotal: rest.longTotal };
  };
  // 滚到中间、选中一段字、记住几个节点：之后看它们还在不在、挪没挪
  let mark: any;
  bench.anchor = () => {
    const box = bench.q('[data-doc-scroll]') as HTMLElement;
    const heading = [...box.querySelectorAll('h2')].find(h => h.textContent === 'Section 80')!;
    box.scrollTop += heading.getBoundingClientRect().top - box.getBoundingClientRect().top - 40;
    const text = heading.nextElementSibling!.firstChild!;
    getSelection()!.setBaseAndExtent(text, 0, text, 20);
    mark = { heading, box, top: heading.getBoundingClientRect().top, svg: box.querySelector('.md-mermaid svg') };
  };
  bench.kept = () => {
    const box = bench.q('[data-doc-scroll]') as HTMLElement | undefined;
    const heading = box && [...box.querySelectorAll('h2')].find(h => h.textContent === 'Section 80');
    return {
      moved: heading ? round(heading.getBoundingClientRect().top - mark.top) : null, sameNode: heading === mark.heading,
      selection: getSelection()!.toString(), mermaidKept: !!mark.svg?.isConnected,
    };
  };
  bench.select = (needle: string) => {
    const p = [...document.querySelectorAll('.md-body p')].find(e => e.textContent!.includes(needle))!;
    p.scrollIntoView({ block: 'center' });
    getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, needle.length);
  };
  /** 像拖鼠标那样一点点扩大选区：每一步之后到下一帧要多久。 */
  bench.dragSelect = async (needle: string, steps: number) => {
    const p = [...document.querySelectorAll('.md-body p')].find(e => e.textContent!.includes(needle))!;
    p.scrollIntoView({ block: 'center' });
    await sleep(200);
    const start = performance.now(), times: number[] = [];
    const rest = await observe(async () => {
      for (let i = 1; i <= steps; i++) { getSelection()!.setBaseAndExtent(p.firstChild!, 0, p.firstChild!, i * 2); times.push(await frame()); }
    }, start);
    return { ...frames(times), longTasks: rest.longTasks, longTotal: rest.longTotal };
  };
  bench.type = async (box: HTMLTextAreaElement, text: string) => {
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const start = performance.now(), gaps: number[] = [];
    const rest = await observe(async () => {
      for (let i = 1; i <= text.length; i++) {
        const at = performance.now();
        set.call(box, text.slice(0, i));
        box.dispatchEvent(new Event('input', { bubbles: true }));
        await frame(); await frame();
        gaps.push(performance.now() - at);
      }
    }, start);
    gaps.sort((a, b) => a - b);
    return { keyP50: round(gaps[gaps.length >> 1]), keyMax: round(gaps.at(-1)!), longTasks: rest.longTasks, bodyNodesAdded: rest.bodyNodesAdded };
  };
}

export const INSTRUMENT = `(${install})()`;
