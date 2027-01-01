// Reading a document (docs/project-docs.md) in WebKit, the engine of the iPad app: up to Safari 26 it has no scroll anchoring, so the page itself
// keeps the line that is being read. What Chrome does is in docs-reading-place-browser.test.mts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { buildWebKitPage, webkitPage } from './helpers/webkit-page.mts';
import { scenarios } from './fixtures/rewritten-while-read.mts';

test('in WebKit the line being read stays when the list beside it goes and comes, and when the agent writes above it', { skip: process.platform !== 'darwin' && 'WebKit is only on a Mac' }, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const demo = await startAnnotationDemo();
  cleanup.defer(() => demo.close());
  execFileSync('git', ['init', '-q', demo.project]);
  const file = path.join(demo.project, 'long.md');
  const long = '# Long\n\n' + Array.from({ length: 120 }, (_, i) => `## Part ${i + 1}\n\nPart ${i + 1} opens here. ${'Some words that wrap over a few lines. '.repeat(i % 7 + 2)}\n\n`).join('')
    .replace('## Part 5\n', '![Plan](plan.svg)\n\n## Part 5\n');
  fs.writeFileSync(file, long);
  for (const [name, height] of [['plan', 300], ['result', 200]]) fs.writeFileSync(path.join(demo.project, `${name}.svg`), `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="${height}"><rect width="300" height="${height}" fill="teal"/></svg>`);
  await serveFrontend(demo.h.server, demo.dir);
  const { evaluate, wait, shows } = await webkitPage(t, buildWebKitPage(demo.dir), `http://127.0.0.1:${demo.h.port}`, demo.h.jwts.alice, { width: 1024, height: 768 });
  assert.equal(await evaluate('return document.visibilityState'), 'visible');
  const click = (selector: string, text = '') => wait(async () => assert.ok(await evaluate(`
    const found = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.checkVisibility() && el.textContent.startsWith(${JSON.stringify(text)})); found?.click(); return !!found`), `${selector} ${text}`));
  const box = "document.querySelector('[data-doc-scroll]')", part = "[...document.querySelectorAll('.md-body h2')].find(el => el.textContent === 'Part 80')";
  const stays = async (when: string) => {
    await rest();
    const top = await evaluate(`return ${part}.getBoundingClientRect().top - ${box}.getBoundingClientRect().top`) as number;
    assert.ok(Math.abs(top) < 2, `${when}: Part 80 is ${top} px from the top`);
  };
  const rest = () => new Promise(done => setTimeout(done, 1000));

  await click('button[aria-label="Session actions"]');
  await click('[role=dialog] button', 'Project docs');
  await shows('[data-doc-path="long.md"]');
  await click('[data-doc-path="long.md"]');
  await wait(async () => assert.ok(await evaluate("return !!document.querySelector('.md-body')?.textContent.includes('Part 120 opens')")));
  const pictures = (...heights: number[]) => wait(async () => assert.deepEqual(await evaluate("return [...document.querySelectorAll('.md-body img')].map(img => img.clientHeight)"), heights));
  await pictures(300);
  await rest();
  await evaluate(`${part}.scrollIntoView()`);
  await stays('scrolled there');

  for (const width of [1024, 704]) {
    await click('button[aria-label="Sessions"]');
    await wait(async () => assert.equal(await evaluate("return document.querySelector('.session-show').clientWidth"), width));
    await stays(`${width} px wide`);
  }
  const write = async (words: string, text: string) => {
    fs.writeFileSync(file, text);
    await click('button[aria-label="Refresh"]');
    await wait(async () => assert.ok(await evaluate(`return document.querySelector('.md-body').textContent.includes(${JSON.stringify(words)})`)));
  };
  // before a picture that was there, with another one: both are drawn some time after the words
  const longer = long.replace('![Plan]', 'Added by the agent.\n\n'.repeat(20) + '![Result](result.svg)\n\n![Plan]');
  await write('Added by the agent.', longer);
  await pictures(200, 300);
  await stays('written above');

  // at the very top what is new is seen at once
  await evaluate(`${box}.scrollTop = 0`);
  await rest();
  await write('The newest.', longer.replace('# Long\n', 'The newest.\n\n# Long\n'));
  await rest();
  assert.equal(await evaluate(`return ${box}.scrollTop`), 0);

  // in the section that is being read
  const wrong: string[] = [];
  for (const { name, text, read, into, stays, changes } of scenarios) {
    await write('Version 0.', text);
    if (text.includes('plan.svg')) await pictures(300);
    await evaluate(`${box}.scrollTop += ${read} + ${into}`);
    await rest();
    const before = await evaluate(`return ${stays}`) as number;
    for (const [i, [what, now]] of changes.entries()) {
      await write(`Version ${i + 1}.`, now);
      await rest();
      const moved = await evaluate(`return ${stays}`) as number - before;
      if (!(Math.abs(moved) < 2)) wrong.push(`${name}: ${what}: it has moved ${moved} px`);
    }
  }
  assert.deepEqual(wrong, []);
});
