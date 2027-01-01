// Documents beside a session in a real browser, with a real relay and daemon: what the docs-reading suites have in common.
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { serveFrontend } from '../helpers/serve-frontend.mts';
import { startAnnotationDemo } from '../helpers/annotation-demo.mts';
import type { FixtureCleanup } from '../helpers/fixture-cleanup.mts';
import cdp from '../../website/tools/demo-screenshots/cdp.js';

export type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
export type Docs = Awaited<ReturnType<typeof startDocsInChrome>>;
export const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function until(page: Page, condition: string) {
  const deadline = Date.now() + 15000;
  while (!(await page.evaluate(`Boolean(${condition})`))) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${condition}`);
    await cdp.sleep(30);
  }
}
export const active = (sel: string) => `document.querySelector('.docs-panel[data-active=true] .doc-tab-panel[data-active=true] ${sel}')`;
export const turn = (page: Page, width: number, height: number) => page.s('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: true,
  screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 } });

/** @param files what the project has, by name */
export async function startDocsInChrome(cleanup: FixtureCleanup, files: Record<string, string> = {}) {
  const demo = await startAnnotationDemo();
  cleanup.defer(() => demo.close());
  execFileSync('git', ['init', '-q', demo.project]);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(demo.project, name), text);
  await serveFrontend(demo.h.server, demo.dir);
  const origin = `http://127.0.0.1:${demo.h.port}`;
  const browser = await cdp.launch();
  cleanup.defer(() => browser.close());

  async function open(t: TestContext, name: string) {
    const page = await browser.newPage({ width: 1400, height: 800, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: demo.h.jwts.alice, 'hare:locale': 'zh-CN', viewMode: 'terminal' })})`);
    await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
    await until(page, "document.title.includes('review') && document.querySelector('.xterm-rows')");
    await page.clickEl('button', '文档');
    await until(page, active(`[data-doc-path="${name}"]`));
    await page.clickEl(`[data-doc-path="${name}"]`);
    await until(page, active('.md-body h1'));
    return page;
  }

  /** On a tablet the document opens beside the terminal (sideways) or over it (upright), on a phone it fills the screen. */
  async function openOnDevice(t: TestContext, name: string, width: number, height: number) {
    const tablet = Math.min(width, height) >= 600, click = (label: string) => page.evaluate(`[...document.querySelectorAll('button')].find(b => b.checkVisibility() && (b.ariaLabel ?? b.textContent).startsWith('${label}'))?.click()`);
    const page = await browser.newPage({ width, height, mobile: true, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await turn(page, width, height);
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: demo.h.jwts.alice, 'hare:locale': 'zh-CN' })})`);
    await page.goto(origin + '/m' + (tablet ? `?open=${encodeURIComponent('workbox::review')}` : ''), 0);
    await until(page, tablet ? "document.querySelector('.xterm-rows') && document.querySelector('.mobile-header button[aria-label=\"文档\"]')" : `document.querySelector('button[aria-label="会话操作"]')`);
    await click(tablet ? '文档' : '会话操作');
    if (!tablet) {
      await until(page, "document.querySelector('[role=dialog] button')");
      await click('项目文档');
    }
    await until(page, `document.querySelector('[data-doc-path="${name}"]')`);
    await page.clickEl(`[data-doc-path="${name}"]`);
    return page;
  }

  return { demo, browser, origin, open, openOnDevice };
}
