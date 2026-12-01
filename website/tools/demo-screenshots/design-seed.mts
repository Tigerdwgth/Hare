import path from 'node:path';
import { assignSession, createFolder, updatePanel } from '../../../packages/server/session-folders.mts';

export async function seed(_relay: unknown, shop: string, tokens: Record<string, string>, port: number) {
  const folder = createFolder('alice', 'Project')!;
  assignSession('alice', 'workbox', 'shop-api', folder.id);
  updatePanel('alice', folder.id, { collection: 'todos', action: 'add', text: 'Review the release notes' });
  updatePanel('alice', folder.id, {
    collection: 'documents', action: 'add', kind: 'local', name: 'README.md',
    path: path.join(shop, 'README.md'), machineId: 'workbox',
  });
  updatePanel('alice', folder.id, {
    collection: 'documents', action: 'add', name: 'Release notes', url: 'https://workbox.feishu.cn/docx/ReleaseNotes',
  });

  for (const machineId of ['workbox', 'gpubox1']) {
    const records = Array.from({ length: 7 }, (_, day) => {
      const date = new Date();
      date.setDate(date.getDate() - day);
      return {
        machineId, username: 'alice', date: date.toISOString().slice(0, 10),
        agent: 'codex', model: 'gpt-5', inputTokens: 200000 * (1 + day),
        outputTokens: 100000, totalTokens: 300000 + 200000 * day, costUSD: 0.53 * (1 + day),
      };
    });
    const response = await fetch(`http://127.0.0.1:${port}/api/usage/report`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-machine-token': tokens[machineId] },
      body: JSON.stringify({ records }),
    });
    if (!response.ok) throw new Error(`Usage seed failed (${response.status}): ${await response.text()}`);
  }
}
