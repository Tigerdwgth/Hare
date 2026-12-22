// 文档清单的「没变就不重发」（docs/project-docs.md 第 5 节）：useProjectDocs 对着真 relay + 真 daemon + 真 git 仓库
// （support/real-docs-backend.js），浏览器这一端是真的 WebSocket 连接。只在 ws.send 上记下发出去的消息、
// 在 message 事件上记下收到的回执，不替换任何一端。
//   - 第一次整份，回执带 hash；10 秒后的重读带上 knownHash，开发机只回 unchanged，界面上的清单沿用、收到时刻更新；
//   - 新写了文档：下一次重读回整份、hash 变了，界面跟着变；
//   - 飞书同步取项目根的那条 listDocs 不带 knownHash，总是整份。
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import { createRoot } from 'react-dom/client';
import useProjectDocs from '../src/docs/useProjectDocs.js';
import { createDocClient } from '../src/docs/doc-client.js';
import { startDocsBackend, backendPrerequisite, waitFor } from './support/real-docs-backend.js';

// 状态更新来自真网络上的回执，不在 act 里：关掉 act 检查，靠轮询等界面到位
globalThis.IS_REACT_ACT_ENVIRONMENT = false;

const MACHINE = 'docs-hash';
const skip = backendPrerequisite();

let backend;

beforeAll(async () => {
  if (skip) return;
  backend = await startDocsBackend({ machineId: MACHINE });
  backend.write('README.md', '# 示例\n');
  backend.write('docs/plan.md', '# 计划\n');
  backend.git('add', '-A');
  backend.git('commit', '-q', '-m', 'init');
}, 60000);

afterAll(async () => {
  await backend?.close();
});

/** 把 hook 的结果画成 DOM：每篇一个 li，根节点上带收到清单的时刻 */
function Docs({ client, cwd }) {
  const { list } = useProjectDocs(client, MACHINE, cwd, true);
  if (!list) return null;
  return (
    <ul data-received={list.receivedAt}>
      {list.docs.map((d) => <li key={d.path} data-path={d.path} data-git={d.git} />)}
    </ul>
  );
}

describe('文档清单只在变了时重发', { skip }, () => {
  test('重读带 knownHash，没变只回 unchanged，清单沿用；新写了文档回整份；飞书取项目根不带 knownHash', async () => {
    const ws = await backend.openBrowser();
    const sent = [];
    const replies = [];
    const origSend = ws.send.bind(ws);
    ws.send = (raw) => { const m = JSON.parse(raw); if (m.type === 'list_project_docs') sent.push(m); origSend(raw); };
    ws.addEventListener('message', (e) => { const m = JSON.parse(String(e.data)); if (m.type === 'project_docs') replies.push(m); });
    const client = createDocClient(ws);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const rows = () => Array.from(host.querySelectorAll('li')).map((li) => li.getAttribute('data-path'));
    try {
      root.render(<Docs client={client} cwd={backend.repo} />);
      await waitFor(() => rows().length === 2, '第一份清单');
      expect(sent[0].knownHash).toBeUndefined();
      const hash = replies[0].hash;
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      const firstReceived = Number(host.querySelector('ul').getAttribute('data-received'));

      // 10 秒一轮的重读：带 knownHash，回执只有 unchanged，界面上的清单还在、收到时刻往后走
      await waitFor(() => replies.length === 2, '第二次重读', 15000);
      expect(sent[1].knownHash).toBe(hash);
      expect(replies[1]).toMatchObject({ unchanged: true, hash });
      expect(replies[1].docs).toBeUndefined();
      expect(rows()).toEqual(['README.md', 'docs/plan.md']);
      await waitFor(() => Number(host.querySelector('ul').getAttribute('data-received')) > firstReceived, '收到时刻更新');

      // 飞书同步（FeishuSync.tsx）只为取项目根：不带 knownHash，总是整份
      const forRoot = await client.listDocs(MACHINE, backend.repo);
      expect(sent.at(-1).knownHash).toBeUndefined();
      expect(forRoot.root).toBe(backend.repo);
      expect(forRoot.docs).toHaveLength(2);

      // agent 新写了一篇：下一次重读回整份、hash 变了，界面跟着出现
      const file = backend.write('docs/fresh.md', '# 新写的\n');
      try {
        await waitFor(() => rows().includes('docs/fresh.md'), '新文档出现在清单里', 25000);
        const full = replies.at(-1);
        expect(full.unchanged).toBeUndefined();
        expect(full.hash).not.toBe(hash);
        expect(host.querySelector('[data-path="docs/fresh.md"]').getAttribute('data-git')).toBe('untracked');
        // 之后的重读带的是新 hash
        const count = sent.length;
        await waitFor(() => sent.length > count, '再下一次重读', 15000);
        expect(sent.at(-1).knownHash).toBe(full.hash);
      } finally {
        fs.rmSync(file);
      }
    } finally {
      root.unmount();
      host.remove();
      ws.close();
    }
  }, 70000);
});
