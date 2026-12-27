// 项目页的合并（src/project/project-work.ts）：用线上 relay 那种形状的数据核对 ——
// 48 个会话大多早就做完，13 条旧任务里 7 条在等人点头，接手的会话有的不在了，文件夹有嵌套，也有没归类的。
import { describe, expect, test } from 'vitest';
import { documentKey, projectWork, rememberedNames, workFromDocuments, type Folder, type Message, type ProjectData } from '../src/project/project-work';
import { directoryDocumentId, sessionDocumentId, sessionDocumentRow } from '../src/project/session-documents';
import { waitingIn } from '../src/FolderNumbers';
import { DAY, goneFrom, keyOf, waitingCounts, waitingRows, type Session, type Task } from '../src/project/waiting';

const NOW = Date.UTC(2026, 11, 25, 12);
const HOUR = 3_600_000;
const ref = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
const session = (id: string, extra: Partial<Session> = {}): Session => ({
  ...ref(id), folderId: null, statusPhase: 'idle', statusAt: NOW - HOUR, mtime: NOW - HOUR, cwd: '/home/alice/film', ...extra,
});
let taskNo = 0;
const task = (status: Task['status'], extra: Partial<Task> = {}): Task => {
  const statusSince = extra.statusSince ?? NOW - HOUR;
  return {
    id: `T-${++taskNo}`, title: `任务 ${taskNo}`, status, version: 1, folderId: null, assignee: null, assigneeTitle: null, creatorTitle: null, handedBy: null,
    createdBy: { user: 'alice' }, reviewer: 'human', statusSince, doneAt: status === 'done' || status === 'canceled' ? statusSince : null, createdAt: statusSince,
    lastEvent: { at: statusSince, actor: 'alice', kind: 'created' }, latestReport: null, progress: { done: 0, total: 0 }, parentId: null, blockedBy: [], ...extra,
  };
};
const message = (from: string | null, to: string, extra: Partial<Message> = {}): Message => ({
  id: `m-${from}-${to}-${extra.createdAt ?? 0}`, from: from ? ref(from) : null, to: ref(to), text: '一句话', createdAt: NOW - HOUR, status: 'delivered', ...extra,
});
const folder = (id: string, parentId: string | null = null, panel: Folder['panel'] = { todos: [], documents: [] }): Folder => ({ id, name: id, parentId, panel });
const data = (extra: Partial<ProjectData> = {}): ProjectData => ({
  folders: [folder('film')], sessions: [], tasks: [], messages: [], username: 'alice', now: NOW, shows: {},
  online: new Set(['workbox']), reported: new Set(['workbox']), ...extra,
});
const film = (extra: Partial<ProjectData>) => projectWork('film', data(extra));

/** 每一页上出现的会话和任务各数一遍。 */
function everything(input: ProjectData) {
  const sessions: string[] = [], tasks: string[] = [];
  for (const id of [null, ...input.folders.map(f => f.id)]) {
    const page = projectWork(id, input);
    for (const row of [...page.waiting, ...page.work, ...page.quiet]) {
      if (row.session) sessions.push(keyOf(row.session));
      if (row.task) tasks.push(row.task.id);
    }
    tasks.push(...page.oldReviews.map(t => t.id), ...page.done.tasks.map(t => t.id), ...page.todos.flatMap(row => row.task ? [row.task.id] : []));
  }
  return { sessions: sessions.sort(), tasks: tasks.sort() };
}

function liveShaped(): ProjectData {
  const folders = [folder('film'), folder('app', 'film'), folder('shop'), folder('empty')];
  const place = ['film', 'app', 'shop', null, 'deleted-folder'];
  const sessions = Array.from({ length: 48 }, (_, i) => session(`s${i}`, {
    machineId: i % 3 ? 'workbox' : 'laptop-a', folderId: place[i % place.length],
    statusPhase: i === 1 ? 'working' : i === 2 ? 'question' : i === 3 ? 'permission' : i % 4 ? 'done' : 'idle',
    completionUnread: i === 5 || i === 7, hideFromNeedsYou: i === 7,
    statusAt: NOW - i * 9 * HOUR, mtime: NOW - i * 9 * HOUR,
  }));
  const old = (days: number, extra: Partial<Task>) => task(extra.status ?? 'in_review', { statusSince: NOW - days * DAY, ...extra });
  const tasks = [
    ...Array.from({ length: 7 }, (_, i) => old(12 + i, {
      folderId: i < 4 ? 'film' : null, assignee: i < 3 ? { machineId: 'workbox', sessionId: `s${10 + i}` } : ref(`gone-${i}`), assigneeTitle: `旧会话 ${i}`,
      parentId: i === 1 ? 'T-parent' : null,
    })),
    old(20, { status: 'todo', folderId: 'app', assigneeTitle: '设计', lastEvent: { at: NOW - 20 * DAY, actor: 'relay', kind: 'released', code: 'task_session_stopped' } }),
    old(9, { status: 'in_progress', folderId: 'shop', assignee: ref('gone-x'), assigneeTitle: '铺货' }),
    old(3, { status: 'done', folderId: 'film' }), old(3, { status: 'canceled', folderId: 'film' }),
    old(2, { status: 'in_progress', folderId: 'film', assignee: { machineId: 'workbox', sessionId: 's1' } }),
    old(1, { folderId: 'film', assignee: { machineId: 'workbox', sessionId: 's4' } }),
  ];
  return data({ folders, sessions, tasks, online: new Set(['workbox', 'laptop-a']), reported: new Set(['workbox', 'laptop-a']) });
}

describe('线上那种形状的数据', () => {
  test('所有项目加上未归类，每个会话、每条任务正好出现一次', () => {
    const input = liveShaped();
    const seen = everything(input);
    // s4 交了活、闲着：它就是「等你点头」那一行里的人，不再另占一行
    expect(projectWork('film', input).waiting.find(row => row.task && !row.session)!.task!.assignee!.sessionId).toBe('s4');
    expect(seen.sessions).toEqual(input.sessions.map(keyOf).filter(key => key !== 'workbox::s4').sort());
    expect(seen.tasks).toEqual(input.tasks.map(t => t.id).sort());
  });

  test('旧的等点头合成一行、不计数，它们的会话照常列出来', () => {
    const input = liveShaped(), page = projectWork('film', input);
    expect(page.oldReviews).toHaveLength(4);
    expect(page.oldReviews[0].statusSince).toBe(NOW - 15 * DAY);
    expect(page.waiting.some(row => row.task && page.oldReviews.includes(row.task))).toBe(false);
    expect([...page.waiting, ...page.work, ...page.quiet].some(row => row.session?.sessionId === 's10')).toBe(true);
  });

  test('文件夹行上的数字就是那一页「要你处理」的行数', () => {
    const input = liveShaped();
    const counts = waitingCounts(waitingRows(input.sessions, input.tasks, 'alice', NOW, goneFrom(input.sessions, input.reported)), input.folders);
    for (const id of [null, ...input.folders.map(f => f.id)]) expect(counts.get(id) ?? 0).toBe(projectWork(id, input).waiting.length);
    expect(projectWork('empty', input)).toMatchObject({ waiting: [], work: [], todos: [], quiet: [], children: [] });
  });

  test('三天没动静的闲会话折起来，在干活的不会', () => {
    const page = projectWork('film', liveShaped());
    expect(page.quiet.length).toBeGreaterThan(3);
    expect(page.quiet.every(row => row.state === 'idle')).toBe(true);
    expect(page.work[0]).toMatchObject({ state: 'working', quietDays: 0, session: { sessionId: 's1' } });
    expect(page.work[0].task).toBeTruthy();
  });

  test('子文件夹带着自己的数字和会话数', () => {
    const input = liveShaped(), [child] = projectWork('film', input).children;
    expect(child).toMatchObject({ id: 'app', waiting: projectWork('app', input).waiting.length });
    expect(child.sessions).toBe(input.sessions.filter(s => s.folderId === 'app').length - 1);   // s1 跟着它的任务去了 film
    expect(projectWork(null, input).children).toEqual([]);
  });
});

describe('要你处理', () => {
  test('提问、确认权限、做完没看、等点头，一件事一行', () => {
    const reviewed = task('in_review', { folderId: 'film', assignee: ref('d') });
    const { waiting, work } = film({
      sessions: [session('a', { folderId: 'film', statusPhase: 'done', completionUnread: true }), session('b', { folderId: 'film', statusPhase: 'question' }),
        session('c', { folderId: 'film', statusPhase: 'permission' }), session('d', { folderId: 'film' })],
      tasks: [reviewed],
    });
    expect(waiting.map(row => row.session?.sessionId ?? row.task!.id)).toEqual(['c', 'b', 'a', reviewed.id]);
    expect(work).toEqual([]);
  });

  test('做完没看又交了活：一行；等点头时又在干别的：各一行', () => {
    const reviewed = task('in_review', { folderId: 'film', assignee: ref('d') });
    const together = film({ sessions: [session('d', { statusPhase: 'done', completionUnread: true })], tasks: [reviewed] });
    expect(together.waiting).toHaveLength(1);
    expect(together.waiting[0]).toMatchObject({ session: { sessionId: 'd' }, task: { id: reviewed.id } });
    const busy = film({ sessions: [session('d', { statusPhase: 'working' })], tasks: [reviewed] });
    expect(busy.waiting).toMatchObject([{ task: { id: reviewed.id } }]);
    expect(busy.work).toMatchObject([{ state: 'working', session: { sessionId: 'd' } }]);
    const asks = film({ sessions: [session('d', { statusPhase: 'question' })], tasks: [reviewed] });
    expect(asks.waiting).toHaveLength(2);
  });

  test('会话停下来了，派给它的下一件还没开始：各一行，不说那件做完了', () => {
    const next = task('todo', { folderId: 'film', assignee: ref('a') });
    const { waiting, work } = film({ sessions: [session('a', { statusPhase: 'done', completionUnread: true })], tasks: [next] });
    expect(waiting).toMatchObject([{ session: { sessionId: 'a' } }]);
    expect(waiting[0].task).toBeUndefined();
    expect(work).toMatchObject([{ key: next.id, state: 'queued' }]);
  });

  test('让别的会话审的、别人的任务、旧 relay 的任务都不算', () => {
    const foreign = task('in_review'); delete foreign.folderId;
    const page = projectWork(null, data({ sessions: [session('b')], tasks: [foreign, task('in_review', { reviewer: ref('b'), assignee: ref('a') })] }));
    expect(page.waiting).toEqual([]);
    expect(page.work).toMatchObject([{ state: 'reviewing' }, { session: { sessionId: 'b' } }]);
  });

  test('会话审的活不等人：交活的会话停下来只说它停了；审的会话没了，或没有人审，才轮到人', () => {
    const worker = session('a', { statusPhase: 'done', completionUnread: true });
    const review = (reviewer: Task['reviewer'], extra: Partial<Task> = {}) => task('in_review', { folderId: 'film', assignee: ref('a'), reviewer, ...extra });
    const byBoss = review(ref('boss')), page = film({ sessions: [worker, session('boss')], tasks: [byBoss] });
    expect(page.waiting).toMatchObject([{ session: { sessionId: 'a' } }]);
    expect(page.waiting[0].task).toBeUndefined();
    expect(page.work).toMatchObject([{ key: byBoss.id, state: 'reviewing' }]);
    for (const reviewer of [ref('boss'), null]) {
      const mine = review(reviewer), alone = film({ sessions: [worker], tasks: [mine] });
      expect(alone.waiting).toMatchObject([{ session: { sessionId: 'a' }, task: { id: mine.id } }]);
      expect(alone.work).toEqual([]);
      const old = review(reviewer, { assignee: null, statusSince: NOW - 9 * DAY }), later = film({ tasks: [old] });
      expect([later.waiting, later.oldReviews]).toEqual([[], [old]]);
    }
    expect(film({ tasks: [review(ref('boss'))], reported: new Set() }).waiting).toEqual([]);   // 还不知道它在不在
  });

  test('等点头的那一行带着交上来的话：交活时写的、之后的汇报、结论，都没有才用消息', () => {
    const said = (extra: Partial<Task>) => film({
      tasks: [task('in_review', { folderId: 'film', assignee: ref('a'), ...extra })], messages: [message('b', 'a', { createdAt: NOW, taskId: `T-${taskNo}` })],
    }).waiting[0].last;
    const event = { at: NOW - HOUR, actor: 'alice@workbox/a' };
    expect(said({ latestReport: '旧的', lastEvent: { ...event, kind: 'review_requested', text: '4 个版式都画完了' } })).toEqual({ said: '4 个版式都画完了' });
    expect(said({ latestReport: '第 3 个最像', lastEvent: { ...event, kind: 'review_requested', text: 'reviewer：人', code: 'task_reviewer_human' } })).toEqual({ said: '第 3 个最像' });
    expect(said({ result: '定稿在 out/' })).toEqual({ said: '定稿在 out/' });
    expect(said({})).toMatchObject({ message: { from: ref('b') } });
  });

  test('在等人的会话也带着最近一条消息', () => {
    const { waiting } = film({ sessions: [session('a', { folderId: 'film', statusPhase: 'permission' })], messages: [message('a', 'b')] });
    expect(waiting[0].last).toMatchObject({ message: { to: ref('b') } });
  });

  test('从「需要你」里移走的会话不催人，但还在谁在做什么里；管理员看见的别人的会话也一样', () => {
    const { waiting, work } = film({ sessions: [
      session('hidden', { folderId: 'film', statusPhase: 'question', hideFromNeedsYou: true }),
      session('bobs', { folderId: 'film', statusPhase: 'permission', owner: 'bob' }),
    ] });
    expect(waiting).toEqual([]);
    expect(work.map(row => row.state)).toEqual(['asking', 'asking']);
  });

  test('一个会话有几条任务：问题只挂在正在做的那条上，另一条照样有一行', () => {
    const doing = task('in_progress', { folderId: 'film', assignee: ref('a') }), next = task('todo', { folderId: 'film', assignee: ref('a') });
    const { waiting, work } = film({ sessions: [session('a', { statusPhase: 'question' })], tasks: [next, doing] });
    expect(waiting).toMatchObject([{ session: { sessionId: 'a' }, task: { id: doing.id } }]);
    expect(work).toMatchObject([{ key: next.id, state: 'queued' }]);
    expect(work[0].session).toBeUndefined();
  });
});

describe('谁在做什么', () => {
  const doing = (extra: Partial<Task> = {}) => task('in_progress', { folderId: 'film', assignee: ref('a'), ...extra });

  test('手里的任务还没开始，或已经交出去：会话在干的别的事另有一行', () => {
    const sessions = [session('a', { statusPhase: 'working' }), session('boss')];
    for (const [held, state] of [[doing({ status: 'todo' }), 'queued'], [doing({ status: 'in_review', reviewer: ref('boss') }), 'reviewing']] as const) {
      const { work } = film({ sessions, tasks: [held] });
      expect(work.map(row => [row.state, row.session?.sessionId, row.task?.id])).toEqual([['working', 'a', undefined], [state, undefined, held.id]]);
      expect(film({ sessions: [session('a'), session('boss')], tasks: [held] }).work.map(row => row.state)).toEqual([state]);   // 闲着就不另占一行
    }
  });

  test('一个会话的几件事各说各的：在做的、也接了的、交上去的、没开始的', () => {
    const boss = ref('boss'), tasks = [doing(), doing({ statusSince: NOW - 2 * HOUR }), doing({ status: 'in_review', reviewer: boss }), doing({ status: 'todo' })];
    const { work } = film({ sessions: [session('a', { statusPhase: 'working' }), session('boss')], tasks });
    expect(work.map(row => [row.key, row.state])).toEqual([[tasks[0].id, 'working'], [tasks[2].id, 'reviewing'], [tasks[1].id, 'taken'], [tasks[3].id, 'queued']]);
  });

  test('进行中却没有人接，也没有分成几份：没有人在做', () => {
    expect(film({ tasks: [doing({ assignee: null })] }).work).toMatchObject([{ state: 'nobody' }]);
    expect(film({ tasks: [doing({ assignee: null, progress: { done: 1, total: 2 } })] }).work).toMatchObject([{ state: 'split' }]);
  });

  test('选定的项目比会话自己的文件夹优先', () => {
    const input = data({ folders: [folder('film'), folder('shop')], sessions: [session('a', { folderId: 'shop', statusPhase: 'working' })], tasks: [doing()] });
    expect(projectWork('film', input).work).toMatchObject([{ state: 'working', session: { sessionId: 'a' } }]);
    expect(projectWork('shop', input).work).toEqual([]);
  });

  test('会话不在列表里：机器报过会话才说不在了，机器离线、刚连上都不说', () => {
    expect(film({ tasks: [doing()] }).work[0].state).toBe('gone');
    expect(film({ tasks: [doing()], online: new Set() }).work[0].state).toBe('offline');
    expect(film({ tasks: [doing()], reported: new Set() }).work[0].state).toBe('stopped');
  });

  test('relay 因为会话停了收回的任务要人决定，不混在待办里', () => {
    const released = task('todo', { folderId: 'film', assigneeTitle: '设计', lastEvent: { at: NOW - DAY, actor: 'relay', kind: 'released', code: 'task_auto_released' } });
    const plain = task('todo', { folderId: 'film' });
    const page = film({ tasks: [released, plain] });
    expect(page.work).toMatchObject([{ key: released.id, state: 'gone' }]);
    expect(page.todos).toEqual([{ task: plain }]);
  });

  test('任务三天没有事件、会话也没动，才说几天没动静', () => {
    const quiet = doing({ statusSince: NOW - 5 * DAY });
    expect(film({ sessions: [session('a', { mtime: NOW - 4 * DAY, statusAt: NOW - 4 * DAY })], tasks: [quiet] }).work[0]).toMatchObject({ state: 'stopped', quietDays: 4 });
    expect(film({ sessions: [session('a')], tasks: [quiet] }).work[0].quietDays).toBe(0);
    expect(film({ sessions: [session('a', { statusPhase: 'working', mtime: NOW - 4 * DAY, statusAt: NOW - 4 * DAY })], tasks: [quiet] }).work[0].quietDays).toBe(0);
  });

  test('问了别的会话还没等到回信：写明在等谁', () => {
    const { work } = film({ sessions: [session('a', { folderId: 'film' })], messages: [message('a', 'b', { expectReply: true })] });
    expect(work).toMatchObject([{ state: 'waiting', waitingFor: ref('b') }]);
  });

  test('第二行用最新一条消息；派活的消息不算；汇报更新时用汇报', () => {
    const messages = [message(null, 'a', { taskKind: 'dispatch', createdAt: NOW }), message('b', 'a', { text: '旧的', createdAt: NOW - 3 * HOUR }), message('a', 'b', { text: '新的', createdAt: NOW - 2 * HOUR })];
    expect(film({ sessions: [session('a', { folderId: 'film' })], messages }).work[0].last).toMatchObject({ message: { text: '新的' } });
    const reported = doing({ latestReport: '渲完了 3 段', lastEvent: { at: NOW - HOUR, actor: 'alice@workbox/a', kind: 'report' } });
    expect(film({ sessions: [session('a')], tasks: [reported], messages }).work[0].last).toEqual({ said: '渲完了 3 段' });
  });

  test('分成几份的任务自己一行，份数跟着走', () => {
    const parent = task('todo', { folderId: 'film', progress: { done: 1, total: 3 } });
    expect(film({ tasks: [parent] })).toMatchObject({ work: [{ state: 'split' }], todos: [] });
  });

  test('前面的没做完就还不能开始', () => {
    const first = task('in_progress', { folderId: 'film', assignee: ref('b') });
    const next = task('todo', { folderId: 'film', assignee: ref('a'), blockedBy: [first.id] });
    const { work } = film({ sessions: [session('a'), session('b', { statusPhase: 'working' })], tasks: [first, next] });
    expect(work.find(row => row.key === next.id)!.state).toBe('blocked');
  });
});

test('有任务的地方才有数字，没有等着的就是 0：未归类靠它才点得开', () => {
  const input = data({ folders: [folder('film'), folder('shop')], tasks: [task('todo'), task('done', { folderId: 'film' })] });
  const rows = waitingRows(input.sessions, input.tasks, 'alice', NOW, () => false);
  expect([...waitingCounts(rows, input.folders, input.tasks)]).toEqual([[null, 0], ['film', 0]]);
  expect(waitingCounts(rows, input.folders).has(null)).toBe(false);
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

test('待办和做完的：文件夹里的和任务里的放在一起', () => {
  const todo = { id: 'a', text: '写第三集', createdAt: 1, completedAt: null }, finished = { ...todo, id: 'b', completedAt: 2 };
  const waits = task('todo', { folderId: 'film' }), closed = task('canceled', { folderId: 'film' });
  const page = film({ folders: [folder('film', null, { todos: [todo, finished], documents: [] })], tasks: [waits, closed] });
  expect(page.todos).toEqual([{ todo }, { task: waits }]);
  expect(page.done).toEqual({ tasks: [closed], todos: [finished] });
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

test('不在了的会话用任务记着的名字', () => {
  const names = rememberedNames([task('todo', {
    createdBy: { user: 'alice', ref: ref('maker') }, creatorTitle: '排活', handedBy: { user: 'alice', ref: ref('giver'), title: '统筹' }, assigneeTitle: '设计',
  })]);
  expect([...names]).toEqual([[keyOf(ref('maker')), '排活'], [keyOf(ref('giver')), '统筹']]);
});

test('what is done from a document: only what a session has now, and what is finished; a file per machine', () => {
  const doc = { machineId: 'workbox', path: '/w/plan.md', name: 'plan.md' }, url = { url: 'https://example.com/plan', name: 'Outline' };
  const ref = (sessionId: string) => ({ machineId: 'workbox', sessionId });
  const make = (id: string, status: string, of: object | null, assignee: object | null = ref('cut'), rest = {}) => ({ id, status, doc: of, folderId: null, assignee, ...rest }) as unknown as Parameters<typeof workFromDocuments>[0][number];
  const work = workFromDocuments([
    make('T-1', 'in_progress', doc), make('T-2', 'in_review', doc), make('T-3', 'done', doc), make('T-4', 'canceled', doc),
    make('T-5', 'todo', { ...doc, machineId: 'laptop-a' }), make('T-6', 'done', url), make('T-7', 'todo', null),
    make('T-8', 'todo', doc, ref('cut'), { folderId: undefined }), make('T-9', 'todo', doc, null), make('T-10', 'in_progress', doc, ref('gone')),
  ], of => of.sessionId === 'gone');
  const seen = (of: Parameters<typeof documentKey>[0]) => { const found = work.get(documentKey(of))!; return [found.doing.map(task => task.id), found.done]; };
  expect([seen(doc), seen({ ...doc, machineId: 'laptop-a' }), seen(url), work.size]).toEqual([[['T-1'], 1], [['T-5'], 0], [[], 1], 3]);
});
