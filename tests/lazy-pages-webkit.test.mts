// The phone page in WebKit, the engine of Safari and of the iPhone app, with the real relay and the real build. WebKit remembers an
// import() that failed for as long as the page lives, so a page must not try one before its files are there.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, describe, test, type TestContext } from 'node:test';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { drop, startWithheldFiles } from './helpers/withheld-files.mts';

describe('pages that load when they are opened, in WebKit', { skip: process.platform !== 'darwin' && 'WebKit is only on a Mac' }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startWithheldFiles>>;
  let program: string;
  before(async () => {
    f = await startWithheldFiles(cleanup);
    program = path.join(f.relay.dataDir, 'webkit-page');
    execFileSync('swiftc', ['-o', program, path.join(import.meta.dirname, 'fixtures', 'webkit-page.swift')]);
  });
  after(() => cleanup.close());

  async function open(t: TestContext) {
    const child = spawn(program, [f.origin + '/favicon-32.png'], { stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => { f.instead.clear(); child.kill(); });
    const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const evaluate = async (script: string) => {
      child.stdin.write(JSON.stringify(script) + '\n');
      const { value, error } = JSON.parse((await answers.next()).value!);
      assert.equal(error, undefined);
      return value;
    };
    const wait = (check: () => Promise<void>) => t.waitFor(check, { timeout: 15_000, interval: 60 });
    const shows = (selector: string) => wait(async () => assert.equal(await evaluate(`return !!document.querySelector('${selector}')`), true, selector));
    await wait(async () => assert.equal(await evaluate('return location.origin'), f.origin));
    await evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: f.relay.jwts.alice, 'hare:locale': 'en' })}); location.href = '/m'`);
    await shows('.mobile-session-row');
    return {
      shows, wait,
      press: (label: string) => wait(async () => assert.equal(await evaluate(`
        const button = [...document.querySelectorAll('button')].find(b => b.textContent === '${label}' || b.className === '${label}');
        button?.click();
        return !!button`), true, label)),
      says: (text: string) => wait(async () => assert.match(await evaluate(`return document.querySelector('[role="alert"]')?.innerText ?? ''`), new RegExp('^' + text))),
      quiet: () => wait(async () => assert.equal(await evaluate(`return !!document.querySelector('[role="alert"]')`), false)),
    };
  }

  test('a page that could not be fetched opens with Retry, and at the next opening, once the connection is back', async t => {
    for (const again of ['Retry', 'Close']) {
      const p = await open(t);
      await p.press('mobile-header-more');
      await p.shows('[role="dialog"]');
      f.instead.set(/^\/assets\//, drop);
      await p.press('Usage');
      await p.says('Not connected');
      await p.press('Retry');
      await p.says('Not connected');
      f.instead.clear();
      await p.press(again);
      if (again === 'Close') {
        await p.quiet();
        await p.press('mobile-header-more');
        await p.press('Usage');
      }
      await p.shows('.usage-panel');
    }
  });

  test('a menu whose file could not be fetched ahead opens', async t => {
    const sheet = f.fileWith('hare-sheet-up', '.js');
    f.instead.set(sheet, drop);
    f.asked.length = 0;
    const p = await open(t);
    await p.wait(async () => assert.ok(f.asked.includes(sheet)));
    f.instead.clear();
    await p.press('mobile-header-more');
    await p.shows('[role="dialog"]');
  });
});
