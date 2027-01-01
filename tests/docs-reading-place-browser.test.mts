// The line that is being read stays where it is, whatever happens to the document and the screen (docs/project-docs.md). Real relay,
// daemon and Chrome; the same rewritten documents in WebKit, which has no scroll anchoring: docs-reading-webkit.test.mts.
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { active, chrome, startDocsInChrome, turn, until, type Docs } from './fixtures/docs-in-chrome.mts';
import { scenarios } from './fixtures/rewritten-while-read.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';

describe('what is being read in a document', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  let demo: Docs['demo'], open: Docs['open'], openOnDevice: Docs['openOnDevice'];
  const cleanup = new FixtureCleanup();
  after(() => cleanup.close());
  before(async () => { ({ demo, open, openOnDevice } = await startDocsInChrome(cleanup)); });

  /** A document of numbered words beside a terminal, and the word at its top */
  async function numbered(t: TestContext, part: (words: string) => string) {
    const words = path.join(demo.project, 'words.md');
    fs.writeFileSync(words, '# Words\n\n' + Array.from({ length: 12 }, (_, i) => `## Part ${i + 1}\n\n${part(Array.from({ length: 300 }, (_, k) => `w${i * 300 + k + 1}`).join(' '))}\n\n`).join(''));
    t.after(() => fs.rmSync(words, { force: true }));
    const page = await openOnDevice(t, 'words.md', 960, 640), box = "document.querySelector('[data-doc-scroll]')";
    await until(page, `${box}?.textContent.includes('w3600')`);
    /** The word at the left of the topmost whole line */
    const top = () => page.evaluate(`(() => {
      const { left, top } = ${box}.getBoundingClientRect(), { startContainer: text, startOffset: at } = document.caretRangeFromPoint(left + 20, top + 20);
      return Number(text.data.slice(0, at).match(/w(\\d+)[^w]*$/)?.[1] ?? 0);
    })()`) as Promise<number>;
    await cdp.sleep(800);
    await page.evaluate(`${box}.scrollTop += [...document.querySelectorAll('.md-body h2')].find(el => el.textContent === 'Part 7').nextElementSibling.getBoundingClientRect().top - ${box}.getBoundingClientRect().top + 180`);
    await cdp.sleep(300);
    let before = await top();
    assert.ok(before > 1800 && before < 2100, `${before}`);
    /** `line`: how many words a line has at most */
    const stays = async (at: string, line = 16) => {
      await cdp.sleep(900);
      const now = await top();
      assert.ok(Math.abs(now - before) <= line, `${at}: word ${now} at the top, before it was ${before}`);
    };
    const turnAndBack = async (when: string) => {
      // upright it is alone on the screen
      await page.evaluate("document.querySelector('.session-show').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
      for (const [width, height] of [[640, 960], [960, 640]]) {
        await turn(page, width, height);
        await until(page, `innerWidth === ${width} && ${box}.clientWidth > 0`);
        await stays(`${when}, ${width}×${height}`);
      }
    };
    return { page, box, words, stays, turnAndBack, again: async () => { before = await top(); } };
  }

  it('turned, and back on the screen after the terminal was there alone, a document shows the line that was being read', async t => {
    const { page, box, words, stays, turnAndBack, again } = await numbered(t, text => text);
    await turnAndBack('turned');
    // the terminal is the current half: upright only it is drawn
    await page.evaluate("document.querySelector('.mobile-terminal').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
    for (const when of ['hidden and back', 'written in the meantime']) {
      await turn(page, 640, 960);
      await until(page, `${box}.clientWidth === 0`);
      if (when !== 'hidden and back')   // far above, and in the very part that is being read
        fs.writeFileSync(words, fs.readFileSync(words, 'utf8').replace('## Part 3\n', `${'New above. '.repeat(200)}\n\n## Part 3\n`).replace('## Part 7\n', `## Part 7\n\n${'New in this part. '.repeat(60)}\n`));
      await turn(page, 960, 640);
      await until(page, `${box}.clientWidth > 0` + (when === 'hidden and back' ? '' : ` && ${box}.textContent.includes('New in this part.')`));
      await stays(when);
    }
    // the same, and back in a wider window
    await turn(page, 640, 960);
    await until(page, `${box}.clientWidth === 0`);
    fs.writeFileSync(words, fs.readFileSync(words, 'utf8').replace('## Part 7\n', `## Part 7\n\n${'Newer in this part. '.repeat(60)}\n`));
    await turn(page, 1400, 800);
    await until(page, `${box}.clientWidth > 500 && ${box}.textContent.includes('Newer in this part.')`);
    await stays('written in the meantime, and wider', 24);
    await turn(page, 960, 640);
    await until(page, `innerWidth === 960 && ${box}.clientWidth < 500`);
    await stays('as narrow as before');
    // rewritten in the very moment it is turned
    for (const [width, height, more] of [[1400, 800, ' and some more'], [960, 640, ' and something else']] as const) {
      fs.writeFileSync(words, fs.readFileSync(words, 'utf8').replace(/w2100.*/, `w2100${more.repeat(60)}`));
      await turn(page, width, height);
      await until(page, `innerWidth === ${width} && ${box}.clientWidth ${width > 1000 ? '>' : '<'} 500`);
      await page.evaluate(`[...document.querySelectorAll('button')].find(button => button.checkVisibility() && button.ariaLabel === '刷新').click()`);
      await until(page, `${box}.textContent.includes('${more}')`);
      await stays(`rewritten while it was turned to ${width}×${height}`, 24);
    }

    // the agent makes a quotation of the paragraph that is being read: what was at the top is not in the document any more
    fs.writeFileSync(words, fs.readFileSync(words, 'utf8').replace('\nw1801 ', '\n> w1801 '));
    await until(page, `${box}.querySelector('blockquote')`);
    await cdp.sleep(300);
    await again();
    await turnAndBack('rewritten');
  });

  it('turned in the middle of an item that has a list of its own, a document shows the line that was being read', async t => {
    const { turnAndBack } = await numbered(t, text => `- ${text}\n  - ${'Something about it. '.repeat(20)}\n  - And more.\n`);
    for (const when of ['once', 'twice']) await turnAndBack(when);
  });

  for (const { name, text, read, into, stays, changes } of scenarios)
    it(`what is being read stays where it is while the agent rewrites that very section: ${name}`, async t => {
      const list = path.join(demo.project, 'list.md');
      fs.writeFileSync(list, text);
      t.after(() => fs.rmSync(list, { force: true }));
      const page = await open(t, 'list.md');
      await until(page, `${active('.md-body')}.textContent.includes('Version 0.')`);
      await cdp.sleep(500);
      await page.evaluate(`${active('[data-doc-scroll]')}.scrollTop += ${read} + ${into}`);
      await cdp.sleep(400);
      const before = await page.evaluate(stays) as number;
      for (const [i, [what, now]] of changes.entries()) {
        fs.writeFileSync(list, now);
        await page.evaluate(`[...document.querySelectorAll('button')].find(button => button.checkVisibility() && button.ariaLabel === '刷新').click()`);   // it looks by itself every three seconds
        await until(page, `${active('.md-body')}.textContent.includes('Version ${i + 1}.')`);
        await cdp.sleep(400);
        const moved = await page.evaluate(stays) as number - before;
        assert.ok(Math.abs(moved) < 2, `${what}: it has moved ${moved} px`);
      }
    });

  it('at its very beginning a document stays there when the tablet is turned', async t => {
    const skill = path.join(demo.project, 'skill.md');
    fs.writeFileSync(skill, `---\nname: release-notes\ndescription: ${'Use this whenever the notes of a release are written. '.repeat(12)}\n---\n\n# Release notes\n\n${'Some words that wrap over a few lines.\n\n'.repeat(60)}`);
    t.after(() => fs.rmSync(skill, { force: true }));
    const page = await openOnDevice(t, 'skill.md', 960, 640), box = "document.querySelector('[data-doc-scroll]')";
    await until(page, `${box}?.querySelector('.md-frontmatter')`);
    await page.evaluate("document.querySelector('.session-show').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))");
    for (const [width, height] of [[640, 960], [960, 640]]) {
      await turn(page, width, height);
      await until(page, `innerWidth === ${width} && ${box}.clientWidth > 0`);
      await cdp.sleep(3400);   // longer than the page holds on to a place
      assert.equal(await page.evaluate(`${box}.scrollTop`), 0, `${width}×${height}`);
    }
  });
});
