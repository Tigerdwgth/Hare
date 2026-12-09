import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ExternalPage from '../src/docs/ExternalPage';
import { localFramePolicy } from '../src/docs/external-frame';
import useDocsPanelLayout from '../src/docs/useDocsPanelLayout';
import FeishuEmbed from '../src/FeishuEmbed';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test('a Hare page displays an explanation and the original link without mounting an iframe', () => {
  const url = new URL('/m', location.origin).href;
  act(() => root.render(<ExternalPage url={url} title="Hare" token="" />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Hare');
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.querySelector('a')?.href).toBe(url);
  expect(localFramePolicy('http://workbox', 'https://relay.example.com')).toEqual({allowed:false,reason:'mixed_content'});
  expect(localFramePolicy('https://workbox', 'https://relay.example.com')).toBeNull();
});

test('Lark and unsupported Feishu document types keep their original links', () => {
  for (const [url, reason] of [
    ['https://workbox.feishu.cn/base/Report', '不支持'],
    ['https://workbox.larksuite.com/docx/Report', 'Lark'],
  ]) {
    act(() => root.render(<FeishuEmbed hideHeader url={url} token="" name="Report" onBack={() => {}}/>));
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(reason);
    expect(alert.querySelector('a')?.href).toBe(url);
    expect(document.querySelector('script[src*="docComponentSdk"]')).toBeNull();
  }
});

test('a Feishu document follows its hidden panel instead of staying painted over the terminal', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => {}));
  try {
    await act(async () => root.render(<div style={{visibility: 'hidden'}}>
      <FeishuEmbed hideHeader url="https://workbox.feishu.cn/docx/Report" token="" name="Report" onBack={() => {}}/>
    </div>));
    const mount = host.querySelector('[data-feishu-embed] > div:last-child') as HTMLElement;
    expect(mount.style.visibility).not.toBe('visible');
    expect(getComputedStyle(mount).visibility).toBe('hidden');
  } finally { fetch.mockRestore(); }
});

test('a presentation in another session cannot reopen a dismissed panel, including after remount', () => {
  function Layout({scope}: {scope: string}) {
    const layout = useDocsPanelLayout(scope);
    return <div ref={layout.attachRow} data-open={layout.open}>
      <button onClick={layout.present}>Show</button><button onClick={layout.close}>Close</button>
    </div>;
  }
  const select = (scope: string) => act(() => root.render(<Layout scope={scope}/>));
  const click = (index: number) => act(() => host.querySelectorAll('button')[index].click());
  const opened = () => host.firstElementChild!.getAttribute('data-open');
  select('workbox::first'); click(0); expect(opened()).toBe('true');
  click(1); expect(opened()).toBe('false');
  select('workbox::second'); click(0); expect(opened()).toBe('true');
  select('workbox::first'); expect(opened()).toBe('false');
  act(() => root.render(null));
  select('workbox::first'); expect(opened()).toBe('false');
  select('workbox::second'); expect(opened()).toBe('true');
});
