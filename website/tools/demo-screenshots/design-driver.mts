// Usage: node design-driver.mts DEMO_DIR OUTPUT before|after auth|workspace|panels|mobile [WIDTH] [dark|light]
// Start demo-env.js DEMO_DIR design first. DESIGN_DIST selects a saved build of the same app.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import {createRequire} from 'node:module';
import { pathToFileURL } from 'node:url';
import cdp from './cdp.js';
import { measure } from './design-metrics.mts';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
export interface DesignContext {
  page: Page;
  width: number; height: number; mobile: boolean; dark: boolean; before: boolean;
  base: string; demoDir: string;
  shot(name: string): Promise<void>;
  click(selector: string, text?: string): Promise<void>;
  wait(expression: string): Promise<void>;
  key(key: string): Promise<void>;
  go(path: string): Promise<void>;
  setRelayOnline(online: boolean): void;
}

async function run() {
  const [demoDir, out, phase, suite, size, scheme] = process.argv.slice(2);
  assert(['before', 'after'].includes(phase) && ['auth', 'workspace', 'panels', 'mobile'].includes(suite), 'See usage at top of design-driver.mts');
  const {port, token} = JSON.parse(await fs.readFile(path.join(demoDir, 'state.json'), 'utf8'));
  const relay = 'http://127.0.0.1:' + port;
  const widths = size ? [Number(size)] : suite === 'mobile' ? [390] : suite === 'workspace' ? [1440, 1024] : [1440, 1024, 390];
  const scenario = (await import('./design-' + suite + '.mts')).default;
  await fs.mkdir(path.join(out, phase), {recursive: true});
  const chrome = await cdp.launch();
  const {preview} = createRequire(new URL('../../../packages/server/frontend/package.json', import.meta.url))('vite');
  let relayOnline = true;
  const sockets = new Set<Duplex>();
  function setRelayOnline(online: boolean) {
    relayOnline = online;
    if (!online) for (const socket of sockets) socket.destroy();
  }
  const server = await preview({
    configFile: false, root: path.resolve('packages/server/frontend'),
    build:{outDir:path.resolve(process.env.DESIGN_DIST || 'packages/server/frontend/dist')},
    preview:{host:'127.0.0.1',port:0,proxy:{'/api':{target:relay,changeOrigin:false},'/ws':{target:relay,ws:true,
      configure(proxy) {
        proxy.on('proxyReqWs',(request,_incoming,socket: Duplex) => {
          if (!relayOnline) { socket.destroy(); request.destroy(); return; }
          sockets.add(socket);
          socket.once('close',()=>sockets.delete(socket));
        });
      },
    }}},
    plugins:[{name:'mobile-entry',configurePreviewServer(server) {
      server.middlewares.use((req,_res,next)=>{ if (req.url?.split('?')[0] === '/m') req.url=req.url.replace('/m','/mobile.html'); next(); });
    }}],
  });
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  try {
    for (const width of widths) for (const dark of scheme ? [scheme === 'dark'] : [true, false]) {
      const mobile = width === 390, height = mobile ? 844 : width === 1024 ? 768 : 900;
      const suffix = width + 'x' + height + '-' + (dark ? 'dark' : 'light');
      const page = await chrome.newPage({width, height, dark, mobile, isolated:true, scale:1});
      const checks: Record<string, ReturnType<typeof measure>> = {};
      try {
        await page.s('Network.setBypassServiceWorker', {bypass:true});
        await page.s('Network.setBlockedURLs',{urls:['*://fonts.googleapis.com/*']});
        const go = (route: string) => page.goto(base + route, 0);
        await go('/favicon-32.png');
        await page.evaluate('Object.assign(localStorage,'+JSON.stringify({...(suite === 'auth' ? {} : {token}),'hare:locale':'zh-CN',theme:dark?'dark':'light',viewMode:'terminal'})+');true');
        await go(mobile ? '/m' : '/');
        const wait = async (expression: string) => {
          const deadline = Date.now() + 12000;
          while (!await page.evaluate('Promise.resolve('+expression+').then(Boolean)')) {
            if (Date.now() >= deadline) {
              const message = page.logs.find(entry => entry.type === 'exception')?.text.split('\n')[0];
              throw new Error('Timed out: ' + expression + (message ? ' (' + message + ')' : ''));
            }
            await cdp.sleep(60);
          }
        };
        const click = async (selector: string, label?: string) => {
          const match = `[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length && ${label === undefined ? 'true' : 'e.textContent.trim() === ' + JSON.stringify(label)})`;
          await wait(match + '.length > 0');
          const [count,x,y] = await page.evaluate(`(async () => {
            const a = ${match}, el = a[0];
            el.scrollIntoView({block:'nearest',inline:'nearest'});
            const motion = [];
            for (let ancestor = el; ancestor; ancestor = ancestor.parentElement)
              motion.push(...ancestor.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity));
            await Promise.allSettled(motion.map(a => a.finished));
            const r = el.getBoundingClientRect();
            return [a.length,r.x+r.width/2,r.y+r.height/2];
          })()`);
          assert.equal(count,1,'Ambiguous control: '+selector+' '+(label ?? ''));
          if (mobile) {
            await page.s('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
            await page.s('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
          } else {
            for (const type of ['mouseMoved','mousePressed','mouseReleased'])
              await page.s('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
          }
        };
        const key = async (key: string) => {
          const keys: Record<string,number> = {Escape:27,Enter:13,Tab:9,ArrowDown:40,ArrowUp:38,ArrowLeft:37,ArrowRight:39,Backspace:8,' ':32};
          for (const type of ['keyDown','keyUp'])
            await page.s('Input.dispatchKeyEvent',{type,key,code:key === ' ' ? 'Space' : key,windowsVirtualKeyCode:keys[key],...(key === 'Enter' && type === 'keyDown' ? {text:'\r'} : {})});
        };
        const shot = async (name: string) => {
          await page.evaluate('document.fonts.ready.then(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))))');
          checks[name] = await page.evaluate('(' + measure.toString() + ')('+(mobile?44:28)+')');
          await page.shot(path.join(out, phase, name + '-' + suffix + '.png'));
        };
        await scenario({page,width,height,mobile,dark,before:phase==='before',base,demoDir,go,click,wait,shot,key,setRelayOnline} satisfies DesignContext);
        assert(Object.keys(checks).length > 0, 'Scenario produced no evidence');
        if (phase === 'after') assert.deepEqual(Object.values(checks).flatMap(r=>r.failures), [], 'Layout regressions; see metrics JSON');
      } finally {
        await fs.writeFile(path.join(out,phase,suite+'-'+suffix+'.json'),JSON.stringify(checks,null,2));
        await page.close();
      }
    }
  } finally { await chrome.close(); await server.close(); }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) await run();
