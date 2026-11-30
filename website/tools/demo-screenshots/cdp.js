// 极简的 Chrome DevTools Protocol 驱动（无头 Chrome + 仓库已有的 ws 依赖），截图与页面检查共用。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const WebSocket = require(path.resolve(__dirname, '../../../node_modules/ws'));   // 仓库根目录已有的依赖

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve(JSON.parse(t))); }).on('error', reject);
  });
}

async function launch() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-chrome-'));
  const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars', '--disable-extensions', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) await sleep(100);
  const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
  const { webSocketDebuggerUrl } = await getJson(`http://127.0.0.1:${port}/json/version`);
  const ws = new WebSocket(webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} ${m.error.data || ''}`)); else resolve(m.result);
    } else if (m.method) for (const l of listeners) l(m);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });

  async function newPage({ width = 1440, height = 900, scale = 2, mobile = false, dark = true } = {}) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (method, params) => send(method, params, sessionId);
    const logs = [];
    listeners.add((m) => {
      if (m.sessionId !== sessionId) return;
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
    });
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
    const goto = async (url, wait = 1200) => {
      await s('Page.navigate', { url });
      for (let i = 0; i < 100; i++) { if (await evaluate('document.readyState').catch(() => '') === 'complete') break; await sleep(100); }
      await sleep(wait);
    };
    const shot = async (file, { clip, fullPage = false } = {}) => {
      const params = { format: 'png', captureBeyondViewport: fullPage };
      if (clip) params.clip = { ...clip, scale: 1 };
      const { data } = await s('Page.captureScreenshot', params);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    };
    const click = async (x, y) => {
      await s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await s('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await s('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    };
    /** 按可见文本找元素并点它的中心（selector 限定候选）。 */
    const clickText = async (text, selector = 'button, [role=button], a, [role=tab]') => {
      const pos = await evaluate(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.offsetParent !== null && e.textContent.trim().includes(${JSON.stringify(text)}));
        els.sort((a, b) => a.textContent.length - b.textContent.length);
        if (!els[0]) return null;
        const r = els[0].getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      if (!pos) throw new Error(`clickText: not found: ${text}`);
      await click(pos.x, pos.y);
      return pos;
    };
    return { s, evaluate, goto, shot, click, clickText, setViewport, setScheme, logs, close: () => send('Target.closeTarget', { targetId }) };
  }

  async function close() {
    try { await send('Browser.close'); } catch { /* ignore */ }
    await sleep(300);
    if (proc.exitCode === null) proc.kill('SIGTERM');   // 只按我们自己起的 PID
    await sleep(300);
    fs.rmSync(profile, { recursive: true, force: true });
  }
  return { newPage, close, sleep };
}

module.exports = { launch, sleep };
