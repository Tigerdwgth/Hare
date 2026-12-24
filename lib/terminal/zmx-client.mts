// The web terminal as a client of a zmx session, speaking zmx's own protocol over the session's unix socket
// (src/ipc.zig, frozen since 1.0.0: an 8-byte header of tag, protocol version, two reserved bytes and payload length).
//
// Hare does not run `zmx attach` for this, because attach can only send what it reads as `Input`. zmx gives one client the
// lead, and drops `Input` from any other unless it recognises typing in it (loop.zig handleInput, terminal.zig isUserInput).
// It does not recognise Chinese text, emoji, Esc, Ctrl+C or plain arrows, so those vanished whenever another client led:
// the user's own `zmx attach`, or a client that was still leaving. `Send` is never dropped, and an attach client cannot send it.
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { sessionSocket } from './zmx-exec.mts';
import { PIECE_BYTES, SessionInput } from './zmx-input.mts';
import type { InputClient } from './zmx-input.mts';

const PROTOCOL_VERSION = 1;
const HEADER_BYTES = 8;
const TAG = { Input: 0, Output: 1, Resize: 2, Init: 7, Switch: 11, LabelGet: 14, LabelData: 17, Send: 18 } as const;
type Tag = typeof TAG[keyof typeof TAG];

/** zmx recognises typing by the first byte of these, whatever follows, and hands the lead (and the size) to the client. */
const TAKES_LEAD = /^[\t\n\r\x20-\x7e]/;

/**
 * Answers a terminal gives by itself: device attributes, status and cursor position, modes, window size, focus, colours,
 * graphics limits (`CSI ? … S`; without the `?` it is Shift+F4).
 * Every attached terminal gives them, so zmx must pass on only those of the leader: they go as `Input`.
 */
// eslint-disable-next-line no-control-regex -- terminal replies start with ESC
const REPLIES = /^(?:\x1b\[(?:[IO]|[?>=]?[\d;]*(?:\$y|[cnRtu])|\?[\d;]*S)|\x1b[\]P_][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

export interface Size { cols: number; rows: number }

export interface ZmxClientEvents {
  /** The whole screen with its history follows. */
  onReplay(): void;
  onData(data: string): void;
  /**
   * A command in the session asked its terminal to show another session (`zmx attach` inside a session).
   * cwdUri is the directory as the shell reported it, see directoryOf().
   */
  onSwitch(real: string, cwdUri: string | undefined): void;
  /** The session ended, or the connection is closed. */
  onClose(): void;
}

/**
 * The path in a directory that a shell reported with OSC 7 (`file://host/directory`), read as zmx reads it (parseOsc7Cwd in
 * util.zig). Prompts often print $PWD as it is, so a `%` that starts no valid escape stands for itself.
 */
export function directoryOf(uri: string): string {
  const path = uri.replace(/^[^:]+:\/\/[^/?#]*/, '').replace(/[?#].*/s, '');
  return path.replace(/(?:%[0-9a-f]{2})+/gi, bytes => Buffer.from(bytes.replaceAll('%', ''), 'hex').toString());
}

/** What zmx reads from each of its clients in one pass over them (SocketBuffer.read in ipc.zig). */
const READ_BYTES = 4096;
const SIDE_IDLE_MS = 1000;

/**
 * Counts zmx's passes over its clients, on a connection of its own. zmx sends output only to those who asked for the screen, so
 * an answer here does not wait behind it. On the client's own connection it does: seconds of it when a program floods the screen.
 */
class PassCounter {
  #socket: net.Socket;
  #reply = Buffer.alloc(0);
  #left = 0;
  #then: (() => void) | null = null;
  #idle: NodeJS.Timeout | undefined;

  constructor(socketPath: string, onClose: () => void) {
    this.#socket = net.connect(socketPath);
    this.#socket.on('data', chunk => this.#read(chunk));
    this.#socket.on('error', () => {});   // 'close' follows
    this.#socket.on('close', () => {
      clearTimeout(this.#idle);
      onClose();
      this.#done();   // the session is over: nobody is left to read anything
    });
  }

  /** Call `then` after so many passes, each of which began after this call. */
  wait(passes: number, then: () => void): void {
    clearTimeout(this.#idle);
    this.#then = then;
    this.#left = passes;
    this.#socket.write(message(TAG.LabelGet));
  }

  close(): void { this.#socket.destroy(); }

  /** One question at a time: zmx would answer several in the same pass. */
  #read(chunk: Buffer): void {
    this.#reply = Buffer.concat([this.#reply, chunk]);
    if (this.#reply.length < HEADER_BYTES || this.#reply.length < HEADER_BYTES + this.#reply.readUInt32LE(4)) return;
    this.#reply = Buffer.alloc(0);
    if (--this.#left > 0) this.#socket.write(message(TAG.LabelGet));
    else this.#done();
  }

  #done(): void {
    const then = this.#then;
    this.#then = null;
    if (!this.#socket.destroyed) this.#idle = setTimeout(() => this.close(), SIDE_IDLE_MS);
    then?.();
  }
}

function message(tag: Tag, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = tag;
  header[1] = PROTOCOL_VERSION;
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

export class ZmxClient implements InputClient {
  readonly real: string;
  #size: Size;
  #events: ZmxClientEvents;
  #socketPath: string;
  #socket: net.Socket;
  #decoder = new StringDecoder('utf8');
  #replayed = false;
  #newborn: boolean;
  /** Called one by one as zmx answers our LabelGet requests, which it handles in order with everything else we send. */
  #answered: (() => void)[] = [];
  #input: SessionInput;
  /** Written since zmx was last known to have read everything. */
  #sent = 0;
  #passes: PassCounter | null = null;
  // the message being read
  #header = Buffer.alloc(HEADER_BYTES);
  #headerRead = 0;
  #left = 0;
  #payload: Buffer[] = [];

  /**
   * newborn: the client that created the session still leads it and is on its way out. Until claimSize() nobody but us answers
   * the program, which asks its terminal the most questions right after it starts.
   */
  constructor(real: string, size: Size, events: ZmxClientEvents, newborn = false) {
    this.real = real;
    this.#newborn = newborn;
    this.#size = size;
    this.#events = events;
    this.#socketPath = sessionSocket(real);
    this.#socket = net.connect(this.#socketPath);
    this.#socket.on('data', chunk => this.#read(chunk));
    this.#socket.on('error', () => {});   // 'close' follows
    this.#input = SessionInput.join(real, this);
    this.#socket.on('close', () => {
      this.#passes?.close();
      this.#input.leave(this);
      events.onClose();
    });
    this.#post(TAG.Init, this.#sizeBytes());
    // A session that has printed nothing yet has nothing to replay
    this.#afterwards(() => this.#replay());
  }

  get closed(): boolean { return this.#socket.destroyed; }

  /** Ask for the screen again, for a viewer that has just joined. */
  replay(size: Size): void {
    this.#size = size;
    this.#afterwards(() => this.#events.onReplay());
    this.#post(TAG.Init, this.#sizeBytes());
  }

  write(data: string): void {
    const bytes = Buffer.from(data);
    const reply = !this.#newborn && REPLIES.test(data);
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) {
      const input = reply || (at === 0 && TAKES_LEAD.test(data));
      this.#input.type(this, input ? TAG.Input : TAG.Send, bytes.subarray(at, at + PIECE_BYTES));
    }
  }

  sendInput(tag: Tag, bytes: Uint8Array): void { this.#post(tag, bytes); }

  confirmInput(then: () => void): void {
    const passes = Math.ceil(this.#sent / READ_BYTES);
    this.#sent = 0;
    // First out of our own buffer into the socket, where zmx's next passes find it
    this.#socket.write('', () => {
      if (this.closed) return;
      this.#passes ??= new PassCounter(this.#socketPath, () => { this.#passes = null; });
      this.#passes.wait(passes, then);
    });
  }

  endInput(): void { this.#socket.end(); }

  /** zmx follows the size of the leader, and gives the lead to the first client that reports a size when nobody has it. */
  resize(size: Size): void {
    this.#size = size;
    this.#post(TAG.Resize, this.#sizeBytes());
  }

  /** Report the size again once zmx has noticed that a client which has just closed its end is gone. */
  claimSize(): void {
    this.#afterwards(() => {
      this.resize(this.#size);
      this.#newborn = false;
    });
  }

  /** Everything written so far still arrives, a long paste at its own pace. onClose follows when zmx has read it. */
  close(): void { this.#input.end(this); }

  #afterwards(then: () => void): void {
    this.#answered.push(then);
    this.#post(TAG.LabelGet);
  }

  #replay(): void {
    if (this.#replayed) return;
    this.#replayed = true;
    this.#events.onReplay();
  }

  #sizeBytes(): Buffer {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt16LE(this.#size.rows, 0);
    bytes.writeUInt16LE(this.#size.cols, 2);
    return bytes;
  }

  #post(tag: Tag, payload: Uint8Array = Buffer.alloc(0)): void {
    if (!this.#socket.writable) return;
    this.#sent += HEADER_BYTES + payload.length;
    this.#socket.write(message(tag, payload));
  }

  #read(chunk: Buffer): void {
    for (let at = 0; at < chunk.length;) {
      if (this.#headerRead < HEADER_BYTES) {
        const n = chunk.copy(this.#header, this.#headerRead, at, at + HEADER_BYTES - this.#headerRead);
        this.#headerRead += n;
        at += n;
        if (this.#headerRead < HEADER_BYTES) return;
        this.#left = this.#header.readUInt32LE(4);
      }
      // Runs to the end of the message even when nothing is left in the chunk: the payload may be empty
      const part = chunk.subarray(at, at + this.#left);
      at += part.length;
      this.#left -= part.length;
      // A replay can be many megabytes: output is passed on as it comes
      if (this.#header[0] === TAG.Output) this.#output(part);
      else if (part.length) this.#payload.push(part);
      if (this.#left > 0) return;
      const payload = Buffer.concat(this.#payload).toString();
      this.#payload = [];
      this.#headerRead = 0;
      this.#handle(this.#header[0], payload);
    }
  }

  #output(bytes: Buffer): void {
    this.#replay();
    const text = this.#decoder.write(bytes);
    if (text) this.#events.onData(text);
  }

  #handle(tag: number | undefined, payload: string): void {
    if (tag === TAG.LabelData) this.#answered.shift()?.();
    else if (tag === TAG.Resize) this.resize(this.#size);   // we have the lead now: zmx asks for our size
    else if (tag === TAG.Switch) {
      const [real, cwdUri] = payload.split('\n');
      this.#events.onSwitch(real as string, cwdUri);
    }
  }
}
