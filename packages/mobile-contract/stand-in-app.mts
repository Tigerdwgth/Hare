// packages/mobile-contract/stand-in-app.mts
// 扮演原生 app 的那一头，给网页的测试用（前端单测与真浏览器测试）：按 bridge-v1.json 核对收到的每条消息再应答。
// 不符合契约的记进 problems，测试最后要核对它是空的。
import contract from './bridge-v1.json' with { type: 'json' };
import { mismatch, type Shape } from './shape.mts';

type Messages = typeof contract.pageToApp;
export type MessageType = keyof Messages;
export interface Message { type: string; payload: any }
interface SharedItem { kind: 'text' | 'file'; name: string; mime: string; text?: string; bytes?: Uint8Array }

const messages: Record<string, { payload: Shape; result: Shape }> = contract.pageToApp;
const events: Record<string, { payload: Shape }> = contract.appToPage;

export class StandInApp {
  platform: 'android' | 'ios';
  /** app 会处理的消息；不在里面的回 unsupported，同早一点的 app */
  capabilities: MessageType[];
  ticket: { token: string; username: string } | null = null;
  clipboard = '';
  received: Message[] = [];
  problems: string[] = [];
  /** 写不进安全存储时的表现 */
  refuse: MessageType | null = null;
  chunkBytes = 1024 * 1024;
  private shares = new Map<string, SharedItem[]>();

  constructor(platform: 'android' | 'ios', capabilities = Object.keys(contract.pageToApp).filter((type) => type !== 'hello') as MessageType[]) {
    this.platform = platform;
    this.capabilities = capabilities;
  }

  /** 收到过的这种消息的 payload，按先后 */
  payloads(type: MessageType): any[] {
    return this.received.filter((message) => message.type === type).map((message) => message.payload);
  }

  answer(text: string): string {
    const { v, id, type, payload } = JSON.parse(text);
    const spec = messages[type];
    const wrong = v !== contract.version || typeof id !== 'string' || !spec ? `不认识的请求 ${text.slice(0, 80)}` : mismatch(spec.payload, payload, type);
    if (wrong) this.problems.push(wrong);
    this.received.push({ type, payload });
    const reply = (rest: object) => JSON.stringify({ v: contract.version, id, ...rest });
    if (wrong || this.refuse === type) return reply({ ok: false, error: { code: 'invalid' } });
    if (type !== 'hello' && !this.capabilities.includes(type)) return reply({ ok: false, error: { code: 'unsupported' } });
    const result = this.handle(type, payload);
    const bad = mismatch(spec.result, result, `${type} 的应答`);
    if (bad) this.problems.push(bad);
    return reply({ ok: true, result });
  }

  private handle(type: MessageType, payload: any): unknown {
    switch (type) {
      case 'hello': return { api: contract.version, platform: this.platform, appVersion: '4.3.0', capabilities: this.capabilities, ticket: this.ticket };
      case 'ticket.set': this.ticket = payload; return null;
      // 只删相同的那张
      case 'ticket.clear': if (this.ticket?.token === payload.token) this.ticket = null; return null;
      case 'clipboard.write': this.clipboard = payload.text; return null;
      case 'clipboard.read': return { text: this.clipboard };
      case 'share.read': {
        const bytes = this.shares.get(payload.id)![payload.index].bytes!;
        const chunk = bytes.subarray(payload.offset, payload.offset + this.chunkBytes);
        return { base64: btoa(Array.from(chunk, (byte) => String.fromCharCode(byte)).join('')), done: payload.offset + chunk.length >= bytes.length };
      }
      case 'share.done': this.shares.delete(payload.id); return null;
      default: return null;
    }
  }

  /** 要发给页面的一条事件（JSON 文本） */
  event(type: keyof typeof contract.appToPage, payload: object = {}): string {
    const wrong = mismatch(events[type].payload, payload, type);
    if (wrong) this.problems.push(wrong);
    return JSON.stringify({ v: contract.version, type, payload });
  }

  /** 用户从别的 app 分享进来的内容；收到 share.done 之前一直留着 */
  share(id: string, items: SharedItem[]): string {
    this.shares.set(id, items);
    return this.event('share', { id, items: items.map(({ bytes, ...item }) => ({ ...item, size: bytes?.length ?? new TextEncoder().encode(item.text).length })) });
  }

  pendingShares(): string[] {
    return [...this.shares.keys()];
  }
}
