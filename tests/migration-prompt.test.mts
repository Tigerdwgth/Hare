import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createIsolatedTmux } from './helpers/legacy.mts';
import { migrationPrompt } from '../lib/terminal/migration-prompt.mts';

test('real OpenCode distinguishes its native placeholder, whitespace drafts and an unprovable blank editor', async t => {
  const oc = spawnSync('/bin/sh', ['-c', 'command -v opencode'], { encoding: 'utf8' }).stdout.trim();
  if (!oc) return t.skip('OpenCode is not installed');
  const box = createIsolatedTmux('hoc-');
  if (!box) return t.skip('tmux is not installed');
  box.useInProcess();
  t.after(() => box.kill());
  const env = { PATH: process.env.PATH, HOME: box.root, LANG: 'C.UTF-8', COLORTERM: 'truecolor',
    SHELL: '/bin/sh', ZMX_DIR: path.join(box.root, 'zmx'), OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1' };
  const tmux = (...args: string[]) => {
    const r = box.tmux(args, { env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const fixture = path.join(import.meta.dirname, 'fixtures/migration/opencode-export.json');
  const imported = spawnSync(oc, ['import', fixture], { cwd: box.root, env, encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  const id = JSON.parse(fs.readFileSync(fixture, 'utf8')).info.id;
  const start = async (name: string, args: string[]) => {
    tmux('new-session', '-d', '-s', name, '-x', '120', '-y', '35', '-c', box.root, oc, ...args);
    const pane = box.paneOf(name);
    const screen = () => tmux('capture-pane', '-p', '-t', pane);
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + 30_000;
      while (!check()) {
        assert.ok(Date.now() < deadline, screen());
        await delay(50);
      }
    };
    await until(() => screen().includes('ctrl+p') && screen().includes('╹'));
    return { pane, screen, until };
  };
  const home = await start('workbox', []);
  const placeholder = home.screen().match(/Ask anything(?:\.\.\.|…) "[^"\n]+"/u);
  assert.ok(placeholder, home.screen());
  assert.equal(migrationPrompt(home.pane, 'opencode'), 'empty');
  const homeCursor = () => tmux('display-message', '-p', '-t', home.pane, '#{cursor_x},#{cursor_y}');
  const homeOrigin = homeCursor();
  tmux('send-keys', '-t', home.pane, '-l', placeholder[0]);
  await home.until(() => homeCursor() !== homeOrigin);
  tmux('send-keys', '-t', home.pane, 'Home');
  await home.until(() => homeCursor() === homeOrigin);
  assert.equal(migrationPrompt(home.pane, 'opencode'), 'draft');
  tmux('send-keys', '-t', home.pane, 'End', 'C-j');
  tmux('send-keys', '-t', home.pane, '-l', 'second row');
  await home.until(() => home.screen().includes('second row'));
  assert.notEqual(migrationPrompt(home.pane, 'opencode'), 'empty');
  const session = await start('laptop-a', ['--session', id]);
  assert.equal(migrationPrompt(session.pane, 'opencode'), 'unknown');
  const cursor = () => tmux('display-message', '-p', '-t', session.pane, '#{cursor_x},#{cursor_y}');
  const origin = cursor();
  tmux('send-keys', '-t', session.pane, 'Space');
  await session.until(() => cursor() !== origin);
  tmux('send-keys', '-t', session.pane, 'Left');
  await session.until(() => cursor() === origin);
  assert.equal(migrationPrompt(session.pane, 'opencode'), 'draft');
  tmux('send-keys', '-t', session.pane, 'Right', 'BSpace');
  tmux('send-keys', '-t', session.pane, '-l', '\u200bmarker');
  await session.until(() => session.screen().includes('marker'));
  tmux('send-keys', '-t', session.pane, '-N', '6', 'BSpace');
  await session.until(() => !session.screen().includes('marker') && cursor() === origin);
  assert.notEqual(migrationPrompt(session.pane, 'opencode'), 'empty');
});
