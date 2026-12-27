// zmx's protocol over a session's unix socket (src/ipc.zig, frozen since 1.0.0: an 8-byte header of tag, protocol version,
// two reserved bytes and payload length), and a short conversation with a session over it.
//
// SessionLine does what `zmx get`, `zmx history` and `zmx send` do. The daemon asks these questions all day long, and starting
// a process for each costs a busy machine more than the answer.
import net from 'node:net';
import { sessionSocket } from './zmx-exec.mts';

const PROTOCOL_VERSION = 1;
export const HEADER_BYTES = 8;
export const TAG = {
  Input: 0, Output: 1, Resize: 2, Init: 7, History: 8, Switch: 11, LabelGet: 14, LabelData: 17, Send: 18, Capture: 22,
} as const;
export type Tag = typeof TAG[keyof typeof TAG];

/** HistoryFormat in util.zig. */
const FORMAT = { plain: 0, vt: 1 } as const;

/** `zmx history` waits as long for the next bytes. */
const SILENCE_MS = 5000;

export function message(tag: Tag, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = tag;
  header[1] = PROTOCOL_VERSION;
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/** Puts whole messages together from the pieces a socket delivers. */
export class MessageReader {
  #pieces: Buffer[] = [];
  #have = 0;
  #need = HEADER_BYTES;

  push(piece: Buffer): { tag: number; payload: Buffer }[] {
    this.#pieces.push(piece);
    this.#have += piece.length;
    if (this.#have < this.#need) return [];
    const messages = [];
    let rest = Buffer.concat(this.#pieces);
    for (;;) {
      this.#need = rest.length < HEADER_BYTES ? HEADER_BYTES : HEADER_BYTES + rest.readUInt32LE(4);
      if (rest.length < this.#need) break;
      messages.push({ tag: rest[0] as number, payload: rest.subarray(HEADER_BYTES, this.#need) });
      rest = rest.subarray(this.#need);
    }
    this.#pieces = [rest];
    this.#have = rest.length;
    return messages;
  }
}

interface Question { tag: Tag; resolve(answer: Buffer): void; reject(error: Error): void }

/** zmx handles what one client sends in order, so the answers come back in the order of the questions. */
export class SessionLine {
  #socket: net.Socket;
  #questions: Question[] = [];
  #error: Error | undefined;

  constructor(real: string) {
    const reader = new MessageReader();
    this.#socket = net.connect(sessionSocket(real));
    this.#socket.setTimeout(SILENCE_MS, () => this.#socket.destroy(new Error(`zmx session ${real} does not answer`)));
    this.#socket.on('data', (piece) => {
      for (const { tag, payload } of reader.push(piece)) {
        if (tag === this.#questions[0]?.tag) this.#questions.shift()!.resolve(payload);
      }
    });
    this.#socket.on('error', (error) => { this.#error = error; });
    this.#socket.on('close', () => {
      this.#error ??= new Error(`zmx session ${real} closed the connection`);
      for (const question of this.#questions.splice(0)) question.reject(this.#error);
    });
  }

  async #ask(request: Buffer, answer: Tag): Promise<Buffer> {
    if (this.#error) throw this.#error;
    return new Promise((resolve, reject) => {
      this.#questions.push({ tag: answer, resolve, reject });
      this.#socket.write(request);
    });
  }

  /** The labels of the session, each as `k=v`. */
  async labels(): Promise<Set<string>> {
    return new Set((await this.#ask(message(TAG.LabelGet), TAG.LabelData)).toString().split(/\s+/));
  }

  /** The screen and at most so many lines above it. vt: with escape sequences, the modes and the cursor. */
  async screen({ above = 0, format = 'plain' }: { above?: number; format?: keyof typeof FORMAT } = {}): Promise<string> {
    const request = Buffer.alloc(8);
    request[0] = FORMAT[format];
    request.writeUInt32LE(above, 4);
    return (await this.#ask(message(TAG.Capture, request), TAG.Capture)).toString();
  }

  /** The screen and everything above it. */
  async history(): Promise<string> {
    return (await this.#ask(message(TAG.History, Uint8Array.of(FORMAT.plain)), TAG.History)).toString();
  }

  /** Type into the session, as one message. Once it is out of our hands zmx reads it even when the line is closed. */
  async type(bytes: string): Promise<void> {
    if (this.#error) throw this.#error;
    await new Promise<void>((resolve, reject) => {
      this.#socket.write(message(TAG.Send, Buffer.from(bytes)), (error) => { if (error) reject(this.#error ?? error); else resolve(); });
    });
  }

  close(): void { this.#socket.destroy(); }
}

/** Open a line, use it, close it. Rejects when there is no such session or it does not answer. */
export async function onLine<T>(real: string, use: (line: SessionLine) => Promise<T>): Promise<T> {
  const line = new SessionLine(real);
  try { return await use(line); } finally { line.close(); }
}
