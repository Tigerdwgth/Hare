// Esc closes one layer at a time, and never the one an input method or a closer handler has already used it for.
// Real components, real key events: TaskBoard (drawer, new-task form, fan-out form, assign dialog), MessagesPanel,
// TerminalComposer, ContextMenu and the phone task sheet.
import { act, useEffect } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import TaskBoard from '../src/TaskBoard.jsx';
import MessagesPanelJs from '../src/MessagesPanel.jsx';
import TerminalComposerJs from '../src/TerminalComposer.jsx';
import ContextMenu from '../src/ContextMenu.jsx';
import MobileTasksSheet from '../src/mobile/MobileTasks.jsx';
import type { ComposerDraft } from '../src/composer-draft';
import useTasks from '../src/useTasks.js';
import { draftOf } from '../src/composer-draft';
import { createDraftStore } from '../src/composer-drafts';
import { ThemeContext, DARK } from '../src/theme.js';
import { $, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// JS components whose optional props the type inference does not see (docs/typescript.md 4.3)
const MessagesPanel = MessagesPanelJs as ComponentType<Parameters<typeof MessagesPanelJs>[0] & { groupSend: object }>;
const TerminalComposer = TerminalComposerJs as unknown as ComponentType<{
  draft: ComposerDraft; onSendText(text: string): boolean; onBeforeSendLine(): void; isBracketedPaste(): boolean;
}>;

const SESSIONS = [{ machineId: 'workbox', sessionId: 'api', cwd: '/w/api', tool: 'claude', agent: 'claude' }];
const TASK = {
  id: 'T-1', title: 'Fix the build', body: '', status: 'todo', priority: 'P2', owner: 'alice', assignee: null, reviewer: 'human',
  auto: false, blockedBy: [], createdBy: { user: 'alice' }, createdAt: 1_700_000_000_000, statusSince: 1_700_000_000_000, version: 1, events: [],
};

let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: ReactNode) => act(() => root.render(<ThemeContext.Provider value={DARK}>{node}</ThemeContext.Provider>));
const press = (target: EventTarget, init: KeyboardEventInit = {}) => act(() => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
});
/** The two ways a browser reports a key that belongs to the input method. */
const COMPOSING: [string, KeyboardEventInit][] = [['isComposing', { isComposing: true }], ['keyCode 229', { keyCode: 229 }]];

const dialog = (label: string) => host.querySelector<HTMLElement>(`[role="dialog"][aria-label="${label}"]`);
const button = (text: string) => must([...host.querySelectorAll('button')].find(b => b.textContent?.trim() === text), text);
const click = (el: Element) => act(() => { (el as HTMLElement).click(); });

function Board({ onOpenTask = () => {}, onAssignTargetDone = () => {}, assignTarget = null, phone = false, onClose = () => {} }: {
  onOpenTask?: (id: string | null) => void; onAssignTargetDone?: () => void; onClose?: () => void;
  assignTarget?: { machineId: string; sessionId: string } | null; phone?: boolean;
}) {
  const tasks = useTasks(send, true, SESSIONS, {});
  const { handleMessage } = tasks;
  useEffect(() => { handleMessage({ type: 'tasks', tasks: [TASK], workers: [] }); }, [handleMessage]);
  const shared = { tasks, username: 'alice', activeSessions: SESSIONS, onOpenSession: () => {}, assignTarget, onAssignTargetDone, rebalance: null };
  return phone ? <MobileTasksSheet {...shared} onClose={onClose} /> : <TaskBoard {...shared} openTaskId="T-1" onOpenTask={onOpenTask} />;
}
const send = () => true;
function board(props: Parameters<typeof Board>[0]) {
  render(<Board {...props} />);
}
function messages(onClose: () => void) {
  return <MessagesPanel threads={[]} hasMore={false} sessionFilter={null} onClearSessionFilter={() => {}} sessionLabel={() => ''}
    canSee={() => true} onSeen={() => {}} onOpenSession={() => {}} onClose={onClose}
    groupSend={{ token: 't', folders: [], sessions: SESSIONS, notify: () => {} }} />;
}

describe('Escape while an input method is composing', () => {
  test.each(COMPOSING)('keeps the new-task form and its text (%s)', (_name, init) => {
    board({});
    click(button('新建任务'));
    const title = $(host, '#task-title', HTMLInputElement);
    press(title, init);
    expect(dialog('新建任务')).not.toBeNull();
    press(title);
    expect(dialog('新建任务')).toBeNull();
  });

  test.each(COMPOSING)('keeps the task drawer and the messages drawer (%s)', (_name, init) => {
    const onOpenTask = vi.fn(), onClose = vi.fn();
    board({ onOpenTask });
    press(document.body, init);
    expect(onOpenTask).not.toHaveBeenCalled();
    press(document.body);
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(null);
    render(messages(onClose));
    press(document.body, init);
    expect(onClose).not.toHaveBeenCalled();
    press(document.body);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('Escape closes only the layer on top', () => {
  test.each([['新建任务', '新建任务'], ['拆分并派发', '拆分并派发']])('%s over the task drawer', (open, label) => {
    const onOpenTask = vi.fn();
    board({ onOpenTask });
    click(button(open));
    const form = must(dialog(label), label);
    expect(form.contains(document.activeElement)).toBe(true);
    press(must(document.activeElement, 'focus'));
    expect(dialog(label)).toBeNull();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  test('the assign dialog over the task drawer', () => {
    const onOpenTask = vi.fn(), onAssignTargetDone = vi.fn();
    board({ onOpenTask, onAssignTargetDone, assignTarget: SESSIONS[0] });
    press(must(document.activeElement, 'focus'));
    expect(onAssignTargetDone).toHaveBeenCalledOnce();
    expect(onOpenTask).not.toHaveBeenCalled();
  });

  test('a form inside the phone task sheet leaves the sheet open', () => {
    const onClose = vi.fn();
    board({ phone: true, onClose });
    click(button('拆分并派发'));
    press(must(document.activeElement, 'focus'));
    expect(dialog('拆分并派发')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    press(document.body);
    expect(onClose).toHaveBeenCalledOnce();
  });

  test('interrupting an agent from the composer leaves the messages drawer open', () => {
    const sent: string[] = [], onClose = vi.fn();
    render(<>{messages(onClose)}<TerminalComposer draft={draftOf(createDraftStore(), 'workbox', 'notes')} onSendText={(text: string) => { sent.push(text); return true; }} onBeforeSendLine={() => {}} isBracketedPaste={() => true} /></>);
    press(must([...host.querySelectorAll('textarea')].at(-1), 'composer'));
    expect(sent).toEqual(['\x1b']);
    expect(onClose).not.toHaveBeenCalled();
  });

  test('a context menu over the messages drawer', () => {
    const onDrawer = vi.fn(), onMenu = vi.fn();
    const items = [{ label: 'Stop', onClick: () => {} }];
    render(<>{messages(onDrawer)}<ContextMenu x={1} y={1} items={items} onClose={onMenu} /></>);
    press(must(document.activeElement, 'menu row'));
    expect(onMenu).toHaveBeenCalledOnce();
    expect(onDrawer).not.toHaveBeenCalled();
  });

  test('of two drawers without focus the newer one goes first', () => {
    const older = vi.fn(), newer = vi.fn();
    render(messages(older));
    render(<>{messages(older)}<div>{messages(newer)}</div></>);
    press(document.body);
    expect(newer).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
  });
});
