// Screenshot fixtures for the real relay and UI. No live Feishu credentials or
// replacement API is used. Polling is stopped so all six states stay reviewable.
import fs from 'node:fs';
import path from 'node:path';
import auth from '../../../packages/server/auth.js';
import { FeishuStore } from '../../../packages/server/feishu-store.mts';
import { FeishuSync } from '../../../packages/server/feishu-sync.mts';
import type { RelayServer } from '../../../packages/server/relay.js';
import type { SyncStatus } from '../../../packages/server/feishu-sync-state.mts';
export async function installFeishuFixtures(relay: RelayServer, project: string): Promise<void> {
  const store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
  const sync = new FeishuSync(relay, store, { appId: 'demo-app', appSecret: 'demo-secret', domain: 'feishu' });
  clearInterval(sync.timer);
  relay.feishu = sync;
  const root = fs.realpathSync(project);
  const states: SyncStatus[] = ['synced', 'syncing', 'conflict', 'offline', 'reauthorize', 'error'];
  for (const [i, status] of states.entries()) {
    const relative = status === 'conflict' ? 'docs/checkout-idempotency.md' : `docs/sync-${status}.md`;
    if (status !== 'conflict') fs.writeFileSync(path.join(root, relative), `# ${status}\n\nDemo document for the sync status.\n`);
    store.save({ id: `demo-${status}`, username: 'alice', machineId: status === 'offline' ? 'laptop-a' : 'workbox', root, path: relative,
      documentId: `demodocument${i}`, url: `https://example.feishu.cn/docx/demodocument${i}`, baseline: null,
      status, lastSyncAt: Date.now() - 120000, error: status === 'error' ? { code: 'sync_missing_scope', params: { scope: 'docx:document.block:convert' }, at: Date.now() } : null,
      conflict: status === 'conflict' ? { local: '# Checkout idempotency\n\nKeep request keys for 24 hours.\n\n- Retry once\n- Record the result', remote: '# Checkout idempotency\n\nKeep request keys for 48 hours.\n\n- Retry twice\n- Record the result', sha256: null, revision: 4 } : null,
    });
  }
}
