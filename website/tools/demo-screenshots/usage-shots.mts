// Real desktop/mobile UI screenshots and layout assertions against usage-demo.mts.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
async function main() {
  const [stateFile, output] = process.argv.slice(2);
  const { port, token } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const base = `http://127.0.0.1:${port}`;
  const language = await fetch(base+'/api/profile', { method:'PATCH', headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({language:'zh-CN'}) });
  assert.equal(language.status,200);
  const browser = await launch();
  fs.mkdirSync(output, { recursive: true });
  try {
    const desktop = await browser.newPage({ width: 1440, height: 1050, scale: 1 });
    await desktop.goto(base);
    await desktop.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('theme', 'dark'); localStorage.setItem('hare:locale','zh-CN');`);
    await desktop.goto(base);
    await desktop.clickEl('button[aria-label="用量"]');
    await ready(desktop);
    await desktop.shot(path.join(output, 'after-desktop-dark.png'));
    await desktop.clickEl('.usage-expand[title="gpubox1"]');
    assert.equal(await desktop.evaluate(`document.querySelectorAll('.usage-detail svg').length`), 1);
    await desktop.shot(path.join(output, 'after-expanded-dark.png'));
    await desktop.evaluate(`document.querySelector('.usage-detail').scrollIntoView({block:'start'})`);
    await desktop.shot(path.join(output, 'after-machine-detail.png'));
    await desktop.evaluate(`document.querySelector('.usage-panel').scrollTop=0`);
    await desktop.clickEl('button[title="切换到日间模式"]');
    await desktop.shot(path.join(output, 'after-expanded-light.png'));
    await desktop.clickEl('.usage-expand[title="gpubox1"]');
    await desktop.shot(path.join(output, 'after-desktop-light.png'));
    // Select two machines and group by harness through the visible controls.
    await desktop.clickEl('.usage-filter summary');
    await desktop.clickEl('.usage-filter label[title="workbox"] input'); await ready(desktop);
    await desktop.clickEl('.usage-filter label[title="laptop-a"] input'); await ready(desktop);
    await desktop.clickEl('.usage-filter summary');
    await desktop.clickEl('.usage-switch button', '按 harness'); await ready(desktop);
    assert.equal(await desktop.evaluate(`document.querySelectorAll('.usage-row').length`), 3);
    assert.equal(await desktop.evaluate(`document.querySelector('.usage-filter summary').textContent.includes('2')`), true);
    await desktop.shot(path.join(output, 'after-filtered-harness.png'));
    const mobile = await browser.newPage({ width: 390, height: 844, mobile: true, scale: 1 });
    for (const theme of ['light','dark']) {
      await mobile.goto(base+'/m');
      await mobile.evaluate(`localStorage.setItem('theme',${JSON.stringify(theme)})`);
      await mobile.goto(base+'/m');
      await mobile.clickEl('button[aria-label="用量"]'); await ready(mobile);
      assert.equal(await mobile.evaluate(`document.documentElement.scrollWidth <= 390 && document.querySelector('.usage-panel').scrollWidth <= document.querySelector('.usage-panel').clientWidth`), true);
      await mobile.shot(path.join(output, `after-mobile-${theme}.png`));
      await mobile.evaluate(`document.querySelector('.usage-row').scrollIntoView({block:'center'})`);
      await mobile.shot(path.join(output, `after-mobile-machines-${theme}.png`));
      await mobile.clickEl('.usage-expand[title="gpubox1"]');
      await mobile.evaluate(`document.querySelector('.usage-detail').scrollIntoView({block:'start'})`);
      await mobile.shot(path.join(output, `after-mobile-expanded-${theme}.png`));
      await mobile.evaluate(`document.querySelector('.usage-detail .usage-trend').scrollIntoView({block:'center'})`);
      await mobile.shot(path.join(output, `after-mobile-trend-${theme}.png`));
      assert.equal(await mobile.evaluate(`document.querySelector('.usage-panel').scrollWidth <= document.querySelector('.usage-panel').clientWidth`), true);
    }
    // Top-bar navigation must leave the usage overlay, not open a hidden page below it.
    for (const name of ['会话列表', '消息', '看板']) {
      await mobile.clickEl(`button[aria-label="${name}"]`);
      assert.equal(await mobile.evaluate(`document.querySelector('.usage-panel') === null`), true);
      if (name === '看板') break;
      await mobile.clickEl('button[aria-label="用量"]'); await ready(mobile);
    }
    // English comes from the same account preference as the real product.
    const response = await fetch(base+'/api/profile', { method:'PATCH',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({language:'en'}) });
    assert.equal(response.status,200);
    await desktop.goto(base); await desktop.clickEl('button[aria-label="Usage"]'); await ready(desktop);
    assert.equal(await desktop.evaluate(`/[一-鿿]/.test(document.querySelector('.usage-panel').textContent)`), false);
    await desktop.shot(path.join(output, 'after-desktop-en.png'));
    assert.equal(desktop.logs.filter((e: {type: string}) => e.type === 'exception').length,0,JSON.stringify(desktop.logs));
    assert.equal(mobile.logs.filter((e: {type: string}) => e.type === 'exception').length,0,JSON.stringify(mobile.logs));
    console.log('Verified desktop expansion, combined machine filters, all mobile themes, 390px overflow, English and browser exceptions.');
    async function ready(page: { evaluate: (expression: string) => Promise<unknown> }) {
      for(let i=0;i<100;i++) {if(await page.evaluate(`document.querySelectorAll('.usage-row').length > 0`)) {await sleep(100);return;}await sleep(50);}
      throw new Error('Usage did not load: '+await page.evaluate('document.body.innerText'));
    }
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
