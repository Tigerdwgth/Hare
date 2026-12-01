import assert from 'node:assert/strict';
import type { startLoadFixture } from './load-fixture.mts';
import cdp from '../demo-screenshots/cdp.js';
import { median } from './paired-times.mts';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
type Fixture = Awaited<ReturnType<typeof startLoadFixture>>;
export type Device = 'desktop' | 'mobile';
export type NetworkProfile = 'fast3g' | 'unlimited';

// Runs inside Chrome. A rendering task between two animation frames gives the
// observed React commit a chance to reach the screen before recording its time.
async function whenPainted(check: () => boolean, description: string) {
  const start = performance.now();
  do {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    if (check()) {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (check()) return performance.now();
    }
  } while (performance.now() - start < 60_000);
  throw Error('Timed out waiting for ' + description);
}

function trackTraffic(page: Page, origin: string) {
  type Response = { encoding: string; length: number | null; cached: boolean };
  const requests = new Map<string, { path: string; external: boolean; type: string }>();
  const responses = new Map<string, Response>();
  const cached = new Set<string>();
  const revalidated = new Set<string>();
  const completed = new Map<string, number>();
  const received = new Map<string, number>();
  const failed = new Map<string, string>();
  let wsPayloadBytes = 0;
  page.on('Network.requestWillBeSent', ({ requestId, request, type }) => {
    const url = new URL(request.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    const external = url.origin !== origin;
    requests.set(requestId, { path: external ? url.origin + url.pathname : url.pathname, external, type });
  });
  page.on('Network.webSocketFrameReceived', ({ response }) => {
    wsPayloadBytes += response.opcode === 1
      ? Buffer.byteLength(response.payloadData) : Buffer.byteLength(response.payloadData, 'base64');
  });
  page.on('Network.requestServedFromCache', ({ requestId }) => cached.add(requestId));
  page.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
    if (statusCode === 304) revalidated.add(requestId);
  });
  page.on('Network.responseReceived', ({ requestId, response }) => {
    const headers = Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k.toLowerCase(), v]));
    received.set(requestId, response.encodedDataLength);
    responses.set(requestId, {
      encoding: String(headers['content-encoding'] ?? 'identity'), cached: response.fromDiskCache || response.fromPrefetchCache,
      length: 'content-length' in headers ? Number(headers['content-length']) : null,
    });
  });
  page.on('Network.dataReceived', ({ requestId, encodedDataLength }) => {
    received.set(requestId, (received.get(requestId) ?? 0) + encodedDataLength);
  });
  page.on('Network.loadingFailed', ({ requestId, errorText }) => failed.set(requestId, errorText));
  page.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => completed.set(requestId, encodedDataLength));
  return (mainPath: string) => {
    const resources = [...requests].map(([id, request]) => {
      const response = responses.get(id);
      return { ...request, encoding: response?.encoding, bodyBytes: response?.length,
        state: completed.has(id) ? 'complete' : failed.has(id) ? 'failed' : 'pending', error: failed.get(id),
        cache: revalidated.has(id) ? 'revalidated' : cached.has(id) || response?.cached ? 'hit' : 'network',
        transferBytes: completed.get(id) ?? received.get(id) ?? 0,
      };
    });
    const assets = resources.filter(r => !r.external && r.path.startsWith('/assets/') && r.state === 'complete');
    const main = assets.find(r => r.path === mainPath);
    assert(main?.bodyBytes && main.encoding === 'br', 'Brotli-encoded entry missing: ' + mainPath);
    const files = resources.filter(r => !r.external && !r.path.startsWith('/api/') && r.state === 'complete');
    for (const r of files) assert(Number.isFinite(r.bodyBytes), 'Missing Content-Length: ' + r.path);
    const assetPaths = new Set(assets.map(r => r.path));
    const fetched = new Set(assets.filter(r => r.transferBytes > 0 && r.cache !== 'hit').map(r => r.path));
    return {
      mainBrBytes: main.bodyBytes,
      // Multiple weights can share one WOFF2 URL. Chrome reports a logical
      // response with Content-Length but zero wire bytes for a coalesced fetch.
      staticBodyBytes: files.reduce((sum, r) => sum + (r.cache === 'network' && r.transferBytes > 0 ? r.bodyBytes! : 0), 0),
      httpTransferBytes: resources.reduce((sum, r) => sum + r.transferBytes, 0),
      externalHttpTransferBytes: resources.reduce((sum, r) => sum + (r.external ? r.transferBytes : 0), 0),
      // A cold font preload followed by a CSS cache hit still fetched that URL
      // once on this visit. Only count URLs supplied entirely from cache as hits.
      wsPayloadBytes, cacheHits: assetPaths.size - fetched.size,
      assetRequests: assetPaths.size, resources,
    };
  };
}

async function togglePinned(page: Page, expanded: boolean) {
  const current = expanded ? '收起置顶' : '展开置顶';
  const next = expanded ? '展开置顶' : '收起置顶';
  // A font swap can move the target between a coordinate lookup and pointerup.
  // Enter exercises the real focused button across that layout change.
  const focused = await page.evaluate(`(() => {
    const button = document.querySelector('button[aria-label="${current}"]');
    button.focus({preventScroll:true});
    return document.activeElement === button;
  })()`);
  assert(focused, 'Pin group control must receive focus');
  const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
  await page.s('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  return page.evaluate(`(${whenPainted})(() => Boolean(document.querySelector('button[aria-label="${next}"]')), 'pin group toggle')`);
}

async function phaseDelays(page: Page, fixture: Fixture) {
  // The pinned section has one session. Scope to its row so another worker's
  // identically coloured lamp cannot satisfy the measurement.
  const row = await page.evaluate(`(() => {
    const name = ${JSON.stringify(fixture.probe.sessionName)};
    const desktop = [...document.querySelectorAll('.sess-name')].find(el => el.textContent === name);
    const mobile = [...document.querySelectorAll('[aria-label="会话操作"]')].find(el =>
      [...el.parentElement.querySelectorAll('div, button')].some(label => label.textContent === name));
    const row = desktop ? desktop.closest('.sess-item') : mobile.parentElement;
    row.dataset.loadProbe = 'visible';
    return row.querySelector('[title="空闲"]').getBoundingClientRect().y;
  })()`);
  assert(row > 0, 'Probe must be visible on screen');
  async function event(label: string, send: () => Promise<number>) {
    // Arm before the sender starts. Both clocks share the local host epoch.
    await page.evaluate(`void(window.loadLamp = (${whenPainted})(() => {
      const light = document.querySelector('[data-load-probe] [title="${label}"]');
      if (!light) return false;
      const rect = light.getBoundingClientRect();
      return rect.width > 0 && rect.y >= 0 && rect.bottom <= innerHeight;
    }, ${JSON.stringify(label)}).then(t => performance.timeOrigin + t))`);
    const sent = await send();
    const painted = await page.evaluate('window.loadLamp');
    assert(painted >= sent, 'Browser and fixture event clocks disagree');
    return painted - sent;
  }
  const working = [], red = [];
  for (let i = 0; i < 3; i++) {
    working.push(await event('工作中', () => fixture.setPhase('running')));
    await event('空闲', () => fixture.setPhase('idle'));
    red.push(await event('等你回答', () => fixture.setQuestion(true)));
    await event('空闲', () => fixture.setQuestion(false));
  }
  return { workingLightMs: median(working), redLightMs: median(red), lampSamples: { working, red } };
}

export async function measurePage(page: Page, fixture: Fixture, device: Device,
  network: NetworkProfile, warm: boolean, checkFonts: boolean, screenshot?: string) {
  const traffic = trackTraffic(page, fixture.origin);
  const mobile = device === 'mobile';
  const url = fixture.origin + (mobile ? '/m' : '/');
  if (network === 'fast3g') {
    // DevTools Fast 3G preset, effective HTTP latency and throughput (bytes/s).
    await page.s('Network.emulateNetworkConditions', {
      offline: false, latency: 562.5, downloadThroughput: 180_000, uploadThroughput: 84_375, connectionType: 'cellular3g',
    });
  }
  await page.s('Performance.enable');
  await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `
    if (location.origin === ${JSON.stringify(fixture.origin)}) {
      localStorage.setItem('token', ${JSON.stringify(fixture.token)});
      localStorage.setItem('hare:locale', 'zh-CN');
      window.loadLcp = 0;
      window.loadLcpObserver = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) window.loadLcp = entry.startTime;
      });
      window.loadLcpObserver.observe({type:'largest-contentful-paint', buffered:true});
    }` });
  let paints = 0;
  page.on('Tracing.dataCollected', ({ value }) => { paints += value.filter(e => e.name === 'Paint').length; });
  const traced = new Promise<void>(resolve => page.on('Tracing.tracingComplete', resolve));
  await page.s('Tracing.start', { categories: 'devtools.timeline', transferMode: 'ReportEvents' });
  await page.s('Page.navigate', { url });
  const rowSelector = mobile ? '[aria-label="会话操作"]' : '.sess-item';
  const folderSelector = mobile ? 'div[aria-label^="文件夹 "]' : '.folder-row';
  // A trusted input ends LCP observation. On a warm page React can commit the
  // list before Chrome delivers its first paint timing entry.
  await page.evaluate(`(${whenPainted})(() => window.loadLcp > 0 &&
    performance.getEntriesByName('first-contentful-paint').length > 0 && document.querySelectorAll('${rowSelector}').length === 300 &&
    document.querySelectorAll('${folderSelector}').length === 80 && !!document.querySelector('button[aria-label="收起置顶"]'), '300 sessions / 80 folders')`);
  const interactiveMs = await togglePinned(page, true);
  const paint = await page.evaluate(`({
    fcpMs: performance.getEntriesByName('first-contentful-paint')[0].startTime,
    lcpMs: Math.max(window.loadLcp, ...window.loadLcpObserver.takeRecords().map(e => e.startTime)),
    main: new URL(document.querySelector('script[type=module][src]').src).pathname
  })`);
  assert(paint.fcpMs > 0 && paint.lcpMs > 0, 'Chrome must report FCP and LCP');
  const atClick = traffic(paint.main);
  await page.s('Tracing.end');
  await traced;
  const { metrics } = await page.s('Performance.getMetrics');
  const { nodes } = await page.s('Memory.getDOMCounters');
  // display:swap permits input while the first screen's fonts are in flight.
  // Charge their completed transfers to the navigation, without adding font
  // download time to the recorded click.
  await page.evaluate(`Promise.all([document.fonts.ready, document.readyState === 'complete' ||
    new Promise(resolve => window.addEventListener('load', resolve, { once: true }))]).then(() => true)`);
  const {resources, ...bytes} = traffic(paint.main);
  assert.equal(bytes.cacheHits, warm ? bytes.assetRequests : 0, 'Hashed asset cache hits');
  if (checkFonts) {
    if (mobile) {
      assert(!resources.some(r => r.type === 'Font'), 'Signed-in mobile list uses system fonts');
    } else {
      const loaded = await page.evaluate(`Array.from(document.fonts).filter(f => f.status === 'loaded')
        .map(f => f.family.replace(/['"]/g, ''))`);
      assert(loaded.includes('JetBrains Mono'), 'Desktop uses its self-hosted monospace font');
      const bodyFont = await page.evaluate(`getComputedStyle(document.querySelector('.sess-name')).fontFamily`);
      assert(bodyFont.includes('system-ui'), 'Session names use the system font stack');
      assert(resources.filter(r => r.type === 'Font').every(r => !r.external), 'Entry fonts are same-origin');
    }
  }
  await togglePinned(page, false);
  if (screenshot) await page.shot(screenshot);
  const {lampSamples, ...lamp} = await phaseDelays(page, fixture);
  assert.deepEqual(page.logs.filter(e => e.type === 'exception'), []);
  return { metrics: {
    fcpMs: paint.fcpMs, lcpMs: paint.lcpMs, interactiveMs, ...bytes, ...lamp,
    firstScreenTransferBytes: bytes.httpTransferBytes + bytes.wsPayloadBytes,
  }, diagnostics: { resources, httpBytesAtClick: atClick.httpTransferBytes, externalAfterProbe: traffic(paint.main).resources.filter(r => r.external), lampSamples, paints, nodes,
    taskDurationMs: 1000 * metrics.find(m => m.name === 'TaskDuration').value,
  } };
}
