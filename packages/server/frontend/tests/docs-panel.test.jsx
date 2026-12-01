// 项目文档面板（src/docs/ProjectDocsPanel.jsx）的端到端：真组件 + 真 WebSocket + 真 relay + 真 daemon + 真实临时 git 仓库
//（见 support/real-docs-backend.js，没有任何一端是扮演的）。
// 覆盖：清单分组与置顶、git 标记、过滤、点开文档、文档间链接在面板里打开并能退回、图片经开发机读回、
// HTML 文档与没加载的资源提示、把路径给 agent（真敲进 tmux 会话、没有回车）、文档与清单的自动刷新。
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { createRoot } from 'react-dom/client';
import ProjectDocsPanel from '../src/docs/ProjectDocsPanel.jsx';
import MarkdownPreview from '../src/MarkdownPreview.jsx';
import MobileDocsSheet from '../src/mobile/MobileDocs.jsx';
import { createDocClient } from '../src/docs/doc-client.js';
import { insertPathIntoSession } from '../src/docs/insert-path.js';
import { ThemeContext, DARK } from '../src/theme.js';
import { FeishuEnabled } from '../src/feishu';
import { startDocsBackend, backendPrerequisite, waitFor, sleep } from './support/real-docs-backend.js';
import { PNG_BYTES } from './support/project-files.js';

// 状态更新来自真网络上的回执，不在 act 里：关掉 act 检查，靠轮询等界面到位
globalThis.IS_REACT_ACT_ENVIRONMENT = false;

const MACHINE = 'docs-fe';
const SESSION = 'docs-sess';
const skip = backendPrerequisite();

let backend;
let ws;
let client;
let host;
let root;
let panelProps;

beforeAll(async () => {
  if (skip) return;
  backend = await startDocsBackend({ machineId: MACHINE });
  const { write, git } = backend;
  write('README.md', '---\ntitle: 示例项目\n---\n# 示例项目\n\n见 [设计](docs/design.md#数据流) 与 [周报](docs/report.html)。\n\n```js\nconst answer = 42;\n```\n');
  write('CLAUDE.md', '# 规矩\n\n先读 README。\n');
  write('notes.md', '# 随手记\n');
  write('docs/design.md', '# 设计\n\n![架构图](img/arch.png)\n\n## 数据流\n\n浏览器 → relay → 开发机\n\n回到 [首页](../README.md)\n');
  write('docs/img/arch.png', PNG_BYTES);
  write('docs/report.html', '<!doctype html><link rel="stylesheet" href="report.css"><h1>周报</h1><img src="img/arch.png"><img src="../../outside.png"><a href="design.md">设计</a>');
  write('docs/report.css', 'h1 { color: teal; }\n');
  write('spec/login.md', '# 登录\n');
  write('.claude/commands/ship.md', '# 发版\n');
  write('src/main.js', '1\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  fs.appendFileSync(path.join(backend.repo, 'CLAUDE.md'), '\nagent 加了一条\n');
  write('docs/plan.md', '# 新计划\n');
  fs.writeFileSync(path.join(backend.tmp, 'outside.png'), PNG_BYTES);

  // 一个真的 tmux 会话（里面跑 cat）：「把路径给 agent」要真的敲进它的输入
  const made = backend.iso.tmux(['new-session', '-d', '-s', SESSION, '-c', backend.repo, '-x', '200', '-y', '40', 'cat']);
  expect(made.status).toBe(0);
}, 60000);

afterAll(async () => {
  await backend?.close();
});

beforeEach(async () => {
  if (skip) return;
  localStorage.clear();
  ws = await backend.openBrowser();
  client = createDocClient(ws);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  panelProps = {
    client, machineId: MACHINE, cwd: path.join(backend.repo, 'src'), visible: true, wide: false, expanded: false,
    onToggleExpand: () => {}, onClose: () => {},
  };
});

afterEach(() => {
  if (skip) return;
  root.unmount();
  host.remove();
  ws.close();
});

function mount(extra = {}) {
  root.render(
    <ThemeContext.Provider value={DARK}>
      <ProjectDocsPanel {...panelProps} {...extra} />
    </ThemeContext.Provider>,
  );
}

const listRows = () => Array.from(host.querySelectorAll('[data-doc-list] [data-doc-path]'));
const row = (rel) => host.querySelector(`[data-doc-list] [data-doc-path="${rel}"]`);
const viewerPath = () => host.querySelector('[data-doc-viewer]')?.getAttribute('data-doc-viewer');
const body = () => host.querySelector('.md-body');
const button = (text) => Array.from(host.querySelectorAll('button')).find(b => b.textContent.trim() === text);
/** 文档标题栏的「回到上一篇」（图标按钮，按 aria-label 找） */
const backButton = () => host.querySelector('button[aria-label="回到上一篇"]');
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const abs = (rel) => path.join(backend.repo, rel);

/** 挂上面板，等清单出来、第一篇（README）渲染完。 */
async function open(extra) {
  mount(extra);
  await waitFor(() => listRows().length > 0, '文档清单');
  await waitFor(() => body()?.querySelector('h1'), '第一篇文档渲染出来');
}

describe('文档清单', { skip }, () => {
  test('同一路径的缓存重验和首次读取可同时在途，各自按请求号返回', async () => {
    const file = abs('notes.md');
    const knownMtime = Math.round(fs.statSync(file).mtimeMs);
    const replies = [];
    const machine = backend.relay.machines.get(MACHINE).ws;
    const observe = raw => replies.push(JSON.parse(raw.toString()).type);
    machine.on('message', observe);
    ws.pause();
    const reads = Promise.all([client.readFile(MACHINE, file, { knownMtime }), client.readFile(MACHINE, file)]);
    await Promise.resolve();
    const endOfBatch = client.listDocs(MACHINE, backend.repo);
    let beforeResume;
    try {
      await waitFor(() => replies.includes('project_docs'), '开发机处理同批请求');
      beforeResume = replies.filter(type => type === 'file_content').length;
    } finally {
      machine.off('message', observe);
      ws.resume();
    }
    const [cached, fresh] = await reads;
    await endOfBatch;
    expect(beforeResume).toBe(2);
    expect(cached.unchanged).toBe(true);
    expect(fresh.content).toBe('# 随手记\n');
    expect(cached.requestId).toEqual(expect.any(String));
    expect(fresh.requestId).not.toBe(cached.requestId);
  });

  test('从会话所在的子目录出发，列出项目根的文档：核心 / docs/ / 其它目录分组，置顶的几篇在最前', async () => {
    await open();
    const groups = Array.from(host.querySelectorAll('[data-doc-group]')).map(g => [
      g.getAttribute('data-doc-group'), g.firstChild.textContent,
      Array.from(g.querySelectorAll('[data-doc-path]')).map(r => r.getAttribute('data-doc-path')),
    ]);
    expect(groups).toEqual([
      ['core', '核心 · 3', ['README.md', 'CLAUDE.md', 'notes.md']],
      ['docs', 'docs/ · 3', ['docs/design.md', 'docs/plan.md', 'docs/report.html']],
      ['spec', 'spec/ · 1', ['spec/login.md']],
      ['.claude', '.claude/ · 1', ['.claude/commands/ship.md']],
    ]);
    // 目录组里显示去掉目录名的路径
    expect(row('docs/design.md').firstChild.textContent).toBe('design.md');
    expect(row('.claude/commands/ship.md').firstChild.textContent).toBe('commands/ship.md');
    expect(host.textContent).toContain('项目文档');
    expect(host.textContent).toContain('repo');
  });

  test('git 标记：改过没提交的、新写的各有标记，干净的不标；HTML 文档有类型标记；带修改时间', async () => {
    await open();
    const gitMark = (rel) => row(rel).querySelector('[data-doc-git]');
    expect(gitMark('CLAUDE.md').textContent).toBe('改过未提交');
    expect(gitMark('CLAUDE.md').getAttribute('data-doc-git')).toBe('modified');
    expect(gitMark('docs/plan.md').textContent).toBe('新文件');
    expect(gitMark('README.md')).toBeNull();
    expect(gitMark('docs/design.md')).toBeNull();
    expect(row('docs/report.html').querySelector('[data-doc-kind="html"]').textContent).toBe('HTML');
    expect(row('docs/design.md').querySelector('[data-doc-kind]')).toBeNull();
    expect(row('README.md').textContent).toContain('刚刚');
  });

  test('过滤框按路径筛；没有匹配时说明', async () => {
    await open();
    const input = host.querySelector('input[aria-label="过滤文档"]');
    const type = (value) => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    type('DESIGN');
    await waitFor(() => listRows().length === 1, '过滤生效');
    expect(listRows()[0].getAttribute('data-doc-path')).toBe('docs/design.md');
    type('没有这个');
    await waitFor(() => listRows().length === 0, '过滤到空');
    expect(host.textContent).toContain('没有匹配「没有这个」的文档');
    type('');
    await waitFor(() => listRows().length === 8, '清空过滤');
  });

  test('清单可以收起，收起状态按浏览器记住', async () => {
    await open();
    // 清单按钮：展开时 aria-pressed=true、向下的箭头；收起后 aria-pressed=false、向右的箭头
    expect(button('清单').getAttribute('aria-pressed')).toBe('true');
    expect(button('清单').querySelector('[data-icon="chevron-down"]')).toBeTruthy();
    click(button('清单'));
    await waitFor(() => !host.querySelector('[data-doc-list]'), '清单收起');
    expect(localStorage.getItem('hare-docs-list-collapsed')).toBe('1');
    expect(viewerPath()).toBe(abs('README.md'));   // 文档还在
    root.unmount();
    root = createRoot(host);
    mount();
    await waitFor(() => body()?.querySelector('h1'), '重新打开后文档出来');
    expect(host.querySelector('[data-doc-list]')).toBeNull();
    expect(button('清单').getAttribute('aria-pressed')).toBe('false');
    expect(button('清单').querySelector('[data-icon="chevron-right"]')).toBeTruthy();
  });

  test('不在任何项目里的目录：给出没有文档的说明；目录不存在：给出读取失败的原因', async () => {
    const empty = path.join(backend.tmp, 'empty-dir');
    fs.mkdirSync(empty, { recursive: true });
    mount({ cwd: empty });
    await waitFor(() => host.textContent.includes('没有找到核心文档'), '空项目的说明');
    root.unmount();
    root = createRoot(host);
    mount({ cwd: path.join(backend.tmp, 'no-such-dir') });
    await waitFor(() => host.querySelector('[role="alert"]')?.textContent.includes('文档清单读取失败'), '读取失败的说明');
    expect(host.querySelector('[role="alert"]').textContent).toContain('ENOENT');
    root.unmount();
    root = createRoot(host);
    mount({ cwd: '' });
    await waitFor(() => host.textContent.includes('这个会话没有工作目录信息'), '没有目录的说明');
  });
});

describe('看文档', { skip }, () => {
  test('默认打开第一篇（README）：frontmatter 成块、代码高亮、清单里高亮当前这篇', async () => {
    await open();
    expect(viewerPath()).toBe(abs('README.md'));
    expect(body().querySelector('h1').textContent).toBe('示例项目');
    expect(body().querySelector('.md-frontmatter dd').textContent).toBe('示例项目');
    expect(body().querySelector('pre code .hljs-keyword').textContent).toBe('const');
    expect(row('README.md').getAttribute('aria-current')).toBe('true');
    expect(row('CLAUDE.md').hasAttribute('aria-current')).toBe(false);
    // 标题栏显示相对项目根的路径
    expect(host.querySelector('[data-doc-viewer] [title]').textContent).toBe('README.md');
  });

  test('点清单换文档；文档里的图片经开发机读回来', async () => {
    await open();
    click(row('docs/design.md'));
    await waitFor(() => viewerPath() === abs('docs/design.md') && body()?.querySelector('h1')?.textContent === '设计', '切到设计文档');
    const img = await waitFor(() => body().querySelector('img'), '图片加载出来');
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(img.getAttribute('alt')).toBe('架构图');
    expect(row('docs/design.md').getAttribute('aria-current')).toBe('true');
  });

  test('文档里指向别的文档的链接在面板里打开，能一步步退回；回到第一篇后没有返回按钮', async () => {
    await open();
    expect(backButton()).toBeNull();
    const link = Array.from(body().querySelectorAll('a')).find(a => a.textContent === '设计');
    click(link);
    await waitFor(() => viewerPath() === abs('docs/design.md') && body()?.querySelector('h2'), '链接在面板里打开');
    expect(body().querySelector('h2').id).toBe('doc-数据流');
    // 再从设计文档点回首页
    click(Array.from(body().querySelectorAll('a')).find(a => a.textContent === '首页'));
    await waitFor(() => viewerPath() === abs('README.md') && body()?.querySelector('h1')?.textContent === '示例项目', '回到首页');
    click(backButton());
    await waitFor(() => viewerPath() === abs('docs/design.md'), '退回设计文档');
    click(backButton());
    await waitFor(() => viewerPath() === abs('README.md'), '退回 README');
    await waitFor(() => backButton() === null, '第一篇没有返回按钮');
  });

  test('目录：列出标题，开关状态按浏览器记住', async () => {
    await open();
    click(row('docs/design.md'));
    await waitFor(() => viewerPath() === abs('docs/design.md') && button('目录'), '目录按钮出现');
    expect(host.querySelector('nav[aria-label="文档目录"]')).toBeNull();
    click(button('目录'));
    const nav = await waitFor(() => host.querySelector('nav[aria-label="文档目录"]'), '目录展开');
    expect(Array.from(nav.querySelectorAll('button')).map(b => b.textContent)).toEqual(['设计', '数据流']);
    expect(localStorage.getItem('hare-docs-toc-open')).toBe('1');
    click(Array.from(nav.querySelectorAll('button'))[1]);   // 点目录项不报错、目录还在
    expect(host.querySelector('nav[aria-label="文档目录"]')).toBeTruthy();
  });

  test('HTML 文档进沙箱 iframe；项目里的样式和图片内联进去，根外的资源不加载并在面板上说明', async () => {
    await open();
    click(row('docs/report.html'));
    const frame = await waitFor(() => host.querySelector('iframe'), 'iframe 出现');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    const srcdoc = frame.getAttribute('srcdoc');
    expect(srcdoc).toContain(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(srcdoc).toContain(`data:text/css;charset=utf-8;base64,${Buffer.from('h1 { color: teal; }\n').toString('base64')}`);
    expect(srcdoc).toContain('<h1>周报</h1>');
    const notice = await waitFor(() => Array.from(host.querySelectorAll('[role="alert"]')).find(n => n.textContent.includes('没有加载')), '没加载的提示');
    expect(notice.textContent).toContain('页面引用的 1 个资源没有加载');
    click(notice.querySelector('button'));
    await waitFor(() => notice.querySelector('li'), '展开明细');
    expect(notice.querySelector('li').textContent).toBe('../../outside.png —— 不在项目目录内');
    // HTML 文档没有 markdown 的标题目录
    expect(button('目录')).toBeUndefined();
    // 换回 markdown 文档，提示跟着消失
    click(row('README.md'));
    await waitFor(() => viewerPath() === abs('README.md') && body()?.querySelector('h1'), '回到 README');
    expect(Array.from(host.querySelectorAll('[role="alert"]')).some(n => n.textContent.includes('没有加载'))).toBe(false);
  });

  test('读不了的文档在原位置给出原因', async () => {
    await open();
    const big = backend.write('docs/huge.md', 'x'.repeat(2049 * 1024));
    try {
      // 清单 10 秒才刷新一次，这里直接从 README 里的链接进不去，所以借过滤后的清单不合适 —— 用文档间链接：先写一篇指向它的
      backend.write('docs/index.md', '# 索引\n\n[大文档](huge.md)\n');
      click(row('docs/design.md'));
      await waitFor(() => viewerPath() === abs('docs/design.md'), '切到设计');
      // 清单里还没有 index.md：等清单自动刷新出来
      await waitFor(() => row('docs/index.md'), '清单刷新出新文档', 15000);
      click(row('docs/index.md'));
      await waitFor(() => Array.from(body()?.querySelectorAll('a') || []).some(a => a.textContent === '大文档'), '索引文档渲染');
      click(Array.from(body().querySelectorAll('a')).find(a => a.textContent === '大文档'));
      const alert = await waitFor(() => Array.from(host.querySelectorAll('[role="alert"]')).find(n => n.textContent.includes('文件读取失败')), '读取失败的说明');
      expect(alert.textContent).toBe('文件读取失败：文件太大（2049KB，上限 2048KB）');
    } finally {
      fs.rmSync(big);
      fs.rmSync(abs('docs/index.md'));
    }
  }, 30000);
});

describe('文档驱动的动作', { skip }, () => {
  test('「把路径给 agent」：带引号的路径真的进了会话的终端输入，而且没有回车', async () => {
    const send = (payload) => { ws.send(JSON.stringify(payload)); return true; };
    const session = { machineId: MACHINE, sessionId: SESSION };
    // 先像终端面板那样把会话的 PTY 开起来（管理员可以打开无主会话）
    send({ type: 'open_terminal', ...session, cols: 160, rows: 40 });
    await sleep(500);
    backend.write('docs/设计 说明.md', '# 带空格的名字\n');
    try {
      const inserted = [];
      await open({ onInsertPath: (p) => { inserted.push(p); return insertPathIntoSession(send, session, p); } });
      await waitFor(() => row('docs/设计 说明.md'), '清单里有带空格的文档', 15000);
      click(row('docs/设计 说明.md'));
      await waitFor(() => viewerPath() === abs('docs/设计 说明.md') && body()?.querySelector('h1'), '打开带空格的文档');
      click(button('把路径给 agent'));
      const quoted = `'${abs('docs/设计 说明.md')}'`;
      const pane = await waitFor(() => {
        const text = backend.iso.capture(`=${SESSION}:`);
        return text.includes(quoted) ? text : null;
      }, '路径出现在 tmux 窗格里');
      expect(inserted).toEqual([abs('docs/设计 说明.md')]);
      // cat 会把收到的每一行再打印一遍：路径只出现一次，说明没有回车，还停在输入行上
      await sleep(300);
      expect(backend.iso.capture(`=${SESSION}:`).split(quoted).length - 1).toBe(1);
      expect(pane.split(quoted).length - 1).toBe(1);
      await waitFor(() => host.textContent.includes('路径已放进终端输入，还没有回车'), '面板上的提示');
    } finally {
      fs.rmSync(abs('docs/设计 说明.md'));
      send({ type: 'close_terminal', ...session });
    }
  }, 40000);

  test('没给会话（不能插入）时没有「把路径给 agent」按钮；「复制路径」始终有', async () => {
    await open();
    expect(button('把路径给 agent')).toBeUndefined();
    expect(button('复制路径')).toBeTruthy();
    expect(button('复制路径').getAttribute('title')).toBe(abs('README.md'));
  });

  test('标题栏的「展开 / 并排」「关闭」交给外层处理', async () => {
    const calls = [];
    await open({ onToggleExpand: () => calls.push('expand'), onClose: () => calls.push('close') });
    click(button('展开'));
    click(host.querySelector('button[aria-label="关闭文档面板"]'));
    expect(calls).toEqual(['expand', 'close']);
    root.unmount();
    root = createRoot(host);
    mount({ expanded: true, wide: true });
    await waitFor(() => button('并排'), '展开状态下按钮变成「并排」');
  });
});

describe('自动刷新', { skip }, () => {
  test('agent 改了正在看的文档：几秒内换成新内容，出现「已更新」，滚动位置不动', async () => {
    const file = backend.write('docs/live.md', `# 第一版\n\n${'一段正文。\n\n'.repeat(60)}`);
    try {
      await open();
      await waitFor(() => row('docs/live.md'), '清单里有 live.md', 15000);
      click(row('docs/live.md'));
      await waitFor(() => body()?.querySelector('h1')?.textContent === '第一版', '打开 live.md');
      const scroller = host.querySelector('[data-doc-scroll]');
      scroller.scrollTop = 321;
      expect(host.querySelector('[role="status"]')).toBeNull();

      // 等过一轮「没变」的检查：内容、滚动位置都原样
      await sleep(3500);
      expect(body().querySelector('h1').textContent).toBe('第一版');
      expect(host.textContent).not.toContain('已更新');

      fs.writeFileSync(file, `# 第二版\n\n${'一段正文。\n\n'.repeat(60)}\n\n## agent 新加的一节\n`);
      await waitFor(() => body().querySelector('h1').textContent === '第二版', '自动换成新内容', 8000);
      expect(body().querySelector('h2').textContent).toBe('agent 新加的一节');
      expect(Array.from(host.querySelectorAll('[role="status"]')).map(n => n.textContent)).toContain('已更新');
      expect(host.querySelector('[data-doc-scroll]')).toBe(scroller);   // 还是同一个滚动容器，没有重建
      expect(scroller.scrollTop).toBe(321);
    } finally {
      fs.rmSync(file);
    }
  }, 40000);

  test('图片换了而正文没变：不会自动发现，点「刷新」重读图片', async () => {
    const GIF = Buffer.from('R0lGODlhAQABAAAAACw=', 'base64');
    const png = backend.write('docs/tmp-fig.png', PNG_BYTES);
    const file = backend.write('docs/fig.md', '# 图\n\n![图](tmp-fig.png)\n');
    try {
      await open();
      await waitFor(() => row('docs/fig.md'), '清单里有 fig.md', 15000);
      click(row('docs/fig.md'));
      const img = await waitFor(() => body()?.querySelector('img'), '图片出来');
      const first = img.getAttribute('src');
      fs.writeFileSync(png, Buffer.concat([PNG_BYTES, GIF]));   // agent 重新生成了这张图（内容变了）
      await sleep(3500);
      expect(body().querySelector('img').getAttribute('src')).toBe(first);
      click(button('刷新'));
      await waitFor(() => body().querySelector('img').getAttribute('src') !== first, '刷新后图片换成新的');
      expect(body().querySelector('img').getAttribute('src')).toBe(`data:image/png;base64,${Buffer.concat([PNG_BYTES, GIF]).toString('base64')}`);
      // 换图的过程中旧图一直在，没有闪成「加载中」
      expect(host.textContent).not.toContain('图片加载中');
    } finally {
      fs.rmSync(file);
      fs.rmSync(png);
    }
  }, 40000);

  test('清单跟着变：agent 新写的文档出现并标「新文件」，提交之后标记消失', async () => {
    await open();
    expect(row('docs/fresh.md')).toBeNull();
    const file = backend.write('docs/fresh.md', '# 新写的\n');
    try {
      const fresh = await waitFor(() => row('docs/fresh.md'), '新文档出现在清单里', 15000);
      expect(fresh.querySelector('[data-doc-git]').textContent).toBe('新文件');
      backend.git('add', 'docs/fresh.md');
      backend.git('commit', '-q', '-m', 'add fresh');
      await waitFor(() => !row('docs/fresh.md').querySelector('[data-doc-git]'), '提交后标记消失', 15000);
      // 收尾只动这一个文件：别的用例还要看 CLAUDE.md「改过未提交」的状态，不能顺手把它也提交了
      backend.git('rm', '-q', 'docs/fresh.md');
      backend.git('commit', '-q', '-m', 'remove fresh');
    } finally {
      fs.rmSync(file, { force: true });
    }
  }, 45000);

  test('面板看不见时不再去问开发机', async () => {
    await open();
    const sent = [];
    const origSend = ws.send.bind(ws);
    ws.send = (raw) => { sent.push(JSON.parse(raw).type); origSend(raw); };
    mount({ visible: false });
    await sleep(4000);
    expect(sent).toEqual([]);
    mount({ visible: true });
    await waitFor(() => sent.includes('list_project_docs') && sent.includes('read_file'), '重新露出来后恢复', 8000);
  }, 20000);
});

describe('「目录」Tab 的预览（没有会话，只有一个文件路径）', { skip }, () => {
  const mountPreview = (props) => root.render(
    <ThemeContext.Provider value={DARK}>
      <MarkdownPreview client={client} machineId={MACHINE} visible onClose={() => {}} {...props} />
    </ThemeContext.Provider>,
  );

  test('overlapping poll and full reads from two tabs return their own file contents', async () => {
    const file = abs('README.md');
    const initial = await client.readFile(MACHINE, file);
    const otherSocket = await backend.openBrowser();
    const other = createDocClient(otherSocket);
    try {
      const [poll, opened, sameTab] = await Promise.all([
        client.readFile(MACHINE, file, { knownMtime: initial.mtime }),
        other.readFile(MACHINE, file),
        client.readFile(MACHINE, file),
      ]);
      expect(poll.unchanged).toBe(true);
      expect(opened.content).toBe(initial.content);
      expect(sameTab.content).toBe(initial.content);
    } finally { otherSocket.close(); }
  });

  test('closing a tab drops its outstanding reads while another tab gets its own full reply', async () => {
    const file = abs('README.md');
    const initial = await client.readFile(MACHINE, file);
    const leaving = await backend.openBrowser();
    const machine = backend.relay.machines.get(MACHINE);
    const pending = () => [...backend.relay._pendingReplies.values()];
    machine.ws.pause();
    try {
      for (const requestId of ['poll', 'next']) leaving.send(JSON.stringify({
        type: 'read_file', machineId: MACHINE, path: file, requestId, knownMtime: initial.mtime,
      }));
      await waitFor(() => pending().filter(r => ['poll', 'next'].includes(r.browserRequestId)).length === 2, 'outstanding reads');
      const next = client.readFile(MACHINE, file);
      leaving.close();
      await waitFor(() => pending().every(r => !['poll', 'next'].includes(r.browserRequestId)), 'disconnected tab removed');
      machine.ws.resume();
      expect((await next).content).toBe(initial.content);
    } finally {
      machine.ws.resume();
      leaving.close();
    }
  });

  test('selecting the same directory entry after following a link reopens it and retains Back', async () => {
    const path = abs('README.md');
    mountPreview({ path, selectionSeq: 1 });
    await waitFor(() => body()?.querySelector('a'), 'entry');
    click(body().querySelector('a'));
    await waitFor(() => body()?.querySelector('h2'), 'linked design');
    mountPreview({ path, selectionSeq: 2 });
    await waitFor(() => body()?.querySelector('h1')?.textContent === '示例项目', 'selected entry', 1500);
    click(backButton());
    await waitFor(() => body()?.querySelector('h2'), 'back to design');
  });

  test('switching machines at the same path clears the old text and the old navigation history', async () => {
    mountPreview({ path: abs('README.md') });
    await waitFor(() => body()?.querySelector('a'), 'entry');
    click(body().querySelector('a'));
    await waitFor(() => body()?.querySelector('h2'), 'linked design');
    mountPreview({ machineId: 'laptop-a', path: abs('docs/design.md'), client: createDocClient(ws, { timeoutMs: 300 }) });
    await waitFor(() => host.querySelector('[role=alert]'), 'unavailable machine');
    expect(body()).toBeNull();
    expect(backButton()).toBeNull();
  });

  test('returning from a broken link renders the last readable document', async () => {
    const path = backend.write('links.md', '# Links\n\n[Missing](missing.md)');
    mountPreview({ path });
    await waitFor(() => body()?.querySelector('a'), 'entry');
    click(body().querySelector('a'));
    await waitFor(() => host.querySelector('[role=alert]'), 'missing document');
    click(backButton());
    await waitFor(() => body()?.querySelector('h1')?.textContent === 'Links', 'restored entry', 1500);
    expect(host.querySelector('[role=alert]')).toBeNull();
  });

  test('a retargeted symlink with equal contents and mtime uses the new Feishu binding', async () => {
    const first = backend.write('first.md', '# Identical');
    const second = backend.write('second.md', '# Identical');
    const alias = abs('alias.md');
    const timestamp = new Date(100000);
    fs.utimesSync(first, timestamp, timestamp);
    fs.utimesSync(second, timestamp, timestamp);
    fs.symlinkSync(first, alias);
    vi.stubEnv('HARE_FEISHU_APP_ID', 'example');
    vi.stubEnv('HARE_FEISHU_APP_SECRET', 'example');
    await backend.relay.initFeishu();
    const service = backend.relay.feishu;
    const socketUrl = new URL(ws.url);
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (url, init) => originalFetch(new URL(url, 'http://' + socketUrl.host), init));
    localStorage.setItem('token', socketUrl.searchParams.get('token'));
    try {
      service.store.save({ id: 'second', username: 'admin', machineId: MACHINE, root: backend.repo, path: 'second.md',
        documentId: 'second', url: 'https://workbox.feishu.cn/docx/second', status: 'synced', lastSyncAt: null });
      root.render(<FeishuEnabled.Provider value={true}>
        <MarkdownPreview client={client} machineId={MACHINE} path={alias} visible onClose={() => {}} />
      </FeishuEnabled.Provider>);
      await waitFor(() => button('飞书同步') && body()?.querySelector('h1'), 'first file without binding');
      fs.unlinkSync(alias);
      fs.symlinkSync(second, alias);
      await waitFor(() => button('飞书同步 · 已同步'), 'second binding after unchanged poll', 7000);
      fs.unlinkSync(alias);
      fs.symlinkSync(first, alias);
      click(button('刷新'));
      await waitFor(() => button('飞书同步'), 'first file after full refresh');
    } finally {
      service.close();
      backend.relay.feishu = null;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  }, 15000);

  test('Back reaches the first document after 51 directory selections', async () => {
    for (let index = 0; index < 51; index++) {
      const path = backend.write('history/doc-' + index + '.md', '# Page ' + index);
      mountPreview({ path });
      await waitFor(() => body()?.querySelector('h1')?.textContent === 'Page ' + index, 'open ' + index);
    }
    for (let index = 49; index >= 0; index--) {
      expect(backButton()).toBeTruthy();
      click(backButton());
      await waitFor(() => body()?.querySelector('h1')?.textContent === 'Page ' + index, 'back ' + index);
    }
    expect(backButton()).toBeNull();
  }, 30000);

  test('用的是同一个查看器：高亮、图片（按文件所在项目去读）、文档间链接在预览里接着开并能退回', async () => {
    mountPreview({ path: abs('docs/design.md') });
    await waitFor(() => body()?.querySelector('h1')?.textContent === '设计', '预览渲染出来');
    // 没有现成的项目根：标题栏显示绝对路径
    expect(host.querySelector('[data-doc-viewer] [title]').textContent).toBe(abs('docs/design.md'));
    const img = await waitFor(() => body().querySelector('img'), '图片加载出来');
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);

    click(Array.from(body().querySelectorAll('a')).find(a => a.textContent === '首页'));
    await waitFor(() => viewerPath() === abs('README.md') && body()?.querySelector('pre code .hljs-keyword'), '链接在预览里打开');
    click(backButton());
    await waitFor(() => viewerPath() === abs('docs/design.md'), '退回');
  });

  test('HTML 文件同样能预览；「关闭」交给外层；没有打开的会话时没有「把路径给 agent」', async () => {
    const closed = [];
    mountPreview({ path: abs('docs/report.html'), onClose: () => closed.push(1) });
    const frame = await waitFor(() => host.querySelector('iframe'), 'iframe 出现');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('srcdoc')).toContain('<h1>周报</h1>');
    expect(button('把路径给 agent')).toBeUndefined();
    click(button('关闭'));
    expect(closed).toEqual([1]);
  });

  test('在「目录」里又点了另一个文件：预览换过去', async () => {
    mountPreview({ path: abs('CLAUDE.md') });
    await waitFor(() => body()?.querySelector('h1')?.textContent === '规矩', '第一篇');
    mountPreview({ path: abs('spec/login.md') });
    await waitFor(() => body()?.querySelector('h1')?.textContent === '登录', '换成第二篇');
  });
});

describe('手机版的文档页（会话 ⋯ →「项目文档」）', { skip }, () => {
  const mountSheet = (props = {}) => root.render(
    <ThemeContext.Provider value={DARK}>
      <MobileDocsSheet client={client} machineId={MACHINE} cwd={backend.repo} onInsertPath={() => true} onClose={() => {}} {...props} />
    </ThemeContext.Provider>,
  );

  test('先是清单页（同样分组、同样的 git 标记，行高放大）；点一篇进文档页，「‹ 清单」回来', async () => {
    mountSheet();
    await waitFor(() => listRows().length > 0, '清单');
    expect(Array.from(host.querySelectorAll('[data-doc-group]')).map(g => g.getAttribute('data-doc-group'))).toEqual(['core', 'docs', 'spec', '.claude']);
    expect(row('CLAUDE.md').querySelector('[data-doc-git]').textContent).toBe('改过未提交');
    expect(row('README.md').style.padding).toBe('10px 14px');
    // 清单页上没有文档，也不自动打开第一篇（屏幕只够放一样）
    expect(host.querySelector('[data-doc-viewer]')).toBeNull();
    expect(button('‹ 清单')).toBeUndefined();
    expect(host.querySelector('input[aria-label="过滤文档"]').style.fontSize).toBe('16px');   // 小于 16px iOS 聚焦会放大整页

    click(row('docs/design.md'));
    await waitFor(() => body()?.querySelector('h1')?.textContent === '设计', '进文档页');
    expect(host.querySelector('[data-doc-list]')).toBeNull();
    const img = await waitFor(() => body().querySelector('img'), '图片加载出来');
    expect(img.getAttribute('src').startsWith('data:image/png;base64,')).toBe(true);

    // 文档里的链接照样在这一页里打开，可以退回
    click(Array.from(body().querySelectorAll('a')).find(a => a.textContent === '首页'));
    await waitFor(() => viewerPath() === abs('README.md'), '链接打开');
    click(backButton());
    // 「目录」按钮要等退回的那篇正文从开发机读回来、解析出标题才有，只等 data-doc-viewer 换路径不够：
    // 全量并行跑、机器忙时下面点「目录」会落在正文到之前（Node 22 全量跑时出现过）
    await waitFor(() => viewerPath() === abs('docs/design.md') && button('目录'), '退回且目录按钮出现');

    // 手机上目录是盖在正文上的一层：点一项就收起，开关状态不记（桌面上记的那份也不带过来）
    localStorage.setItem('hare-docs-toc-open', '1');
    expect(host.querySelector('nav[aria-label="文档目录"]')).toBeNull();
    click(button('目录'));
    const nav = await waitFor(() => host.querySelector('nav[aria-label="文档目录"]'), '目录展开');
    click(nav.querySelector('button'));
    await waitFor(() => !host.querySelector('nav[aria-label="文档目录"]'), '点了一项后收起');
    expect(localStorage.getItem('hare-docs-toc-open')).toBe('1');

    click(button('‹ 清单'));
    await waitFor(() => listRows().length > 0, '回到清单页');
    expect(row('docs/design.md').getAttribute('aria-current')).toBe('true');   // 清单上记得刚才看的是哪篇
  });

  test('HTML 文档、把路径给 agent、关闭', async () => {
    const inserted = [];
    const closed = [];
    mountSheet({ onInsertPath: (p) => { inserted.push(p); return true; }, onClose: () => closed.push(1) });
    await waitFor(() => listRows().length > 0, '清单');
    click(row('docs/report.html'));
    const frame = await waitFor(() => host.querySelector('iframe'), 'iframe 出现');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    click(button('把路径给 agent'));
    expect(inserted).toEqual([abs('docs/report.html')]);
    await waitFor(() => host.textContent.includes('路径已放进终端输入，还没有回车'), '提示');
    click(button('关闭'));
    expect(closed).toEqual([1]);
  });

  test('会话没有目录信息：说明原因，不去问开发机', async () => {
    const sent = [];
    const origSend = ws.send.bind(ws);
    ws.send = (raw) => { sent.push(JSON.parse(raw).type); origSend(raw); };
    mountSheet({ cwd: '' });
    await waitFor(() => host.textContent.includes('这个会话没有工作目录信息'), '说明');
    await sleep(200);
    expect(sent).toEqual([]);
  });
});
