// 「模型」面板：当前值只按开发机读到的标，改不了、读不到的时候说清楚。发出去的字节在真浏览器里另测（tests/mobile-keys-browser.test.mts）。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ModelPicker from '../src/ModelPicker';
import { effortInput, hasModelKey, modelInput } from '../src/agent-model';
import { EMPTY_BOX } from '../src/agent-line';
import { $$ } from './support/dom';
import { FakeWebSocket } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const models = ['Opus', 'Haiku'].map(name => ({ id: name.toLowerCase(), name, efforts: ['low', 'high', 'max'] }));
let listed = false;
let host: HTMLDivElement, root: Root, ws: InstanceType<typeof FakeWebSocket>, sent: string[];
beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  sent = [];
  listed = false;
  ws = new FakeWebSocket('ws://relay');
  ws.readyState = WebSocket.OPEN;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (harness = 'claude', asking = false) => act(() => root.render(<ModelPicker asking={asking} disabled={false} listOpen={() => listed} onSend={text => sent.push(text)}
  context={{ ws: ws as unknown as WebSocket, machineId: 'workbox', sessionId: 'notes', harness, supportsModel: true }} />));
const asked = (): any[] => ws.sent.filter((m: { type: string }) => m.type === 'read_agent_model');
const reply = (body: object, requestId = asked().at(-1).requestId) =>
  act(() => ws.emit({ type: 'agent_model', machineId: 'workbox', sessionId: 'notes', requestId, ...body }));
const pressed = () => $$(host, '[aria-pressed=true]').map(b => b.textContent);
const press = (name: string) => act(() => ($$(host, 'button').find(b => b.textContent === name) as HTMLButtonElement).click());

describe('「模型」面板', () => {
  test('标出开发机读到的当前值；别的请求的回话不算；点了也不自己先标上', () => {
    show();
    expect(asked()).toMatchObject([{ machineId: 'workbox', sessionId: 'notes' }]);
    reply({ models, model: 'haiku', effort: 'low' }, 'somebody-else');
    expect($$(host, 'button')).toEqual([]);
    reply({ models, model: 'opus', name: 'Opus 5.6', effort: 'high' });
    expect(pressed()).toEqual(['Opus', 'high']);
    press('Haiku');
    expect(sent).toEqual([EMPTY_BOX + '/model haiku\r']);
    expect(pressed()).toEqual(['Opus', 'high']);
  });

  test('设置里写死了强度：强度条看得见、点不动，说明是哪个变量；模型照样能换', () => {
    show();
    reply({ models, model: 'opus', effort: 'high', effortFixedBy: 'CLAUDE_CODE_EFFORT_LEVEL' });
    press('max');
    expect(sent).toEqual([]);
    expect(host.textContent).toContain('CLAUDE_CODE_EFFORT_LEVEL');
    press('Haiku');
    expect(sent).toHaveLength(1);
  });

  test('还没回答过的对话：什么都不标，照样能选', () => {
    show();
    reply({ models });
    expect(pressed()).toEqual([]);
    press('max');
    expect(sent).toEqual([EMPTY_BOX + '/effort max\r']);
  });

  test('读不到就说读不到', () => {
    show();
    reply({ code: 'agent_model_read_failed' });
    expect(host.textContent).toBe('读不到这个会话现在的模型');
  });

  test('在等人回答时没有能点的键', () => {
    show('claude', true);
    expect($$(host, 'button')).toEqual([]);
    expect(asked()).toEqual([]);   // 没得选，就不让开发机白读一次
    show();
    reply({ models, model: 'opus', effort: 'high' });
    expect(pressed()).toEqual(['Opus', 'high']);
  });

  test('面板开着时终端里冒出了选择框：点了不发', () => {
    show();
    reply({ models, model: 'opus', effort: 'high' });
    listed = true;
    press('max');
    expect(sent).toEqual([]);
  });

  test('OpenCode 打开它自己的列表，不问开发机', () => {
    show('opencode');
    expect(asked()).toEqual([]);
    press('打开模型列表');
    press('换下一档思考强度');
    expect(sent).toEqual(['\x18m', '\x14']);
  });
});

test('发给 Claude 的命令连同清空框的按键不超过 64 个字符：再长它就当成粘贴', () => {
  const longest = [...models.map(m => modelInput('claude', m.id, { models })), ...models.flatMap(m => m.efforts).map(e => effortInput('claude', e))];
  expect(Math.max(...longest.map(text => text.length))).toBeLessThanOrEqual(64);
});

test('哪些会话有「模型」键：开发机够新的 Claude、Codex，以及 OpenCode、agy', () => {
  const has = (harness: string | undefined, supportsModel: boolean) => hasModelKey({ harness, supportsModel });
  expect(['claude', 'codex', 'opencode', 'agy', 'shell', undefined].map(h => [has(h, true), has(h, false)]))
    .toEqual([[true, false], [true, false], [true, true], [true, true], [false, false], [false, false]]);
});
