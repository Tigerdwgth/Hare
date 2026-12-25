import { test, expect, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { returningProject, useFeishuProjectSelection } from '../src/feishu';
import FolderProjectPanel from '../src/FolderProjectPanel';
import FeishuEmbed from '../src/FeishuEmbed';
import { FeishuError } from '../src/FeishuSync';
import { componentFailure, projectHttpsUrl } from '../src/feishu-embed';
import { restoreLinkedProject } from '../src/feishu-link';
import { requireServer } from './support/server-source';
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
declare const jsdom: { reconfigure(options: { url: string }): void };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
test('a project HTTPS link restores a followed document on the same mobile route after changing origin', () => {
  const originalUrl = location.href;
  const originalState = history.state;
  try {
    jsdom.reconfigure({ url: 'http://workbox/m?lang=en#chapter' });
    const project = { folderId: 'notes', documentId: 'first', url: 'https://workbox.feishu.cn/wiki/Linked?view=1#heading' };
    const link = projectHttpsUrl('https://relay.example.com', project);
    jsdom.reconfigure({ url: link });
    history.replaceState({ previous: true }, '');
    restoreLinkedProject();
    expect(location.href).toBe('https://relay.example.com/m?lang=en#chapter');
    expect(history.state).toEqual({ previous: true, folderDocument: { folderId: 'notes', visit: { documentId: 'first', url: project.url } } });

    jsdom.reconfigure({ url: 'http://workbox/?panelDocumentUrl=stale&lang=zh' });
    const direct = projectHttpsUrl('https://relay.example.com', { folderId: 'notes', documentId: 'second' });
    jsdom.reconfigure({ url: direct });
    restoreLinkedProject();
    expect(history.state.folderDocument).toEqual({ folderId: 'notes', visit: { documentId: 'second' } });
    expect(location.search).toBe('?lang=zh');
  } finally {
    jsdom.reconfigure({ url: originalUrl });
    history.replaceState(originalState, '');
  }
});

test('real component and HTTP relay: connect, reauthorize, retry a failed load and restore the selected document', async () => {
  const h = await startTaskRelay({ users: [['alice', 'password']], machines: [] });
  const originalFetch = globalThis.fetch;
  const origin = `http://127.0.0.1:${h.port}`;
  const originalUrl = location.href;
  jsdom.reconfigure({ url: origin + '/?view=docs#chapter' });
  let relayOrigin = origin;
  const embedRequests: { url: string; documentUrl: string }[] = [];
  const wikiUrl = 'https://workbox.feishu.cn/wiki/NodeExampleToken12345?view=1#heading';
  globalThis.fetch = (url, init) => {
    if (url === '/api/feishu/embed') embedRequests.push(JSON.parse(String(init!.body)));
    return originalFetch(new URL(String(url), relayOrigin), { ...init, headers: { ...init!.headers, Origin: location.origin } });
  };
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let backed = false;
  const until = async (text: string) => { const deadline = Date.now() + 5000; while (!host.textContent!.includes(text)) { if (Date.now() > deadline) throw new Error(host.textContent!); await act(async () => { await new Promise(r => setTimeout(r, 10)); }); } };
  try {
    const project = { folderId: 'workbox', documentId: 'notes' };
    const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label);
    const render = (key: string, connection?: 'connected' | 'disconnected' | 'reauthorize') => act(async () =>
      root.render(<FeishuEmbed key={key} project={project} account={connection && { enabled: true, connection, machines: [], bindings: [] }} url={wikiUrl}
        name="Project notes" token={h.jwts.alice} onBack={() => { backed = true; }} />));
    await render('setup', 'disconnected');
    expect(embedRequests).toEqual([{ url: origin + '/', documentUrl: wikiUrl }]);
    await until('飞书未接入，可直接在飞书中打开');
    expect(host.textContent).not.toContain('HARE_FEISHU_APP_ID');
    expect(button('重新加载')).toBeUndefined();
    const external = host.querySelector('a')!;
    expect(external.target).toBe('_blank'); expect(external.rel).toContain('noopener'); expect(external.href).toBe(wikiUrl);
    const { FeishuSync } = requireServer('feishu-sync.mts'), { FeishuStore } = requireServer('feishu-store.mts'), auth = requireServer('auth.js');
    h.relay.feishu = new FeishuSync(h.relay, new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens')), { appId: 'test-app', appSecret: 'test-secret', domain: 'feishu' });
    relayOrigin = 'http://localhost:1';
    await render('load', 'disconnected');
    await until('重新加载');
    relayOrigin = origin;
    await act(async () => button('重新加载')!.click());
    await until('尚未连接飞书账号');
    expect(button('重新加载')).toBeUndefined();
    expect(document.querySelector('script[src*="docComponentSdk"]')).toBeNull();
    await act(async () => button('连接飞书')!.click());
    await vi.waitFor(() => expect(sessionStorage.length).toBeGreaterThan(0));
    expect([...h.relay.feishu.states.values()]).toMatchObject([{ username: 'alice', returnPath: '/' }]);
    expect(returningProject()).toBeNull();
    history.replaceState(null, '', '/?feishu=connected');
    expect(returningProject()).toEqual(project);
    function ReturnedPanel() {
      const { projectId, initialDocumentId } = useFeishuProjectSelection();
      return projectId === project.folderId && <FolderProjectPanel folder={{ id: project.folderId, name: 'workbox', panel: {
        todos: [], documents: ['first', project.documentId].map(id => ({ id, url: external.href, name: id, documentId: null })),
      } }} initialDocumentId={initialDocumentId} token={h.jwts.alice} onLaunch={() => {}} onClose={() => {}} />;
    }
    await act(async () => root.render(<ReturnedPanel />));
    await until('尚未连接飞书账号');
    expect(host.querySelector('[data-feishu-embed] strong')!.textContent).toBe('notes');
    expect(host.querySelectorAll('[data-folder-project-panel] header')).toHaveLength(1);
    expect(host.querySelector('header button[aria-label="返回列表"]')).not.toBeNull();
    expect(componentFailure({ code: '-500', msg: 'load docs component error' }).code).toBe('embed_timeout');
    expect(returningProject()).toBeNull();
    // The signature was refused before the account state was read for the first time, and the account connected in between.
    await render('late');
    await until('尚未连接飞书账号');
    h.relay.feishu.store.connect('alice', { access: 'demo', refresh: 'demo', expiresAt: 0, refreshExpiresAt: 0 });
    const before = embedRequests.length;
    await render('late', 'connected');
    await until('重新授权飞书');
    // The state it knows still says connected. Only reading the state again asks for another signature.
    await act(async () => { await new Promise(r => setTimeout(r, 100)); });
    expect(embedRequests.length - before).toBe(1);
    await render('late', 'reauthorize');
    expect(embedRequests.length - before).toBe(1);
    await render('expired', 'reauthorize');
    await until('重新授权飞书');
    expect(button('连接飞书')).toBeUndefined();
    expect(button('重新加载')).toBeUndefined();
    await act(async () => host.querySelector('button')!.click()); expect(backed).toBe(true);
    for (const [code, expected] of [['4', '阅读权限'], ['1002', '文档已删除'], ['-100', '不支持此文档地址']]) {
      await act(async () => root.render(<FeishuError error={componentFailure({ code, msg: 'Provider error' })} />));
      expect(host.textContent).toContain(expected);
    }
    await act(async () => root.render(<FeishuError error={componentFailure({ code: 9, msg: 'permission Scope Required' }, true)} />));
    expect(host.textContent).toContain('drive:drive'); expect(host.textContent).toContain('permission Scope Required');
    await act(async () => root.render(<FeishuError error={componentFailure(new Error('Invalid domain'), true)} />));
    expect(host.textContent).toContain('H5 可信域名');
  } finally { await act(async () => root.unmount()); host.remove(); globalThis.fetch = originalFetch; jsdom.reconfigure({ url: originalUrl }); if (h.relay.feishu) h.relay.feishu.close(); await h.stop(); }
});
