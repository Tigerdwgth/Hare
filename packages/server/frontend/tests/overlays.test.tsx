// Dialog overlays: a text selection that ends beside the dialog does not close it.
import { act } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import AddUser from '../src/AddUser.jsx';
import ChangePasswordModal from '../src/ChangePasswordModal.jsx';
import MachinesPanel from '../src/MachinesPanel.jsx';
import SessionSharing from '../src/SessionSharing.jsx';
import SessionTransfer from '../src/SessionTransfer';
import DesktopSettings from '../src/DesktopSettings';
import { ThemeContext, DARK } from '../src/theme.js';
import { ConfirmHost } from './support/confirm-host';
import { $, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const session = { machineId: 'workbox', sessionId: 'notes', cwd: '/work' };

let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ machines: [], legacyMachines: [], pendingInvites: [], owner: 'alice', users: [], availableUsers: [] }) })));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const render = (node: ReactNode) => act(async () => root.render(<ThemeContext.Provider value={DARK}><ConfirmHost>{node}</ConfirmHost></ThemeContext.Provider>));

/** A press on one element and its release on another: the browser sends the click to their nearest common ancestor. */
const drag = (from: Element, to: Element) => act(async () => {
  let common: Element | null = from;
  while (common && !common.contains(to)) common = common.parentElement;
  from.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  to.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
  must(common, 'common ancestor').dispatchEvent(new MouseEvent('click', { bubbles: true }));
});

test('Add user puts the cursor in the name of the new account and gives the focus back when it closes', async () => {
  const opener = document.createElement('button');
  document.body.append(opener);
  opener.focus();
  await render(<AddUser token="t" onClose={() => {}} />);
  const username = $(host, '#add-username') as HTMLInputElement;
  expect(document.activeElement).toBe(username);
  expect(username.placeholder).toBe('新账号的用户名');
  await render(null);
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

describe('an overlay closes only on a press that starts and ends beside the dialog', () => {
  const loads = { available: false } as never;
  const dialogs: [string, (onClose: () => void) => ReactNode][] = [
    ['MachinesPanel', onClose => <MachinesPanel token="t" onClose={onClose} />],
    ['AddUser', onClose => <AddUser token="t" onClose={onClose} />],
    ['ChangePasswordModal', onClose => <ChangePasswordModal onClose={onClose} onSuccess={() => {}} />],
    ['DesktopSettings', onClose => <DesktopSettings token="t" profile={{ username: 'alice' } as never} onProfileSaved={() => {}} onChangePassword={() => {}} onLogout={() => {}}
      machines={[]} loads={loads} isDark onToggleTheme={() => {}} onClose={onClose} rebalance={null} />],
    ['SessionSharing', onClose => <SessionSharing token="t" session={session} onClose={onClose} />],
    ['SessionTransfer', onClose => <SessionTransfer token="t" session={session} onClose={onClose} />],
  ];
  test.each(dialogs)('%s', async (_name, dialog) => {
    const onClose = vi.fn();
    await render(dialog(onClose));
    const overlay = $(host, '[style*="position: fixed"]');
    const inside = $(overlay, 'button');
    await drag(inside, overlay);
    expect(onClose).not.toHaveBeenCalled();
    await drag(overlay, overlay);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
