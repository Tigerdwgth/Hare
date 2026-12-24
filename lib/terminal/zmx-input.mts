// What the web terminals type into one zmx session, in order and no faster than a program can read it.
//
// zmx keeps at most 256 KiB that the program has not read yet (PTY_WRITE_BUF_MAX in loop.zig). It drops what does not fit and
// tells nobody, and no message of its protocol says how much is waiting. So a long paste is paced by the clock.
// All connections to a session fill the same buffer, so they share one queue. That also keeps the order when a connection is
// replaced while its paste is still on the way (the tab was closed and opened again, the session was renamed).

/** One message to zmx. zmx takes a message whole or not at all. */
export const PIECE_BYTES = 4096;

/** Goes out at once. The other half of zmx's buffer is room for a program that stops reading for a moment. */
const BURST_BYTES = 128 * 1024;

/**
 * Pace after that. The slowest reader measured was a here-document in bash on a busy Linux server, at 113 KB/s of a paste;
 * bash and zsh line editing took 150 KB/s there and vim 200 KB/s or more. A program that stays slower than this still loses
 * input once zmx's buffer is full.
 */
const BYTES_PER_MS = 100;

/** A connection to the session. */
export interface InputClient {
  sendInput(tag: number, bytes: Uint8Array): void;
  /** Call `then` when zmx has read everything sent so far, which does not mean that the program has. */
  confirmInput(then: () => void): void;
  /** zmx has read everything this client typed, and it asked to leave. */
  endInput(): void;
}

interface Item { client: InputClient; message?: { tag: number; bytes: Uint8Array } }

export class SessionInput {
  static #sessions = new Map<string, SessionInput>();

  /** The queue of a session, shared by its clients. Each calls leave() when its connection is gone. */
  static join(real: string, client: InputClient): SessionInput {
    let input = SessionInput.#sessions.get(real);
    if (!input) SessionInput.#sessions.set(real, input = new SessionInput(real));
    input.#clients.add(client);
    return input;
  }

  #real: string;
  #clients = new Set<InputClient>();
  #queue: Item[] = [];
  #timer: NodeJS.Timeout | undefined;
  /** The program may not have read this much yet, counted at #countedAt. */
  #unread = 0;
  #countedAt = 0;
  /** Sent since zmx last confirmed that it keeps up. */
  #unconfirmed = 0;
  #confirming: InputClient | null = null;

  private constructor(real: string) { this.#real = real; }

  type(client: InputClient, tag: number, bytes: Uint8Array): void {
    this.#queue.push({ client, message: { tag, bytes } });
    this.#next();
  }

  /** endInput() follows once everything the client typed is on its way. */
  end(client: InputClient): void {
    this.#queue.push({ client });
    this.#next();
  }

  leave(client: InputClient): void {
    this.#clients.delete(client);
    this.#queue = this.#queue.filter(item => item.client !== client);
    if (this.#confirming === client) this.#confirming = null;
    if (this.#clients.size) { this.#next(); return; }
    clearTimeout(this.#timer);
    SessionInput.#sessions.delete(this.#real);
  }

  #next(): void {
    while (!this.#timer && !this.#confirming && this.#queue.length) {
      const { client, message } = this.#queue[0]!;
      if (message) {
        const now = performance.now();
        this.#unread = Math.max(0, this.#unread - (now - this.#countedAt) * BYTES_PER_MS);
        this.#countedAt = now;
        const over = this.#unread + message.bytes.length - BURST_BYTES;
        if (over > 0) {
          this.#timer = setTimeout(() => { this.#timer = undefined; this.#next(); }, Math.ceil(over / BYTES_PER_MS));
          return;
        }
      }
      this.#queue.shift();
      if (message) this.#send(client, message.tag, message.bytes);
      // zmx reads its newest client first: what another client types next must wait until this one's last words are read
      else this.#confirm(client, () => client.endInput());
    }
  }

  #send(client: InputClient, tag: number, bytes: Uint8Array): void {
    client.sendInput(tag, bytes);
    this.#unread += bytes.length;
    this.#unconfirmed += bytes.length;
    if (this.#unconfirmed >= PIECE_BYTES) this.#confirm(client);
  }

  /** Hold everything until zmx has read what this client sent. */
  #confirm(client: InputClient, then?: () => void): void {
    this.#unconfirmed = 0;
    this.#confirming = client;
    client.confirmInput(() => {
      this.#confirming = null;
      // On a stalled machine zmx itself falls behind. The program reads nothing meanwhile, so this time does not count
      this.#countedAt = performance.now();
      then?.();
      this.#next();
    });
  }
}
