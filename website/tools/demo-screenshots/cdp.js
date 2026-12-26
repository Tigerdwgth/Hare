// 极简的 Chrome DevTools Protocol 驱动，截图与页面检查共用。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A machine without a mouse, as a CI runner is, would give desktop pages the layout for touch: (hover: none). Pages with `mobile` set stay touch pages.
const MOUSE = '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4';

/** @param {string[]} extraArgs */
async function launch(extraArgs = []) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-chrome-'));
  // Chrome reads commands on fd 3 and writes NUL-delimited replies/events on fd 4.
  // The pipes exist at spawn, including while Chrome is still starting up.
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars', '--disable-extensions', '--force-color-profile=srgb', MOUSE, ...extraArgs, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  // Not 'close', which waits for the pipes: on a Mac Chrome starts Google's updater, and that keeps Chrome's stderr open long after Chrome is gone.
  const exited = new Promise(resolve => { proc.once('exit', resolve); proc.once('error', resolve); });
  try {
    await once(proc, 'spawn');
  } catch (error) {
    await exited;
    fs.rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  const [, , , input, output] = proc.stdio;
  let diagnostics = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { diagnostics = (diagnostics + chunk).slice(-4096); });
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  let disconnected;
  function disconnect(error) {
    disconnected = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }
  input.on('error', disconnect);
  output.on('error', disconnect);
  output.on('close', () => disconnect(new Error(`Chromium closed the DevTools pipe\n${diagnostics.trim()}`)));
  function receive(raw) {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} ${m.error.data || ''}`)); else resolve(m.result);
    } else if (m.method) for (const l of listeners) l(m);
  }
  let fragments = [];
  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    const parts = chunk.split('\0');
    for (const part of parts.slice(0, -1)) {
      fragments.push(part);
      receive(fragments.join(''));
      fragments = [];
    }
    fragments.push(parts.at(-1));
  });
  /**
   * @param {{width?:number, height?:number, scale?:number, mobile?:boolean, dark?:boolean, isolated?:boolean, signal?:AbortSignal}} options
   */
  async function newPage({ width = 1440, height = 900, scale = 2, mobile = false, dark = true, isolated = false, signal } = {}) {
    async function send(method, params = {}, sessionId) {
      if (disconnected) throw disconnected;
      signal?.throwIfAborted();
      // A test can expire while creating OR closing its page. Other tests sharing
      // a wedged browser must not each spend their own deadline on the same pipe.
      const cancel = () => { disconnect(signal.reason); input.end(); };
      signal?.addEventListener('abort', cancel);
      try {
        return await new Promise((resolve, reject) => {
          const id = ++seq;
          pending.set(id, { resolve, reject, sessionId });
          input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
        });
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    }
    const context = isolated ? await send('Target.createBrowserContext', { disposeOnDetach:true }) : {};
    let targetId, pageSession, receive;
    // A page that a failed test left open would take part in the tests after it
    const leftOpen = () => {
      listeners.delete(receive);
      if (!disconnected) input.write(JSON.stringify({ id: ++seq, method: 'Target.closeTarget', params: { targetId } }) + '\0');
    };
    async function close() {
      signal?.removeEventListener('abort', leftOpen);
      listeners.delete(receive);
      if (isolated) await send('Target.disposeBrowserContext', context);
      else if (targetId) await send('Target.closeTarget', { targetId });
      // Chrome never answers what a closed page still owed. Left pending, it would take the whole browser down
      // when the signal of the finished test aborts.
      for (const [id, { reject, sessionId }] of pending) if (pageSession && sessionId === pageSession) {
        pending.delete(id);
        reject(new Error('The page was closed'));
      }
    }
    try {
      ({ targetId } = await send('Target.createTarget', { url: 'about:blank', ...context }));
      return await attach();
    } catch (error) {
      if (!disconnected) await close();
      throw error;
    }
    async function attach() {
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      pageSession = sessionId;
      const s = (method, params) => send(method, params, sessionId);
      const logs = [];
      const allEvents = new Set();
      const subscriptions = new Map();
      const on = (method, callback) => {
        if (!subscriptions.has(method)) subscriptions.set(method, new Set());
        subscriptions.get(method).add(callback);
        return () => subscriptions.get(method).delete(callback);
      };
      receive = (m) => {
        if (m.sessionId !== sessionId) return;
        for (const fn of allEvents) fn(m.method, m.params);
        for (const fn of subscriptions.get(m.method) || []) fn(m.params);
        if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) {
          logs.push({ type: m.params.type, text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' ') });
        } else if (m.method === 'Runtime.exceptionThrown') {
          logs.push({ type: 'exception', text: m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text });
        } else if (m.method === 'Log.entryAdded' && ['error', 'warning'].includes(m.params.entry.level)) {
          logs.push({ type: `log-${m.params.entry.level}`, text: `${m.params.entry.text} ${m.params.entry.url || ''}` });
        } else if (m.method === 'Network.loadingFailed' && !m.params.canceled) {
          logs.push({ type: 'net-failed', text: `${m.params.errorText} ${m.params.requestId}` });
        } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
          logs.push({ type: 'http', text: `${m.params.response.status} ${m.params.response.url}` });
        }
      };
      listeners.add(receive);
      await s('Page.enable'); await s('Runtime.enable'); await s('Log.enable'); await s('Network.enable');
      const setViewport = (w, h, sc = scale, mob = mobile) => s('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: sc, mobile: mob });
      await setViewport(width, height);
      if (mobile) await s('Emulation.setTouchEmulationEnabled', { enabled: true });
      const setScheme = (d) => s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: d ? 'dark' : 'light' }] });
      await setScheme(dark);
      const evaluate = async (expression) => {
        const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      };
      const waitForEl = async (selector) => {
        const end = Date.now() + 15000;
        while (Date.now() < end) {
          // Asked while the page makes way for another one, Chrome refuses: the element may be on the next page
          const there = await evaluate(`!!document.querySelector(${JSON.stringify(selector)})`)
            .catch(error => { if (!/navigated|context/.test(error.message)) throw error; });
          if (there) return;
          await sleep(50);
        }
        throw new Error(`Element did not appear: ${selector}`);
      };
      const goto = async (url, wait = 1200) => {
        // Chrome waits for the first byte without a limit. Longer than any wait for something on a page, so that a hang is reported with its address
        let limit;
        const late = new Promise((_, reject) => { limit = setTimeout(() => reject(new Error(`No answer from ${url}`)), 60_000); });
        try { await Promise.race([s('Page.navigate', { url }), late]); } finally { clearTimeout(limit); }
        for (let i = 0; i < 100; i++) { if (await evaluate('document.readyState').catch(() => '') === 'complete') break; await sleep(100); }
        await sleep(wait);
      };
      const shot = async (file, { clip, fullPage = false } = {}) => {
        const params = { format: 'png', captureBeyondViewport: fullPage };
        if (clip) params.clip = { ...clip, scale: 1 };
        const { data } = await s('Page.captureScreenshot', params);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
      };
      /**
       * 按选择器（title / aria-label / data-* 属性）找到恰好一个可见元素，在页面里调用它的 click()；不按坐标点。
       * text 给了时只认文字恰好等于它的那个（用于没有 title / aria-label 的按钮，选择器先用 aria-label 限定范围）。
       * 还没有就等它出来（菜单和弹窗是点开时才加载的），等不到、或不止一个就报错，不去猜。
       */
      const clickEl = async (selector, text) => {
        const click = () => evaluate(`(() => {
          const els = [...document.querySelectorAll(${JSON.stringify(selector)})]
            .filter((e) => e.offsetParent !== null && (${JSON.stringify(text ?? null)} === null || e.textContent.trim() === ${JSON.stringify(text ?? '')}));
          if (els.length === 1) els[0].click();
          return els.length;
        })()`);
        const end = Date.now() + 10000;
        let n = await click();
        while (n === 0 && Date.now() < end) { await sleep(50); n = await click(); }
        if (n !== 1) throw new Error(`clickEl: ${n} matches for ${selector}${text ? ` / ${text}` : ''}`);
      };
      const onEvent = (callback) => {
        allEvents.add(callback);
        return () => allEvents.delete(callback);
      };
      signal?.addEventListener('abort', leftOpen, { once: true });
      return { s, on, onEvent, evaluate, goto, shot, clickEl, waitForEl, setViewport, setScheme, logs, close };
    }
  }

  async function close() {
    // Chrome shuts down on pipe EOF, even with unanswered page commands.
    input.end();
    // Teardown also owns browsers whose main process has stopped handling IO.
    let forced = false;
    const deadline = setTimeout(() => { forced = proc.kill('SIGKILL'); }, 5000);
    try { await exited; } finally { clearTimeout(deadline); }
    for (const pipe of proc.stdio) pipe?.destroy();
    fs.rmSync(profile, { recursive: true, force: true });
    if (forced) throw new Error(`Chromium did not exit on pipe EOF\n${diagnostics.trim()}`);
  }
  return { newPage, close, sleep };
}

module.exports = { launch, sleep };
