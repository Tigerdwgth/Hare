// Reading a document (docs/project-docs.md) in WebKit, the engine of the iPad app: up to Safari 26 it has no scroll anchoring, so the page itself
// keeps the line that is being read. What Chrome does is in docs-reading-place-browser.test.mts and docs-enlarge-browser.test.mts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { middle, type Point, type Rect } from './helpers/split-page.mts';
import { buildWebKitPage, webkitPage } from './helpers/webkit-page.mts';
import { scenarios } from './fixtures/rewritten-while-read.mts';

const skip = process.platform !== 'darwin' && 'WebKit is only on a Mac';

const cleanup = new FixtureCleanup();
let demo: Awaited<ReturnType<typeof startAnnotationDemo>>, program: string;
after(() => cleanup.close());
before(async () => {
  if (skip) return;
  demo = await startAnnotationDemo();
  cleanup.defer(() => demo.close());
  execFileSync('git', ['init', '-q', demo.project]);
  await serveFrontend(demo.h.server, demo.dir);
  program = buildWebKitPage(demo.dir);
});

/** These documents are in the project, and one of them is open at an iPad on its side */
async function reading(t: TestContext, files: Record<string, string>, name: string) {
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(demo.project, file), text);
  const page = await webkitPage(t, program, `http://127.0.0.1:${demo.h.port}`, demo.h.jwts.alice, { width: 1024, height: 768 }), { evaluate, wait, shows } = page;
  assert.equal(await evaluate('return document.visibilityState'), 'visible');
  const click = (selector: string, text = '') => wait(async () => assert.ok(await evaluate(`
    const found = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.checkVisibility() && el.textContent.startsWith(${JSON.stringify(text)})); found?.click(); return !!found`), `${selector} ${text}`));
  await click('button[aria-label="Session actions"]');
  await click('[role=dialog] button', 'Project docs');
  await shows(`[data-doc-path="${name}"]`);
  await click(`[data-doc-path="${name}"]`);
  return { ...page, click, file: path.join(demo.project, name) };
}
const svg = (width: number, height: number) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="teal"/></svg>`;

test('in WebKit the line being read stays when the list beside it goes and comes, and when the agent writes above it', { skip }, async t => {
  const long = '# Long\n\n' + Array.from({ length: 120 }, (_, i) => `## Part ${i + 1}\n\nPart ${i + 1} opens here. ${'Some words that wrap over a few lines. '.repeat(i % 7 + 2)}\n\n`).join('')
    .replace('## Part 5\n', '![Plan](plan.svg)\n\n## Part 5\n');
  const { evaluate, wait, click, file } = await reading(t, { 'long.md': long, 'plan.svg': svg(300, 300), 'result.svg': svg(300, 200) }, 'long.md');
  const box = "document.querySelector('[data-doc-scroll]')", part = "[...document.querySelectorAll('.md-body h2')].find(el => el.textContent === 'Part 80')";
  const stays = async (when: string) => {
    await rest();
    const top = await evaluate(`return ${part}.getBoundingClientRect().top - ${box}.getBoundingClientRect().top`) as number;
    assert.ok(Math.abs(top) < 2, `${when}: Part 80 is ${top} px from the top`);
  };
  const rest = () => new Promise(done => setTimeout(done, 1000));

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

test('in WebKit a picture is enlarged where the mouse is, and every edge of it can be reached', { skip }, async t => {
  const { evaluate, mouse, wait, shows } = await reading(t, { 'map.md': '# Map\n\n![Map](map.svg)\n', 'map.svg': svg(500, 500) }, 'map.md');   // both sides of it stay free: older WebKit then lost the spot
  const at = (element: string) => evaluate(`const { x, y, width, height } = document.querySelector('${element}').getBoundingClientRect(); return { x, y, width, height }`) as Promise<Rect>;
  /** As often as it takes until nothing moves any more */
  const rest = async () => { await new Promise(done => setTimeout(done, 400)); return at('.enlarged > div > *'); };
  const press = async (point: Point, clicks = 1) => { for (const kind of ['move', 'down', 'up'] as const) await mouse(kind, point, clicks); };
  await wait(async () => assert.equal(await evaluate("return document.querySelector('.md-body img')?.complete"), true));
  const there = await at('.md-body img');
  await press(middle(there));
  await shows('.enlarged img');
  const whole = await rest();
  assert.ok(whole.width > there.width && whole.x >= 0 && whole.y >= 0 && whole.x + whole.width <= 1024 && whole.y + whole.height <= 768, JSON.stringify({ there, whole }));

  const point = { x: whole.x + whole.width * .7, y: whole.y + whole.height * .4 };
  await press(point);
  await press(point, 2);
  const large = await rest();
  assert.ok(Math.abs(large.width / whole.width - 2.5) < .01, `${large.width} after ${whole.width}`);
  for (const [spot, before] of [[(point.x - large.x) / large.width, .7], [(point.y - large.y) / large.height, .4]] as const) assert.ok(Math.abs(spot - before) < .01, `${spot}, ${before} before`);
  const gaps = await evaluate(`
    const box = document.querySelector('.enlarged'), at = () => box.firstElementChild.getBoundingClientRect();
    box.scrollTo(0, 0); const first = at(); box.scrollTo(1e6, 1e6); const last = at();
    return [first.left, first.top, innerWidth - last.right, innerHeight - last.bottom]`) as number[];
  assert.ok(gaps.every(gap => gap >= 0), `the edges end at ${gaps}`);
  await evaluate("document.querySelector('.enlarged-close').click()");
  await shows('.md-body');
  assert.equal(await evaluate("return !!document.querySelector('.enlarged')"), false);
});
