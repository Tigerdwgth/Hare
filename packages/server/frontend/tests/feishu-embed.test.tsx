import { test, expect } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import FeishuEmbed from '../src/FeishuEmbed';
import { FeishuError } from '../src/FeishuSync';
import { componentFailure } from '../src/feishu-embed';
import { requireServer } from './support/server-source';
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
test('real component and HTTP relay: missing credentials, disconnected account, reload and back', async () => {
  const h = await startTaskRelay({ users: [['alice', 'password']], machines: [] });
  const originalFetch = globalThis.fetch;
  const origin = `http://127.0.0.1:${h.port}`;
  // Supply jsdom's missing browser origin; the endpoint and credentials are real.
  globalThis.fetch = (url, init) => originalFetch(new URL(String(url), origin), { ...init, headers: { ...init!.headers, Origin: origin }, body: JSON.stringify({ url: `${origin}/m?open=notes` }) });
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let backed = false;
  const until = async (text: string) => { const deadline = Date.now() + 5000; while (!host.textContent!.includes(text)) { if (Date.now() > deadline) throw new Error(host.textContent!); await act(async () => { await new Promise(r => setTimeout(r, 10)); }); } };
  try {
    await act(async () => root.render(<FeishuEmbed url="https://workbox.feishu.cn/docx/DocumentExampleToken12345" name="Project notes" token={h.jwts.alice} onBack={() => { backed = true; }} />));
    await until('HARE_FEISHU_APP_ID');
    const external = host.querySelector('a')!;
    expect(external.target).toBe('_blank'); expect(external.rel).toContain('noopener'); expect(external.href).toContain('/docx/DocumentExampleToken12345');
    const { FeishuSync } = requireServer('feishu-sync.mts'), { FeishuStore } = requireServer('feishu-store.mts'), auth = requireServer('auth.js');
    h.relay.feishu = new FeishuSync(h.relay, new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens')), { appId: 'test-app', appSecret: 'test-secret', domain: 'feishu' });
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '重新加载')!.click());
    await until('连接飞书账号');
    expect(document.querySelector('script[src*="docComponentSdk"]')).toBeNull();
    await act(async () => host.querySelector('button')!.click()); expect(backed).toBe(true);
    for (const [code, expected] of [['4', '阅读权限'], ['1002', '文档已删除'], ['-100', '不支持此文档地址']]) {
      await act(async () => root.render(<FeishuError error={componentFailure({ code, msg: 'Provider error' })} />));
      expect(host.textContent).toContain(expected);
    }
    await act(async () => root.render(<FeishuError error={componentFailure({ code: 9, msg: 'permission Scope Required' }, true)} />));
    expect(host.textContent).toContain('drive:drive'); expect(host.textContent).toContain('permission Scope Required');
    await act(async () => root.render(<FeishuError error={componentFailure(new Error('Invalid domain'), true)} />));
    expect(host.textContent).toContain('H5 可信域名');
  } finally { await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch; if (h.relay.feishu) h.relay.feishu.close(); await h.stop(); }
});
