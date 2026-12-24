// 桥（src/native/host.ts）与契约 packages/mobile-contract/bridge-v1.json：消息、字段、收发。
import { afterEach, describe, expect, test, vi } from 'vitest';
import contract from '../../../mobile-contract/bridge-v1.json';
import { mismatch, type Shape } from '../../../mobile-contract/shape.mts';
import { connectHost, type AppToPage, type PageMessage, type PageToApp } from '../src/native/host';
import { StandInApp, installBridge } from './support/native-bridge';

// ── 类型与契约对得上：多一条、少一条消息或字段，基本类型不同，typecheck 就报错 ──
type Same<A, B> = [A] extends [B] ? [B] extends [A] ? true : false : false;
type Contract = typeof contract;
/** 导入 JSON 时 'light' 这样的字面值都放宽成了 string，两边放宽了再比 */
type Widen<T> = T extends string ? string : T extends readonly (infer I)[] ? Widen<I>[] : T extends object ? { [K in keyof T]: Widen<T[K]> } : T;
type Sample<M extends PageMessage> = Contract['pageToApp'][M]['example'];
type FieldsOf<T> = T extends null ? never : keyof T;
type MismatchedMessages = { [M in PageMessage]:
  Sample<M>['request']['payload'] extends Widen<PageToApp[M]['payload']>
    ? Same<FieldsOf<PageToApp[M]['payload']>, keyof Sample<M>['request']['payload']> extends true
      ? Sample<M>['reply']['result'] extends Widen<PageToApp[M]['result']> ? never : M
      : M
    : M }[PageMessage];
const sameMessages: Same<PageMessage, keyof Contract['pageToApp']> = true;
const sameEvents: Same<keyof AppToPage, keyof Contract['appToPage']> = true;
const noMismatch: Same<MismatchedMessages, never> = true;
type ShareSample = Contract['appToPage']['share']['example']['payload'];
const sameShareFields: Same<keyof AppToPage['share'], keyof ShareSample> = true;
const sameShareItem: ShareSample extends Widen<AppToPage['share']> ? true : false = true;

test('消息名、事件名、字段与契约一致（类型在 typecheck 时核对）', () => {
  expect([sameMessages, sameEvents, noMismatch, sameShareFields, sameShareItem]).toEqual([true, true, true, true, true]);
});

const handlers = () => ({ back: vi.fn(), network: vi.fn(), share: vi.fn(), edges: vi.fn() });

describe.each(['android', 'ios'] as const)('%s', platform => {
  let bridge: ReturnType<typeof installBridge>;
  afterEach(() => bridge.remove());

  test('每条消息都按契约发出、拿到应答；没有一条让 app 看不懂', async () => {
    const app = new StandInApp(platform);
    app.share('share-1', [{ kind: 'text', name: 'a.txt', mime: 'text/plain', text: 'x' }, { kind: 'file', name: 'b', mime: 'image/png', bytes: new Uint8Array([104, 97, 114, 101]) }]);
    bridge = installBridge(app);
    const request = connectHost(handlers());
    for (const type of Object.keys(contract.pageToApp) as PageMessage[]) {
      const { example, result } = contract.pageToApp[type];
      const answer = await request(type, example.request.payload as never);
      expect(mismatch(result as Shape, answer, type), type).toBeNull();
    }
    expect(app.problems).toEqual([]);
    expect(app.received.map(message => message.type)).toEqual(Object.keys(contract.pageToApp));
  });

  test('app 不认识的消息：以 unsupported 失败，之后的消息照常', async () => {
    const app = new StandInApp(platform, ['clipboard.write']);
    bridge = installBridge(app);
    const request = connectHost(handlers());
    await expect(request('servers.open', {})).rejects.toMatchObject({ name: 'BridgeError', code: 'unsupported' });
    await request('clipboard.write', { text: 'npm test' });
    expect(app.clipboard).toBe('npm test');
  });

  test('事件交给对应的处理函数；比页面新的 app 发来的不认识的事件不影响别的', () => {
    const app = new StandInApp(platform);
    bridge = installBridge(app);
    const on = handlers();
    connectHost(on);
    bridge.emit(JSON.stringify({ v: 1, type: 'event.from.the.future', payload: {} }));
    bridge.emit(JSON.stringify({ v: 1, type: 'toString', payload: {} }));
    for (const [type, { example }] of Object.entries(contract.appToPage)) {
      bridge.emit(JSON.stringify(example));
      expect(on[type as 'back']).toHaveBeenCalledExactlyOnceWith(example.payload);
    }
  });
});

test('安卓的应答按编号配对：先问的后答、别人的应答，都不会错拿', async () => {
  const asked: { id: string }[] = [];
  window.hareNative = { onmessage: null, postMessage: text => { asked.push(JSON.parse(text)); } };
  const request = connectHost(handlers());
  const first = request('clipboard.read', {}), second = request('clipboard.read', {});
  const reply = (id: string, text: string) => window.hareNative!.onmessage!({ data: JSON.stringify({ v: 1, id, ok: true, result: { text } }) });
  reply('probe', 'someone else');
  reply(asked[1].id, 'two');
  reply(asked[0].id, 'one');
  expect(await Promise.all([first, second])).toEqual([{ text: 'one' }, { text: 'two' }]);
  delete window.hareNative;
});
