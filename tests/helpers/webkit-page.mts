// The phone page signed in as somebody, in WebKit, the engine of Safari and of the iPhone and iPad app (tests/fixtures/webkit-page.swift).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';

/** The program that shows a page, built into this folder */
export function buildWebKitPage(folder: string) {
  const program = path.join(folder, 'webkit-page');
  execFileSync('swiftc', ['-o', program, path.join(import.meta.dirname, '..', 'fixtures', 'webkit-page.swift')]);
  return program;
}

export async function webkitPage(t: TestContext, program: string, origin: string, token: string, { width = 390, height = 844 } = {}) {
  const child = spawn(program, [origin + '/favicon-32.png', `${width}`, `${height}`], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { child.kill(); });
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  /** The result of the body of an async function in the page */
  const evaluate = (script: string) => ask(script);
  const ask = async (line: unknown) => {
    child.stdin.write(JSON.stringify(line) + '\n');
    const { value, error } = JSON.parse((await answers.next()).value!);
    assert.equal(error, undefined);
    return value;
  };
  /** An event of a real mouse, as the engine gets it from a trackpad. The page hears of it a little later */
  const mouse = (kind: 'move' | 'down' | 'drag' | 'up' | 'right down' | 'right up', { x, y }: { x: number; y: number }, clicks = 1) => ask({ mouse: kind, x, y, clicks });
  const wait = (check: () => Promise<void>) => t.waitFor(check, { timeout: 15_000, interval: 60 });
  const shows = (selector: string) => wait(async () => assert.equal(await evaluate(`return !!document.querySelector('${selector}')`), true, selector));
  await wait(async () => assert.equal(await evaluate('return location.origin'), origin));
  await evaluate(`Object.assign(localStorage, ${JSON.stringify({ token, 'hare:locale': 'en' })}); location.href = '/m'`);
  await shows('.mobile-session-row');
  return { evaluate, mouse, wait, shows };
}
