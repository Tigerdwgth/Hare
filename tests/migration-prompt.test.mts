import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createIsolatedTmux } from './helpers/legacy.mts';
import { classifyMigrationPrompt, migrationPrompt, workspaceTrustDialog } from '../lib/terminal/migration-prompt.mts';

// Cropped capture-pane -e output. Conversation text, paths and suggestion
// wording were anonymized. capture-pane itself does not record the cursor.
const claudeScreen = (fixture: string) =>
  fs.readFileSync(path.join(import.meta.dirname, 'fixtures/migration', 'claude-' + fixture + '.ansi'), 'utf8');
const claudePrompt = (screen: string, x = 2, y = screen.split('\n').findIndex(row => row.includes('❯'))) =>
  classifyMigrationPrompt(x + ' ' + y + ' 0\n' + screen, 'claude');

test('Claude trust detection reads the directory on the active dialog and ignores quoted history', () => {
  const screen = claudeScreen('workspace-trust');
  assert.deepEqual(workspaceTrustDialog(screen), { directory: '/Users/alice' });
  assert.equal(workspaceTrustDialog(screen + claudeScreen('suggestion-monitor')), undefined);
  assert.equal(workspaceTrustDialog(screen.replace('❯', ' ')), undefined);
});

for (const fixture of ['suggestion-monitor', 'suggestion-bypass', 'suggestion-mixed', 'suggestion-titled']) {
  test('Claude recognizes a native suggestion in the ' + fixture + ' capture', () => {
    assert.equal(claudePrompt(claudeScreen(fixture)), 'empty');
  });
}

for (const width of [80, 220]) {
  test('Claude verifies the blank bypass composer with a parked cursor in the ' + width + '-column capture', () => {
    const screen = claudeScreen('blank-bypass-' + width);
    // capture-pane records the styled cells. Supply the cursor separately,
    // including a renderer parked on the blank line below the footer.
    const parked = (text: string) => claudePrompt(text, 0, text.trimEnd().split('\n').length);
    assert.equal(claudePrompt(screen), 'empty');
    assert.equal(parked(screen), 'empty');
    assert.equal(claudePrompt(screen, 0), 'empty');
    assert.equal(claudePrompt(screen, 3), 'draft');
    assert.equal(claudePrompt(screen.replace('❯\u00a0', '❯\u00a0 ')), 'draft');
    const modeOnly = screen.replace(/(cycle\)).*$/mu, '$1\x1b[39m');
    assert.equal(parked(modeOnly), 'unknown');
    assert.equal(parked(modeOnly.replace('❯\u00a0', '❯\u00a0draft')), 'draft');
    for (const typed of ['draft', ' ', '\u200b', '\n  second line']) {
      assert.equal(parked(screen.replace('❯\u00a0', '❯\u00a0' + typed)), 'draft');
    }
    assert.equal(parked(screen.replaceAll('38;5;211m', '32m').replaceAll('38;5;246m', '32m')), 'unknown');
    assert.equal(parked(screen.replace('←', '→')), 'unknown');
    assert.equal(parked(screen.replace('❯\u00a0', '❯\u00a0\x1b[7m \x1b[0m')), 'draft');
  });
}

test('Claude distinguishes a suggestion from accepted text and inline completion at the same cursor', () => {
  const screen = claudeScreen('suggestion-mixed');
  const start = '\u00a0\x1b[2m';
  assert.equal(claudePrompt(screen.replace(start, '\u00a0')), 'draft');
  assert.equal(claudePrompt(screen.replace(start, '\u00a0x\x1b[2m')), 'draft');
  assert.equal(claudePrompt(screen.replace(start, '\u00a0 \x1b[2m')), 'draft');
  assert.equal(claudePrompt(screen.replace('workbox', '\x1b[0mworkbox')), 'draft');
  assert.notEqual(claudePrompt(screen.replace(start, '\x1b[2m\u00a0')), 'empty');
  assert.equal(claudePrompt(screen, 3), 'draft');
});

test('Claude identifies visible single-line and multiline drafts after the native footer disappears', () => {
  const [top, suggestion, bottom] = claudeScreen('suggestion-bypass').split('\n');
  const screen = (input: string) => [top, suggestion.replace(/\x1b\[2m.*$/u, input), bottom].join('\n');
  assert.equal(claudePrompt(screen('x')), 'draft');
  assert.equal(claudePrompt(screen('first\n  second'), 2, 2), 'draft');
  assert.equal(claudePrompt([top, suggestion, bottom].join('\n')), 'unknown');
});

test('Claude keeps whitespace that renders identically to an empty input with a software cursor', () => {
  assert.notEqual(claudePrompt(claudeScreen('ambiguous-space')), 'empty');
});

test('Claude recognizes its placeholder when the software cursor inverts the first character', () => {
  const screen = claudeScreen('suggestion-mixed').replace('\x1b[2m检', '\x1b[7m检\x1b[0m\x1b[2m\x1b[39m\x1b[49m');
  assert.equal(claudePrompt(screen), 'empty');
  assert.notEqual(claudePrompt(screen.replace('← 1 agent', '')), 'empty');
  const single = screen.replace(/\x1b\[2m\x1b\[39m\x1b\[49m查[^\x1b]+\x1b\[0m/u, '');
  assert.equal(claudePrompt(single), 'empty');
  assert.equal(claudePrompt(single.replace('← 1 agent', '')), 'unknown');
});

test('Claude recognizes the manual permission mode footer only with its empty composer hint', () => {
  const rows = claudeScreen('suggestion-bypass').trimEnd().split('\n').slice(0, -1);
  assert.equal(claudePrompt([...rows, '  ⏸ manual mode on · ? for shortcuts'].join('\n')), 'empty');
  assert.equal(claudePrompt([...rows, '  ⏸ manual mode on'].join('\n')), 'unknown');
});

test('Claude has no input evidence on an empty startup screen', () => {
  assert.equal(claudePrompt('\n\n', 0, 0), 'unknown');
});

test('Claude recognizes an interruptible turn at the gray prompt below the compaction message', () => {
  assert.equal(claudePrompt(claudeScreen('compacting')), 'interruptible');
});

test('Claude verifies an idle gray marker using the native empty-input hint below the status line', () => {
  const compacting = claudeScreen('compacting');
  const footer = claudeScreen('suggestion-bypass').trimEnd().split('\n').at(-1)!;
  const rows = compacting.trimEnd().split('\n');
  const top = rows.findIndex(row => row.includes('─'));
  const idle = [...rows.slice(top, -1), footer].join('\n');
  assert.equal(claudePrompt(idle), 'empty');
  const custom = idle.replace(footer, '  [workbox] · ← 1 agent');
  assert.equal(claudePrompt(custom), 'unknown');
});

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
