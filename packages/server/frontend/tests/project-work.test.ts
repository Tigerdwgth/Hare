// 项目页的合并（src/project/project-work.ts）：用线上 relay 那种形状的数据核对 —— 48 个会话大多早就做完，文件夹有嵌套，也有没归类的。
import { describe, expect, test } from 'vitest';
import { projectWork, type Folder, type ProjectData } from '../src/project/project-work';
import { directoryDocumentId, sessionDocumentId, sessionDocumentRow } from '../src/project/session-documents';
import { waitingIn } from '../src/FolderNumbers';
import { DAY, keyOf, waitingCounts, waitingSessions, type Session } from '../src/project/waiting';

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 3_600_000;
const ref = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  ...ref(id), folderId: null, statusPhase: 'idle', statusAt: NOW - HOUR, mtime: NOW - HOUR, cwd: '/home/alice/film', ...extra,
});
const folder = (id: string, parentId: string | null = null, panel: Folder['panel'] = { todos: [], documents: [] }): Folder => ({ id, name: id, parentId, panel });
const data = (extra: Partial<ProjectData> = {}): ProjectData => ({ folders: [folder('film')], sessions: [], username: 'alice', now: NOW, shows: {}, ...extra });
const film = (extra: Partial<ProjectData>) => projectWork('film', data(extra));

function liveShaped(): ProjectData {
  const place = ['film', 'app', 'shop', null, 'deleted-folder'];
  return data({
    folders: [folder('film'), folder('app', 'film'), folder('shop'), folder('empty')],
    sessions: Array.from({ length: 48 }, (_, i) => session(`s${i}`, {
      machineId: i % 3 ? 'workbox' : 'laptop-a', folderId: place[i % place.length],
      statusPhase: i === 1 || i === 45 ? 'working' : i === 2 ? 'question' : i === 3 ? 'permission' : i % 4 ? 'done' : 'idle',
      completionUnread: i === 5 || i === 7, hideFromNeedsYou: i === 7,
      statusAt: NOW - i * 9 * HOUR, mtime: NOW - i * 9 * HOUR,
    })),
  });
}

describe('线上那种形状的数据', () => {
  test('所有项目加上未归类，每个会话正好出现一次', () => {
    const input = liveShaped(), seen: string[] = [];
    for (const id of [null, ...input.folders.map(f => f.id)]) {
      const page = projectWork(id, input);
      seen.push(...page.waiting.map(keyOf), ...[...page.work, ...page.quiet].map(row => keyOf(row.session)));
    }
    expect(seen.sort()).toEqual(input.sessions.map(keyOf).sort());
  });

  test('文件夹行上的数字就是那一页「要你处理」的行数', () => {
    const input = liveShaped(), counts = waitingCounts(waitingSessions(input.sessions, 'alice'), input.folders);
    expect([...counts.values()].reduce((sum, n) => sum + n)).toBe(3);
    for (const id of [null, ...input.folders.map(f => f.id)]) expect(counts.get(id) ?? 0).toBe(projectWork(id, input).waiting.length);
    expect(projectWork('empty', input)).toMatchObject({ waiting: [], work: [], todos: [], quiet: [], children: [] });
  });

  test('三天没动静的闲会话折起来，在干活的不会', () => {
    const page = projectWork('film', liveShaped());
    expect(page.quiet.length).toBeGreaterThan(3);
    expect(page.quiet.every(row => row.state === 'idle' && NOW - row.at >= 3 * DAY)).toBe(true);
    expect(page.work[0]).toMatchObject({ state: 'working', session: { sessionId: 's45' } });
  });

  test('子文件夹带着自己的数字和会话数', () => {
    const input = liveShaped(), [child] = projectWork('film', input).children;
    expect(child).toMatchObject({ id: 'app', waiting: projectWork('app', input).waiting.length, sessions: input.sessions.filter(s => s.folderId === 'app').length });
    expect(projectWork(null, input).children).toEqual([]);
  });
});

test('确认权限、提问、做完没看，一个会话一行，不再出现在会话那一段里', () => {
  const { waiting, work } = film({ sessions: [
    session('a', { folderId: 'film', statusPhase: 'done', completionUnread: true }), session('b', { folderId: 'film', statusPhase: 'question' }),
    session('c', { folderId: 'film', statusPhase: 'permission' }), session('d', { folderId: 'film' }),
  ] });
  expect(waiting.map(s => s.sessionId)).toEqual(['c', 'b', 'a']);
  expect(work).toMatchObject([{ session: { sessionId: 'd' }, state: 'idle' }]);
});

test('从「需要你」里移走的会话不催人，但还列着；管理员看见的别人的会话也一样', () => {
  const { waiting, work } = film({ sessions: [
    session('idle', { folderId: 'film' }),
    session('hidden', { folderId: 'film', statusPhase: 'question', hideFromNeedsYou: true }),
    session('bobs', { folderId: 'film', statusPhase: 'permission', owner: 'bob' }),
    session('busy', { folderId: 'film', statusPhase: 'working' }),
  ] });
  expect(waiting).toEqual([]);
  expect(work.map(row => row.state)).toEqual(['asking', 'asking', 'working', 'idle']);
});

test('待办：做完的另放', () => {
  const todo = { id: 'a', text: '写第三集', createdAt: 1, completedAt: null }, finished = { ...todo, id: 'b', completedAt: 2 };
  expect(film({ folders: [folder('film', null, { todos: [todo, finished], documents: [] })] })).toMatchObject({ todos: [todo], done: [finished] });
});

test('折起来的文件夹连同里面藏着的一起数，展开时只数自己的', () => {
  const node = { id: 'film', children: [{ id: 'app', children: [{ id: 'ios', children: [] }] }] };
  const waiting = new Map<string | null, number>([['film', 1], ['app', 2], ['ios', 3]]);
  expect([waitingIn(node, waiting, false), waitingIn(node, waiting, true), waitingIn(node, undefined, true)]).toEqual([1, 6, undefined]);
});

test('会话的文档自己带着打开它要的一切，断线时也认得出', () => {
  const from = ref('a'), at = 1, pinned = false;
  expect(sessionDocumentRow(sessionDocumentId({ from, item: { target: '/w/a.md', title: '草稿', kind: 'md', at, pinned } })))
    .toEqual({ from, row: { kind: 'local', id: expect.any(String), machineId: 'workbox', path: '/w/a.md', name: '草稿' } });
  expect(sessionDocumentRow(sessionDocumentId({ from, item: { target: 'https://example.com', title: '大纲', kind: 'web', at, pinned } }))!.row)
    .toMatchObject({ kind: 'web', url: 'https://example.com', name: '大纲' });
  expect(sessionDocumentRow('4f1d')).toBeUndefined();
  // Of a directory: no session is behind it
  const id = directoryDocumentId('workbox', '/w/docs/看板.html');
  expect(sessionDocumentRow(id)).toEqual({ row: { kind: 'local', id, machineId: 'workbox', path: '/w/docs/看板.html', name: '看板.html' } });
});

test('文档：项目里已有的不重复，几个会话打开同一篇只留最近一次，别的项目的不进来', () => {
  const entry = (target: string, at: number, kind: 'md' | 'web' = 'md') => ({ target, title: target, kind, at, pinned: false });
  const page = film({
    folders: [folder('film', null, { todos: [], documents: [{ kind: 'local', id: 'd', machineId: 'workbox', path: '/a.md', name: 'a' }] })],
    sessions: [session('a', { folderId: 'film' }), session('b', { folderId: 'film' }), session('c')],
    shows: {
      [keyOf(ref('a'))]: { entries: [entry('/a.md', 9), entry('/b.md', 5)] },
      [keyOf(ref('b'))]: { entries: [entry('/b.md', 7), entry('https://example.com', 8, 'web')] },
      [keyOf(ref('c'))]: { entries: [entry('/c.md', 9)] },
    },
  });
  expect(page.sessionDocuments.map(d => [d.item.target, d.from.sessionId])).toEqual([['https://example.com', 'b'], ['/b.md', 'b']]);
});

test('文档：结束了的会话的也在，已经有的和拿掉的不再出现', () => {
  const entry = (target: string, at: number) => ({ target, title: target, kind: 'md' as const, at, pinned: false });
  const ended = (target: string, at: number, sessionId = 'old') => ({ kind: 'md' as const, target, title: target, at, machineId: 'workbox', sessionId });
  const root = { id: 'r', machineId: 'workbox', path: '/w' };
  const page = film({
    folders: [folder('film', null, { todos: [], documents: [{ kind: 'local', id: 'd', machineId: 'workbox', path: '/a.md', name: 'a' }] })],
    sessions: [session('a', { folderId: 'film' })],
    shows: { [keyOf(ref('a'))]: { entries: [entry('/b.md', 5), entry('/hidden.md', 6)] } },
    kept: { roots: [root], hidden: ['workbox\n/hidden.md', 'workbox\n/c.md'], docs: [ended('/a.md', 9), ended('/b.md', 8), ended('/c.md', 7), ended('/d.md', 4)] },
  });
  expect(page.sessionDocuments.map(d => [d.item.target, d.from.sessionId])).toEqual([['/b.md', 'a'], ['/d.md', 'old']]);
  expect(page.roots).toEqual([root]);
});
