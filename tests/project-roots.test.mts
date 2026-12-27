// tests/project-roots.test.mts — which project a conversation works in (lib/project-roots.mts): real directories, real git, a home of its own.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { ProjectRoots, findRoot, recordsOf } from '../lib/project-roots.mts';

let home: string, clock = 0;
const at = (...parts: string[]) => path.join(home, ...parts);
const put = (file: string, text = '# Text\n') => { fs.mkdirSync(path.dirname(at(file)), { recursive: true }); fs.writeFileSync(at(file), text); };
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', at(dir), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
const rootOf = async (cwd: string) => { const root = await findRoot(at(cwd), { home }); return root && [path.relative(home, root.path), root.git]; };

before(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-roots-')));
  put('site/README.md'); put('site/src/deep/a.js');
});
after(() => fs.rmSync(home, { recursive: true, force: true }));
beforeEach(() => { clock = 1_000_000; });

test('a repository counts as a whole, its worktrees too; one project may hold others, a shelf of projects is none', async () => {
  git('site', 'init', '-q'); git('site', 'add', '.'); git('site', 'commit', '-qm', 'first');
  git('site', 'worktree', 'add', '-q', at('site-fix')); git('site', 'worktree', 'add', '-q', at('site', '.claude', 'worktrees', 'agent'));
  assert.deepEqual([await rootOf('site/src/deep'), await rootOf('site-fix/src'), await rootOf('site/.claude/worktrees/agent')], [['site', true], ['site', true], ['site', true]]);
  put('shelf/one/README.md'); put('shelf/two/package.json', '{}'); put('shelf/notes/a.md'); put('shelf/AGENTS.md');
  put('film/README.md'); put('film/one/README.md'); put('film/two/README.md');
  assert.deepEqual([await rootOf('shelf'), await rootOf('shelf/notes'), await rootOf('film/one'), await rootOf('film')], [null, ['shelf/notes', false], ['film', false], ['film', false]]);
});

test('home, what is outside it, hidden, shared and blocked directories are never a project', async () => {
  for (const dir of ['.claude/projects/x/memory', 'Downloads/thing', 'work/tmp/a', 'work/node_modules/b', 'work/.cache/c', '.ssh']) fs.mkdirSync(at(dir), { recursive: true });
  for (const dir of ['', '..', '.claude/projects/x/memory', 'Downloads/thing', 'work/tmp/a', 'work/node_modules/b', 'work/.cache/c', '.ssh', 'missing']) assert.equal(await rootOf(dir), null, dir);
  assert.equal(await findRoot('site', { home }), null);
  fs.symlinkSync(os.tmpdir(), at('link'));
  assert.equal(await rootOf('link'), null);
  // A home that is a repository itself
  const dotfiles = at('people', 'kai');
  put('people/kai/notes/a.md'); git('people/kai', 'init', '-q');
  assert.deepEqual([await findRoot(dotfiles, { home: dotfiles }), await findRoot(path.join(dotfiles, 'notes'), { home: dotfiles })], [null, { path: path.join(dotfiles, 'notes'), git: false }]);
});

test('enough calls and a tenth of them mount, fewer suggest, a directory without documents says nothing', async () => {
  let told = 0;
  const roots = new ProjectRoots({ home, now: () => clock });
  roots.onChange = () => { told++; };
  const level = (id = 'c1') => roots.of(id).map(root => [path.relative(home, root.path), root.level]);
  await roots.add('c1', at('film'), 4);
  assert.deepEqual([level(), told], [[], 0]);
  await roots.add('c1', at('film/one'));
  assert.deepEqual([level(), told], [[['film', 'suggest']], 1]);
  await roots.add('c1', at('film'), 14);
  assert.deepEqual([level(), told], [[['film', 'suggest']], 1]);
  await roots.add('c1', at('film'));
  assert.deepEqual([level(), told], [[['film', 'mount']], 2]);
  await roots.add('c1', at('site'), 180);   // 20 of 200
  assert.deepEqual(level(), [['film', 'mount'], ['site', 'mount']]);
  await roots.add('c1', at('site'));
  assert.deepEqual(level(), [['film', 'suggest'], ['site', 'mount']]);
  await roots.add('c1', home, 1000);   // calls outside projects do not count
  put('code/a.js', ''); await roots.add('c1', at('code'), 50);
  assert.deepEqual(level(), [['film', 'suggest'], ['site', 'mount']]);
  // It becomes a shelf
  put('drafts/a.md'); await roots.add('c2', at('drafts'), 30);
  assert.deepEqual(level('c2'), [['drafts', 'mount']]);
  put('drafts/one/README.md'); put('drafts/two/README.md'); clock += 11 * 60_000;
  await roots.add('c2', at('drafts'), 1);
  assert.deepEqual(level('c2'), [['drafts', 'several']]);
  await roots.add('c2', at('drafts/one'), 30);
  assert.deepEqual(level('c2'), [['drafts', 'several'], ['drafts/one', 'mount']]);
});

test('counts outlive a restart, old records are read once and only up to the time counting began', async () => {
  const file = at('.hare', 'project-dirs.json'); fs.mkdirSync(path.dirname(file));
  const call = (cwd: string, timestamp: string, tools = 1) => JSON.stringify({ type: 'assistant', cwd, timestamp, message: { content: Array(tools).fill({ type: 'tool_use', name: 'Bash', input: { cwd: '/elsewhere' } }) } });
  put('.claude/projects/-home/old.jsonl', [
    ...Array(12).fill(call(at('film'), '2026-01-01T00:00:00Z', 2)), call(at('site'), '2026-01-02T00:00:00Z', 30), call(at('film'), '2999-01-01T00:00:00Z', 50),
    JSON.stringify({ type: 'user', cwd: at('site'), message: { content: 'says "type":"tool_use"' } }), '{"type":"assistant","type":"tool_use","cw',
  ].join('\n'));
  const records = recordsOf([{ agent: 'claude', conversationId: 'old' }, { agent: 'claude', conversationId: 'closed', endedAt: 1 }, { agent: 'codex', conversationId: 'old' }], home);
  assert.deepEqual(records, [at('.claude/projects/-home/old.jsonl')]);
  // Stopped before the old records were read: what was counted by then is in them as well
  const first = new ProjectRoots({ home, file });
  await first.add('old', at('film'), 3);
  first.flush();
  const roots = new ProjectRoots({ home, file });
  await roots.seed(() => records);
  assert.deepEqual(roots.counts('old'), { [at('film')]: 24, [at('site')]: 30 });
  await roots.add('old', at('film'));
  roots.flush();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const next = new ProjectRoots({ home, file }), told = new Promise<void>(resolve => { next.onChange = () => { if (next.of('old').length === 2) resolve(); }; });
  await next.seed(() => records);
  assert.deepEqual([next.counts('old'), next.of('old')], [{ [at('film')]: 25, [at('site')]: 30 }, []]);
  await told;   // the directories are looked at again, and then the rows are sent
  assert.deepEqual(next.of('old').map(root => root.level), ['mount', 'mount']);
  fs.writeFileSync(file, 'half');
  assert.deepEqual(new ProjectRoots({ home, file }).counts('old'), {});
});

test('nothing is reported from a part of the old records, nor while they are read; whatever goes wrong with them, counting goes on', async () => {
  const file = at('.hare', 'project-dirs-2.json'), call = (cwd: string, tools: number) => JSON.stringify({ type: 'assistant', cwd: at(cwd), timestamp: '2026-01-01T00:00:00Z', message: { content: Array(tools).fill({ type: 'tool_use' }) } });
  // The small one comes first: by itself it would be all of the work
  put('.claude/projects/-home/long.jsonl', [call('film', 22), call('site', 1500)].join('\n'));
  const roots = new ProjectRoots({ home, file }), seen: string[] = [];
  roots.onChange = () => { seen.push(JSON.stringify(roots.of('long').map(root => [path.relative(home, root.path), root.level]))); };
  const reading = roots.seed(() => [at('.claude/projects/-home/long.jsonl')]);
  await roots.add('long', at('film'));
  assert.deepEqual([roots.of('long'), seen], [[], []]);
  await reading;
  assert.deepEqual(seen, [JSON.stringify([['film', 'suggest'], ['site', 'mount']])]);
  assert.deepEqual(roots.counts('long'), { [at('film')]: 23, [at('site')]: 1500 });

  const broken = new ProjectRoots({ home, file: at('.hare', 'project-dirs-3.json') });
  await broken.seed(() => { throw new Error('no directory of records'); });
  await broken.add('c', at('site'), 20);
  assert.equal(broken.of('c')[0].level, 'mount');
});

test('five at most are reported, the ones it works in most, whatever their names', async () => {
  const roots = new ProjectRoots({ home });
  for (const name of ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']) { put(`${name}/README.md`); await roots.add('c', at(name), name === 'a4' ? 7 : 5 + Number(name === 'a6')); }
  put('zoo/README.md'); await roots.add('c', at('zoo'), 60);
  const found = roots.of('c').map(root => [path.basename(root.path), root.level]);
  assert.equal(found.length, 5);
  assert.deepEqual(found.at(-1), ['zoo', 'mount']);
  assert.ok(['a4', 'a6'].every(name => found.some(([root]) => root === name)));
});
