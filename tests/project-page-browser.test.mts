// tests/project-page-browser.test.mts — working on a project page (docs/project-page.md) with real parts: Chrome on desktop and
// phone, relay, daemon, and programs in private zmx sessions that read a pasted task and report through the real hooks, as an agent does.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { editPage, pageOf } from '../packages/server/project-pages.mts';
import { sessionOwners } from './helpers/legacy.mts';
import { assignSession, createFolder, init as initFolders, listFolders } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { CLI, createDaemonRig, until, type DaemonRig } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason, type IsolatedZmx } from './helpers/isolated-zmx.mts';
import { pageDriver } from './helpers/project-page.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const AGENT = path.join(import.meta.dirname, 'fixtures', 'line-agent.js');
const SESSIONS = ['统筹', '设计', '前端', '文案', '查资料'];
type StoredTask = { id: string; title: string; status: string; assignee: { sessionId: string } | null; folderId: string | null };

describe('working on a project page', { skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chrome unavailable') }, () => {
  const cleanup = new FixtureCleanup();
  let zmx: IsolatedZmx, rig: DaemonRig, browser: Awaited<ReturnType<typeof cdp.launch>>, token: string, site: string;
  const log = (name: string) => path.join(rig.data, `${name}.log`);
  const prompts = (name: string) => (fs.existsSync(log(name)) ? fs.readFileSync(log(name), 'utf8').trim().split('\n') : [])
    .filter(Boolean).map(line => JSON.parse(line).prompt as string | undefined).filter(text => text !== undefined);
  const tasks = () => (rig.relay.relay as unknown as { _tasks: { store: { all(): StoredTask[] } } })._tasks.store.all();
  const taskOf = (title: string) => tasks().find(task => task.title === title)!;
  const todos = () => listFolders('admin').find(f => f.id === site)!.panel!.todos.map(todo => todo.text);

  /** Runs `hare …` as the agent inside a session would. */
  function hare(session: string, ...args: string[]) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: rig.env({ ZMX_DIR: zmx.dir, ZMX_SESSION: session }), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { out += data; });
      child.on('close', code => code === 0 ? resolve() : reject(new Error(out)));
    });
  }

  before(async () => {
    zmx = createIsolatedZmx()!;
    cleanup.defer(() => zmx.kill());
    rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-page-', zmx, owned: [...SESSIONS, '临时工'] });
    cleanup.defer(() => rig.close());
    initFolders(rig.data);
    await (rig.relay.relay as unknown as { initTasks(dir: string): Promise<void> }).initTasks(rig.data);
    rig.writeConfig();
    await serveFrontend(rig.relay.server, rig.data);
    ({ token } = (await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body);
    site = createFolder('admin', '官网改版')!.id;
    for (const name of SESSIONS) {
      zmx.start(name, [process.execPath, AGENT], { cwd: rig.home, env: rig.env({ LINE_AGENT_LOG: log(name) }) });
      if (name !== '查资料') assignSession('admin', 'workbox', name, site);
    }
    await rig.startDaemon();
    for (const name of SESSIONS) await until(() => (rig.sessionOf(name) as { phase?: string } | undefined)?.phase === 'idle', `${name} is idle`, 20_000, rig.logSince);
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const edit = (body: object) => rig.relay.request('POST', `/api/project-folders/${site}/items`, { token, body });
  const open = (t: TestContext, phone: boolean) => pageDriver(t, browser, { origin: rig.relay.httpBase, token, phone, folder: '官网改版' });

  test('desktop: add, hand over, watch, send back, approve, close and bring back', async t => {
    const on = await open(t, false);
    await on.openPage();
    // One field: it says what a line will become
    await on.type('.pp-add textarea', 'https://example.com/outline');
    await on.reads('.pp-add', /会加成：网页/);
    await on.enter();
    await on.reads('section[aria-label="文档"]', /https:\/\/example\.com\/outline/);
    fs.writeFileSync(path.join(rig.home, 'plan.md'), '# 计划\n\n先画设计，再搭页面。\n');
    await on.type('.pp-add textarea', path.join(rig.home, 'plan.md'));
    await on.reads('.pp-add', /会加成：workbox 上的文件/);
    await on.enter();
    await on.reads('section[aria-label="文档"]', /plan\.md/);
    for (const text of ['画定价页', '慢慢做：搭定价页']) {
      await on.type('.pp-add textarea', text);
      await on.reads('.pp-add', /会加成：待办/);
      await on.enter();
      await on.reads('section[aria-label="待办"]', new RegExp(text), true);
    }
    await on.shot('desktop-todos');

    // A todo becomes a task of a session, which gets it in its terminal
    await on.press('section[aria-label="待办"]', '画定价页', '交给会话');
    await on.shot('desktop-pick');
    await on.choose('设计');
    await on.rowReads('画定价页', /停下来了，你还没看 · workbox \/ 设计 · 你交办/);
    await until(() => prompts('设计').some(text => text.includes('画定价页')), 'the task arrives in the terminal', 20_000, rig.logSince);
    await until(() => todos().length === 1, 'the todo is gone once the task exists');
    assert.equal(taskOf('画定价页').folderId, site);
    await on.press('section[aria-label="待办"]', '慢慢做：搭定价页', '交给会话');
    await on.choose('前端');
    await on.rowReads('慢慢做：搭定价页', /在做 · workbox \/ 前端 · 你交办/);

    // Handed in: approve or send back from the row
    const first = taskOf('画定价页').id;
    await hare('设计', 'task', 'review', first, '-m', '4 个版式都画完了');
    await on.rowReads('画定价页', /做完了，等你点头 · workbox \/ 设计/);
    await on.shot('desktop-waiting');
    await on.press('section[aria-label="要你处理"]', '画定价页', '退回…');
    await on.type('.pp-layer textarea', '第 2 个版式太暗');
    await on.press('.pp-layer', null, '退回');
    await until(() => prompts('设计').some(text => text.includes('第 2 个版式太暗')), 'the comment arrives in the terminal', 20_000, rig.logSince);
    await hare('设计', 'task', 'review', first, '-m', '调亮了');
    await on.press('section[aria-label="要你处理"]', '画定价页', '通过');
    await on.reads('.pp-fold[aria-label="做完的 1"]', /做完的 1/);

    // What sessions say to each other
    await hare('前端', 'msg', 'send', 'workbox/统筹', '-m', '第四屏颜色偏暗，要不要重做？');
    await on.shot('desktop-work');

    // Going to a terminal keeps the page beside it
    await on.press('.project-page', '统筹', '统筹');
    await on.page.waitForEl('.xterm');
    await on.page.waitForEl('.project-page .pp-row');
    await on.shot('desktop-beside');

    // Close asks once and tells what happens; the task can be brought back
    await on.menu('慢慢做：搭定价页', '关掉…');
    await on.reads('[role="alertdialog"], [role="dialog"]', /关掉「慢慢做：搭定价页」？/);
    await on.shot('desktop-close');
    await on.click('[role="alertdialog"] button, [role="dialog"] button', '关掉');
    await until(() => taskOf('慢慢做：搭定价页').status === 'canceled', 'closed');
    await on.click('.pp-fold > button', '做完的 2');
    await on.press('.pp-fold[aria-label="做完的 2"]', '慢慢做：搭定价页', '捡回来');
    await on.reads('section[aria-label="待办"]', /慢慢做：搭定价页/);
    await on.finish();
  });

  test('phone: answer a question, a worker that is gone, everything outside projects', async t => {
    await hare('统筹', 'msg', 'ask', '-m', '定价页用哪一版文案？', '--options', '甲版|乙版');
    const on = await open(t, true);
    await on.openPage();
    await on.rowReads('统筹', /问你/);
    await on.shot('phone-waiting');
    assert.deepEqual(await on.small(), [], 'every button can be hit with a finger');
    await on.press('section[aria-label="要你处理"]', '统筹', '乙版');
    await until(() => prompts('统筹').some(text => text.includes('回答：乙版')), 'the answer arrives in the terminal', 20_000, rig.logSince);

    // Give the task to a session and end that session
    await on.click('.pp-fold > button', '待办 1');
    await on.press('.pp-fold[aria-label="待办 1"]', '慢慢做：搭定价页', '交给会话');
    await on.shot('phone-pick');
    await on.choose('文案');
    await on.rowReads('慢慢做：搭定价页', /在做 · workbox \/ 文案/);
    zmx.zmx(['kill', '文案']);
    await on.rowReads('慢慢做：搭定价页', /接手的 文案 已经不在了/);
    await on.shot('phone-gone');
    await on.press('section[aria-label="谁在做什么"]', '慢慢做：搭定价页', '交给别的会话');
    await on.choose('设计');
    await on.rowReads('慢慢做：搭定价页', /在做 · workbox \/ 设计/);

    await on.click('.pp-foot button', '添加');
    await on.type('.pp-foot textarea', '写帮助页');
    await on.shot('phone-add');
    await on.enter();
    await until(() => todos().includes('写帮助页'), 'the todo is stored');

    await on.click('.pp-head .pp-more', '');
    await on.click('button[data-unfiled]', '未归类');
    await on.rowReads('查资料', /做完了，你还没看 · workbox/);
    assert.equal(await on.page.evaluate("!!document.querySelector('.pp-foot')"), false, 'nothing can be added to 未归类');
    await on.shot('phone-unfiled');
    await on.finish();
  });

  test('desktop: a refused hand-over, unfinished parts, another session takes over, documents of a session', async t => {
    const on = await open(t, false);
    await on.openPage();
    // The relay takes at most 8000 characters: nothing is cut off and the todo stays
    const long = '太长'.repeat(4001);
    await edit({ collection: 'todos', action: 'add', text: long });
    await on.press('section[aria-label="待办"]', long, '交给会话');
    await on.choose('设计');
    await on.reads('body', /8000 字/);
    assert.ok(todos().includes(long));
    assert.equal(tasks().some(task => task.title.startsWith('太长')), false);
    await on.press('section[aria-label="待办"]', long, '交给会话');   // and it can be tried again
    await on.click('.pp-layer .pp-more', '');
    await edit({ collection: 'todos', action: 'delete', id: listFolders('admin').find(f => f.id === site)!.panel!.todos.find(todo => todo.text === long)!.id });

    // Work of a session that has ended: finish the parts first, then somebody else takes the comments
    zmx.start('临时工', ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env() });
    await until(() => rig.sessionOf('临时工'), 'the helper is listed', 20_000, rig.logSince);
    assignSession('admin', 'workbox', '临时工', site);
    await hare('临时工', 'task', 'new', '-t', '帮助页', '--review', 'human');
    const parent = await until(() => taskOf('帮助页'), 'task') as StoredTask;
    assert.equal(parent.folderId, site, 'a task belongs to the project of the session that made it');
    await hare('临时工', 'task', 'claim', parent.id);
    await hare('临时工', 'task', 'new', '-t', '帮助页文案', '--parent', parent.id);
    await hare('临时工', 'task', 'review', parent.id, '-m', '差不多了');
    await on.reads('section[aria-label="要你处理"]', /还不能通过，先看完：帮助页文案/);
    fs.writeFileSync(path.join(rig.home, 'help.md'), '# 帮助页\n\n第一节。\n');
    await hare('统筹', 'show', path.join(rig.home, 'help.md'), '--title', '帮助页草稿');
    await on.reads('section[aria-label="文档"]', /帮助页草稿\s*来自会话 统筹/);
    await on.menu('帮助页草稿', '留在这个项目里');
    await t.waitFor(async () => assert.equal(await on.page.evaluate("document.querySelector('.project-page').innerText.includes('来自会话')"), false), { timeout: 10_000 });
    await on.reads('section[aria-label="文档"]', /帮助页草稿/);

    zmx.zmx(['kill', '临时工']);
    await until(() => !rig.sessionOf('临时工'), 'the helper has ended', 20_000, rig.logSince);
    await on.press('section[aria-label="要你处理"]', '帮助页', '退回…');
    await on.type('.pp-layer textarea', '结尾太急');
    await on.reads('.pp-layer', /临时工 已经不在了/);
    await on.press('.pp-layer', null, '选会话接着改');
    await on.shot('desktop-take-over');
    await on.choose('统筹');
    await until(() => prompts('统筹').some(text => text.includes('帮助页') && text.includes('结尾太急')), 'the comment reaches the new session', 20_000, rig.logSince);
    await until(() => taskOf('帮助页').assignee?.sessionId === '统筹', 'and it has the task');
    await on.finish();
  });

  test('directories: two presses add one, any other is found by walking, it follows the files, documents of a stopped session stay', async t => {
    // A repository with seven documents, one of them in the directory the user picks
    const repo = path.join(fs.realpathSync(rig.home), '短片项目'), write = (name: string, text: string, minutes: number) => {
      const file = path.join(repo, name), at = Date.now() / 1000 - minutes * 60;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      fs.utimesSync(file, at, at);
    };
    ['README.md', 'docs/大纲.md', 'docs/分镜.md', 'docs/配乐.md', 'docs/字幕.md', 'docs/预算.md', 'docs/旧稿.md'].forEach((name, i) => write(name, `# ${name}\n\n第一版。\n`, i + 2));
    execFileSync('git', ['init', '-q', repo]);
    const notes = path.join(rig.home, 'notes');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, '想法.md'), '# 想法\n\n先拍结尾。\n');
    zmx.start('短工', [process.execPath, AGENT], { cwd: path.join(repo, 'docs'), env: rig.env({ LINE_AGENT_LOG: log('短工') }) });
    sessionOwners().setOwner('workbox', '短工', 'admin');
    await until(() => (rig.sessionOf('短工') as { phase?: string } | undefined)?.phase === 'idle', 'the session is idle', 20_000, rig.logSince);
    assignSession('admin', 'workbox', '短工', site);
    const section = 'section[aria-label="短片项目"]';
    const listed = () => pageOf(site).roots.map(root => root.path);

    const on = await open(t, false);
    await on.openPage();
    await on.press('.pp-add', null, '选目录…');
    await on.reads('.pp-layer', /这个项目的会话在用[^]*docs\n[^]*或者自己找/);
    await on.shot('desktop-directory');
    await on.choose('docs');
    // Inside a repository the whole of it is listed: the five changed last, then all
    await on.reads(section, /README\.md[^]*大纲\.md[^]*分镜\.md[^]*配乐\.md[^]*字幕\.md[^]*全部 7 篇/);
    assert.deepEqual(listed(), [repo]);
    write('docs/旧稿.md', '# 雨夜那场戏\n\n改过了。\n', 0);
    await on.reads(section, /雨夜那场戏\s*docs\/旧稿\.md[^]*README\.md[^]*大纲\.md docs\n/);   // without touching the page, by its title
    await on.shot('desktop-documents');
    await on.click(section + ' .pp-all', '全部 7 篇');
    await on.reads('.pp-layer [data-doc-list]', /预算\.md/);
    await on.shot('desktop-all-documents');
    await on.click('.pp-layer .pp-more', '');
    await on.click(section + ' .pp-child > span', '雨夜那场戏 docs/旧稿.md');
    await on.reads('.folder-doc-viewer .md-body', /改过了/);
    await on.click('.folder-doc-viewer button[aria-label="返回列表"]', null);
    await on.reads(section, /旧稿\.md/);

    // A document it opened outlives the session, and can be taken off
    await hare('短工', 'show', path.join(notes, '想法.md'), '--title', '想法草稿');
    await on.reads('section[aria-label="文档"]', /想法草稿\s*来自会话 短工/);
    zmx.zmx(['kill', '短工']);
    await until(() => !rig.sessionOf('短工'), 'the session has ended', 20_000, rig.logSince);
    await on.reads('section[aria-label="文档"]', /想法草稿\s*来自会话 短工/);
    await on.click('section[aria-label="文档"] .pp-title', '想法草稿');
    await on.reads('.folder-doc-viewer .md-body', /先拍结尾/);
    await on.click('.folder-doc-viewer button[aria-label="返回列表"]', null);
    await on.menu('想法草稿', '从这里拿掉');
    await t.waitFor(async () => assert.equal(await on.page.evaluate("document.querySelector('.project-page').innerText.includes('想法草稿')"), false), { timeout: 10_000 });
    await on.click(section + ' .pp-more', null);
    await on.click('[role=menuitem]', '从这里拿掉');
    await until(() => listed().length === 0, 'the directory is off the page');
    await on.finish();

    // Phone: walk to a directory
    const phone = await open(t, true);
    await phone.openPage();
    await phone.click('.pp-foot button', '添加');
    await phone.shot('phone-add-directory');
    await phone.press('.pp-foot', null, '选目录…');
    await phone.page.evaluate("document.querySelector('.pp-layer .pp-write input').select()");
    await phone.type('.pp-layer .pp-write input', fs.realpathSync(rig.home));
    await phone.enter();
    await phone.choose('notes');
    await phone.reads('.pp-layer', /这里没有别的目录/);
    assert.ok(await phone.page.evaluate("(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 1)(document.querySelector('.pp-path-row input'))"), 'the end of the path can be read');
    await phone.shot('phone-directory');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.press('.pp-layer', null, '把「notes」加进来');
    await until(() => listed().length === 1, 'the directory is stored');
    assert.deepEqual(listed(), [path.join(fs.realpathSync(rig.home), 'notes')]);
    await phone.click('.pp-fold > button', '文档 4');
    await phone.reads('section[aria-label="notes"]', /想法\.md/);
    await phone.shot('phone-documents');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.finish();
  });

  test('directories come by themselves: where a session works is on the page, less certain ones are offered, taken off they stay off', async t => {
    const home = fs.realpathSync(rig.home), film = path.join(home, '片场'), footage = path.join(home, '素材'), old = path.join(home, '旧稿');
    for (const [dir, name] of [[path.join(film, 'docs'), '分镜表.md'], [footage, '说明.md'], [old, '废案.md']]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name), `# ${name}\n\n第一版。\n`);
    }
    execFileSync('git', ['init', '-q', film]);
    // Started in the home directory, as almost every session is
    zmx.start('剪辑', [process.execPath, AGENT], { cwd: home, env: rig.env({ LINE_AGENT_LOG: log('剪辑') }) });
    sessionOwners().setOwner('workbox', '剪辑', 'admin');
    const conversation = (await until(() => rig.bindings()['剪辑'], 'the conversation is known', 20_000, rig.logSince)).conversationId;
    const folder = createFolder('admin', '短片')!.id, listed = () => pageOf(folder).roots.map(root => path.basename(root.path));
    assignSession('admin', 'workbox', '剪辑', folder);
    const calls = (cwd: string, count: number) => {
      for (let i = 0; i < count; i++) rig.hookFrom({ ZMX_SESSION: '剪辑', ZMX_DIR: zmx.dir }, { hook_event_name: 'PreToolUse', session_id: conversation, cwd, tool_name: 'Bash', transcript_path: '/tmp/x/.claude/projects/x.jsonl' });
    };
    const driver = (phone: boolean) => pageDriver(t, browser, { origin: rig.relay.httpBase, token, phone, folder: '短片' });
    const on = await driver(false);
    await on.openPage();
    calls(path.join(film, 'docs'), 20); calls(footage, 5); calls(old, 5); calls(home, 3);
    await on.reads('section[aria-label="片场"]', /分镜表\.md/);   // the open page is told, nothing was pressed
    assert.deepEqual(listed(), ['片场']);
    await on.reads('article[aria-label="素材"]', /素材\s*有会话在这里干过活 · workbox/);
    await on.shot('desktop-by-themselves');
    await on.click('article[aria-label="素材"] button', '挂上');
    await on.reads('section[aria-label="素材"]', /说明\.md/);
    assert.deepEqual(listed(), ['片场', '素材']);

    // A new session of the project starts there, not in the home directory of the last one
    await on.page.evaluate(`document.querySelector('[data-folder-id="${folder}"] .folder-launch').click()`);
    await on.page.waitForEl('[role=dialog] input[name=cwd]');
    assert.equal(await on.page.evaluate("document.querySelector('[role=dialog] input[name=cwd]').value"), film);
    await on.click('[role=dialog] button', '取消');

    // Taken off, it stays off: also when the daemon starts again and the session works on there
    await on.click('section[aria-label="片场"] .pp-more', null);
    await on.click('[role=menuitem]', '从这里拿掉');
    await until(() => listed().join() === '素材', 'the directory is off the page');
    await rig.stopDaemon();
    await rig.startDaemon();
    calls(film, 1);
    const reported = () => (rig.sessionOf('剪辑') as { roots?: { path: string; level: string }[] } | undefined)?.roots?.map(root => [path.basename(root.path), root.level]);
    await until(() => reported()?.length === 3, 'the counts have outlived the daemon', 20_000, rig.logSince);
    assert.deepEqual(new Map(reported() as [string, string][]), new Map([['旧稿', 'suggest'], ['片场', 'mount'], ['素材', 'suggest']]));
    assert.deepEqual(listed(), ['素材']);
    await on.finish();

    const phone = await driver(true);
    await phone.openPage();
    await phone.click('.pp-fold > button', '文档 1');
    await phone.reads('article[aria-label="旧稿"]', /有会话在这里干过活/);
    await phone.shot('phone-by-themselves');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.click('article[aria-label="旧稿"] button', '不挂');
    await until(() => pageOf(folder).refused.length === 2, 'the refusal is stored');
    await t.waitFor(async () => assert.equal(await phone.page.evaluate("!!document.querySelector('article[aria-label=\"旧稿\"]')"), false), { timeout: 10_000 });
    await phone.finish();
  });

  test('a directory with more documents than are listed: the root and the newest are there, any of them is found and opened', async t => {
    const repo = path.join(fs.realpathSync(rig.home), '资料库'), start = Date.now() / 1000;
    for (let i = 0; i < 1100; i++) {
      const file = path.join(repo, `第${Math.floor(i / 20)}章`, '素材', `记录-${i}.${i % 4 ? 'md' : 'html'}`), at = start - 60 - i * 60;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, i % 4 ? `# 第 ${i} 份记录\n\n${'拍摄当天的记录。'.repeat(40)}\n` : `<!doctype html><title>第 ${i} 份看板</title><p>看板 ${i}</p>`);
      fs.utimesSync(file, at, at);
    }
    fs.writeFileSync(path.join(repo, 'README.md'), '# 资料库\n');
    fs.utimesSync(path.join(repo, 'README.md'), start - 1e6, start - 1e6);   // the oldest of all
    execFileSync('git', ['init', '-q', repo]);
    const folder = createFolder('admin', '纪录片')!.id;
    editPage(folder, { action: 'mount', machineId: 'workbox', path: repo } as Parameters<typeof editPage>[1]);
    for (const phone of [false, true]) {
      const on = await pageDriver(t, browser, { origin: rig.relay.httpBase, token, phone, folder: '纪录片' });
      const layer = '.pp-layer [data-doc-list]', rows = () => on.page.evaluate(`document.querySelectorAll('${layer} [data-doc-path]').length`);
      const started = performance.now(), lap = (what: string) => t.diagnostic(`${phone ? 'phone' : 'desktop'}: ${what} after ${Math.round(performance.now() - started)} ms`);
      await on.openPage();
      if (phone) await on.click('.pp-fold > button', '文档 1');
      await on.reads('section[aria-label="资料库"]', /第 0 份看板[^]*第 4 份看板[^]*全部 1000 篇/);
      lap('newest');
      await on.click('section[aria-label="资料库"] .pp-all', '全部 1000 篇');
      await on.reads(layer, /资料库 README\.md/);
      lap('all');
      assert.equal(await rows(), 1000);
      await on.reads('.pp-layer', /文档超过 1000 篇，只列出了根目录的和最近改过的，一共 1000 篇/);
      assert.ok(await on.page.evaluate(`(el => el.scrollWidth <= el.clientWidth)(document.querySelector('${layer}'))`), 'nothing to scroll sideways');
      await on.shot(`${phone ? 'phone' : 'desktop'}-many-documents`);
      await on.type('.pp-layer input[type=search]', '第 997 份');
      await t.waitFor(async () => assert.equal(await rows(), 1), { timeout: 10_000 });
      lap('found');
      await on.click(`${layer} [data-doc-path]`, null);
      await on.reads('.folder-doc-viewer .md-body', /第 997 份记录/);
      lap('read');
      await on.finish();
    }
  });

  test('the project document: chosen from what is there, its status follows the file, a session writes one, another machine state is said', async t => {
    const repo = path.join(fs.realpathSync(rig.home), '纪念册'), plan = path.join(repo, 'PLAN.md'), report = path.join(repo, '看板.html');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(plan, '# 纪念册计划\n\n## 目标\n\n给外婆八十岁。\n\n## 现状\n\n照片收齐了，**排版**做到第三章。见 [样稿](docs/样稿.md)。\n\n- 甲管照片\n- 乙管文字\n\n## 决定\n\n- 用方开本\n');
    fs.writeFileSync(path.join(repo, 'README.md'), '# 纪念册\n\n第一段说明。\n');
    fs.writeFileSync(path.join(repo, 'docs/样稿.md'), '# 样稿\n\n第三章的样子。\n');
    fs.writeFileSync(report, '<!doctype html><title>进度看板</title><h1>纪念册</h1><h2>当前进度</h2><p>印刷厂已经排期。</p><h2>决定</h2><p>不用</p>');
    fs.utimesSync(plan, Date.now() / 1000 - 3600, Date.now() / 1000 - 3600);   // of two that look alike the newer one is first
    execFileSync('git', ['init', '-q', repo]);
    const folder = createFolder('admin', '外婆')!.id, block = 'section[aria-label="现状"]', body = `${block} .pp-status-text`;
    editPage(folder, { action: 'mount', machineId: 'workbox', path: repo });
    zmx.start('排版', [process.execPath, AGENT], { cwd: repo, env: rig.env({ LINE_AGENT_LOG: log('排版') }) });
    sessionOwners().setOwner('workbox', '排版', 'admin');
    await until(() => (rig.sessionOf('排版') as { phase?: string } | undefined)?.phase === 'idle', 'the session is idle', 20_000, rig.logSince);
    assignSession('admin', 'workbox', '排版', folder);
    const driver = (phone: boolean) => pageDriver(t, browser, { origin: rig.relay.httpBase, token, phone, folder: '外婆' });

    const on = await driver(false);
    await on.openPage();
    await on.reads('section[aria-label="项目文档"]', /还没有项目文档/);
    await on.shot('desktop-no-main');
    await on.click('button', '选一份…');
    await on.reads('.pp-layer', /现成的\s*进度看板 看板\.html[^]*纪念册计划 PLAN\.md[^]*纪念册 README\.md[^]*从 纪念册 里选/);
    await on.shot('desktop-pick-main');
    await on.click('.pp-layer .pp-child > span', '纪念册计划 PLAN.md');
    await on.reads(body, /照片收齐了，排版做到第三章[^]*甲管照片/);
    assert.deepEqual(pageOf(folder).main, { machineId: 'workbox', path: plan, name: 'PLAN.md' });
    assert.doesNotMatch(await on.page.evaluate(`document.querySelector('${body}').innerText`), /外婆八十岁|方开本/);
    await on.shot('desktop-status');

    // Its height is the same whatever it says: nothing below it moves while it is read or changed
    const height = () => on.page.evaluate(`document.querySelector('${body}').offsetHeight`), before = await height();
    fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace(/照片收齐了[^]*乙管文字/, '全部印完了。'));
    await on.reads(body, /^全部印完了。$/);
    assert.equal(await height(), before);
    fs.writeFileSync(plan, '# 纪念册计划\n\n见 [样稿](docs/样稿.md)。\n');
    await on.reads(block, /里面没有「现状」一节，这是开头几行[^]*见 样稿/);
    await on.click(`${body} a`, '样稿');
    await on.reads('.folder-doc-viewer .md-body', /第三章的样子/);

    // From the document being read: this one instead, and the page is back
    await on.click('.folder-document-more', null);
    await on.click('.folder-document-options button', '设为项目文档');
    await on.reads(body, /第三章的样子/);

    // An HTML file from the whole list: its text only
    await on.click(`${block} .pp-more`, null);
    await on.click('[role=menuitem]', '换一份…');
    await on.click('.pp-layer .pp-child > span', '从 纪念册 里选');
    await on.click(`.pp-layer [data-doc-path="看板.html"]`, null);
    await on.reads(body, /^印刷厂已经排期。$/);
    await on.shot('desktop-status-html');
    await on.click(`${block} button`, '看全文');
    await on.click('.folder-doc-viewer button[aria-label="返回列表"]', null);

    fs.rmSync(report);
    await on.reads(block, /看板\.html[^]*文件不存在[^]*印刷厂已经排期/);

    // A session keeps it current: what it is told can be read and changed first
    await on.click(`${block} .pp-more`, null);
    await on.click('[role=menuitem]', '让会话更新现状…');
    assert.match(await on.page.evaluate("document.querySelector('.pp-layer textarea').value"), new RegExp(`${report}（在 workbox 上）里的「现状」一节`));
    await on.shot('desktop-ask-update');
    await on.page.evaluate("document.querySelector('.pp-layer textarea').select()");
    await on.type('.pp-layer textarea', '把现状改成今天的');
    await on.choose('排版');
    await until(() => prompts('排版').some(text => text.includes('把现状改成今天的')), 'the message is in the terminal', 20_000, rig.logSince);
    await t.waitFor(async () => assert.equal(await on.page.evaluate("!!document.querySelector('.pp-layer')"), false), { timeout: 10_000 });
    await on.click(`${block} .pp-more`, null);
    await on.click('[role=menuitem]', '不用项目文档');
    await on.reads('section[aria-label="项目文档"]', /还没有项目文档/);
    await on.finish();

    // Phone: a new one, which shows as soon as the session has written it
    const phone = await driver(true);
    await phone.openPage();
    await phone.click('button', '选一份…');
    await phone.reads('.pp-layer', /让会话在 纪念册 里写一份/);
    await phone.shot('phone-pick-main');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.click('.pp-layer .pp-child > span', '让会话在 纪念册 里写一份');
    await phone.page.waitForEl('.pp-layer textarea');
    assert.equal(await phone.page.evaluate("document.activeElement.matches('textarea')"), false, 'the keyboard stays down');
    await phone.shot('phone-ask-write');
    await phone.choose('排版');
    const written = path.join(repo, 'PROJECT.md');
    await until(() => prompts('排版').some(text => text.includes(written)), 'the request is in the terminal', 20_000, rig.logSince);
    await phone.reads(block, /PROJECT\.md[^]*文件不存在/);
    fs.writeFileSync(written, '# 纪念册\n\n## 现状\n\n刚开始排版。\n');
    await phone.reads(body, /刚开始排版/);
    await phone.shot('phone-status');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await rig.stopDaemon();
    await phone.reads(block, /workbox 没连上，暂时读不到[^]*刚开始排版/);
    await phone.finish();
    await rig.startDaemon();
  });

  test('a Feishu document as the project document: read by the relay, its state on the page and in the answer to a session', async t => {
    const { FeishuSync } = await import('../packages/server/feishu-sync.mts'), { FeishuStore } = await import('../packages/server/feishu-store.mts'), auth = await import('../packages/server/auth.js');
    const store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens')), relay = rig.relay.relay as unknown as { feishu: InstanceType<typeof FeishuSync> | null };
    const feishu = new FeishuSync(relay as never, store, { appId: 'example', appSecret: 'example', domain: 'feishu' }), url = 'https://example.feishu.cn/docx/Plan', later = Date.now() + 7_200_000;
    t.after(() => { feishu.close(); relay.feishu = null; });
    relay.feishu = feishu;
    // What Feishu would answer: the version, and the text when that is new
    let text = { id: 'Plan', title: '改版方案', revision: 1, markdown: '## 一、目标\n\n好看。\n\n## 二、**现状**\n\n@… 在画首页，**定价页**等文案。\n\n## 三、决定\n\n不用弹窗\n' };
    void (async () => { for (;;) { const asked = await feishu.documents.next(); if (asked.kind === 'text') asked.accept(asked.known?.revision === text.revision ? null : text); } })();
    const folder = createFolder('admin', '改版')!.id, block = 'section[aria-label="现状"]', body = `${block} .pp-status-text`;
    assert.equal((await rig.relay.request('POST', `/api/project-folders/${folder}/items`, { token, body: { collection: 'documents', action: 'add', url, name: '方案' } })).status, 200);
    const driver = (phone: boolean) => pageDriver(t, browser, { origin: rig.relay.httpBase, token, phone, folder: '改版' });
    const on = await driver(false);
    await on.openPage();
    await on.click('section[aria-label="文档"] .pp-more', null);
    await on.click('[role=menuitem]', '设为项目文档');
    await on.reads(block, /方案[^]*飞书授权失效/);
    store.connect('admin', { access: 'a', refresh: 'r', expiresAt: later, refreshExpiresAt: later });
    await on.finish();

    const phone = await driver(true);
    await phone.openPage();
    await phone.reads(body, /^@… 在画首页，定价页等文案。$/);
    await phone.reads(block, /改版方案/);
    await phone.shot('phone-status-feishu');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.click(`${block} .pp-more`, null);
    await phone.click('.hare-sheet-up button', '让会话更新现状…');
    assert.match(await phone.page.evaluate("document.querySelector('.pp-layer textarea').value"), /example\.feishu\.cn\/docx\/Plan[^]*改不了的话/);
    await phone.finish();
    assert.deepEqual(pageOf(folder).main, { url, name: '方案' });
  });

  test('work from a document: the session is told which, the rows say so, and a press leads back to it', async t => {
    const plan = path.join(fs.realpathSync(rig.home), '拍摄方案.md');
    fs.writeFileSync(plan, '# 拍摄方案\n\n' + '先拍结尾，再拍开头。\n\n'.repeat(60));
    assert.equal((await edit({ collection: 'documents', action: 'add', kind: 'local', machineId: 'workbox', path: plan, name: '拍摄方案.md' })).status, 200);
    zmx.start('摄影', [process.execPath, AGENT], { cwd: rig.home, env: rig.env({ LINE_AGENT_LOG: log('摄影') }) });
    sessionOwners().setOwner('workbox', '摄影', 'admin');
    await until(() => (rig.sessionOf('摄影') as { phase?: string } | undefined)?.phase === 'idle', 'the session is idle', 20_000, rig.logSince);
    assignSession('admin', 'workbox', '摄影', site);
    const documents = 'section[aria-label="文档"]', shown = '.folder-doc-viewer .md-body';
    const on = await open(t, false);
    await on.openPage();
    // From the document being read. Changing one's mind leads back to the same place in it
    await on.click(`${documents} .pp-title`, '拍摄方案.md');
    await on.reads(shown, /先拍结尾/);
    const place = "document.querySelector('.folder-doc-viewer [data-doc-scroll]').scrollTop";
    await on.page.evaluate(`${place} = 300`);
    await on.click('.folder-document-more', null);
    await on.click('.folder-document-options button', '按这份做…');
    await on.reads('.pp-layer', /按「拍摄方案\.md」做[^]*交给谁/);
    await on.shot('desktop-work-from');
    await on.click('.pp-layer .pp-more', '');
    await on.reads(shown, /先拍结尾/);
    assert.equal(await on.page.evaluate(place), 300);
    await on.click('.folder-document-more', null);
    await on.click('.folder-document-options button', '按这份做…');
    await on.page.waitForEl('.pp-layer textarea');
    await on.page.evaluate("document.querySelector('.pp-layer textarea').select()");
    await on.type('.pp-layer textarea', '只拍结尾那场');
    await on.choose('摄影');
    // The page is back, with the new work in it
    await on.reads('.project-page', /只拍结尾那场/);
    const task = taskOf('只拍结尾那场') as StoredTask & { doc: object };
    assert.deepEqual([task.doc, task.folderId], [{ machineId: 'workbox', path: plan, name: '拍摄方案.md' }, site]);
    await until(() => prompts('摄影').some(text => text.includes(`依据的文档：${plan}`)), 'the document is named in the terminal', 20_000, rig.logSince);
    await on.reads(documents, /拍摄方案\.md\s*摄影 在按它做/);
    await on.shot('desktop-worked-from');
    await on.click('.pp-row .pp-said', '依据 拍摄方案.md');
    await on.reads(shown, /先拍结尾/);
    await on.click('.folder-doc-viewer button[aria-label="返回列表"]', null);
    await hare('摄影', 'task', 'review', task.id, '-m', '拍完了');
    await on.press('section[aria-label="要你处理"]', '只拍结尾那场', '通过');
    await on.reads(documents, /拍摄方案\.md\s*1 件做完/);
    await on.finish();

    // Phone: from the menu of its row
    const phone = await open(t, true);
    await phone.openPage();
    await phone.page.clickEl('.pp-fold[aria-label^="文档"] > button');
    await phone.menu('拍摄方案.md', '按这份做…');
    await phone.reads('.pp-layer', /交给谁/);
    assert.equal(await phone.page.evaluate("document.activeElement.matches('textarea')"), false, 'the keyboard stays down');
    await phone.shot('phone-work-from');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.choose('摄影');
    await phone.rowReads('按「拍摄方案.md」做', /摄影/);
    await phone.shot('phone-worked-from');
    assert.deepEqual(await phone.small(), [], 'every button can be hit with a finger');
    await phone.finish();
  });
});
