// The page's relay connection (src/relay-reconnect.ts): recognising a dead one, and everything that must not count as dead.
// The socket stands in for the browser's: closing it gives no event, as when the network is gone.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  openRelayConnection, relayCheck, CONNECT_TIMEOUT_MS, PROBE_TIMEOUT_MS, QUIET_PROBE_MS, type RelayConnection,
} from '../src/relay-reconnect';
import { BUSY_TIMEOUT_MS } from '../src/awaited-replies';
import { HIDDEN_PAUSE_MS, PAUSE_RETRY_MS, savePower } from '../src/native/power';
import { createDocClient } from '../src/docs/doc-client.js';
import { createTerminalTransport } from '../src/terminal-transport';
import { createUploadTransport } from '../src/upload-transport';

class Socket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0;
  url: string;
  constructor(url: string) { super(); this.url = url; sockets.push(this); log.push('connect'); }
  bufferedAmount = 0;
  sent: { type: string }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = WebSocket.CLOSING; }
  open() { this.readyState = WebSocket.OPEN; this.onopen!(); }
  receive(msg: object) {
    const event = new MessageEvent('message', { data: JSON.stringify(msg) });
    this.onmessage!(event);
    this.dispatchEvent(event);
  }
  drop(code = 1006) { this.readyState = WebSocket.CLOSED; this.onclose!({ code, reason: '' }); }
  probes() { return this.sent.filter(m => m.type === 'list_session_questions').length; }
}
const answer = { type: 'session_questions', questions: [] };

let sockets: Socket[], log: string[], relay: RelayConnection, visibility: DocumentVisibilityState;
let renewed: (ticket: string | null) => void;
const ticketRef = { current: '' };
const wake = (type = 'online') => window.dispatchEvent(new Event(type));
const show = (state: DocumentVisibilityState) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  ticketRef.current = 'old';
  sockets = []; log = []; visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  relay = openRelayConnection({
    ticketRef,
    onSocket: socket => { if (!socket) log.push('no socket'); },
    onOpen: () => log.push('open'),
    onMessage: msg => log.push(msg.type),
    onDown: () => log.push('down'),
    renewTicket: () => new Promise(resolve => { log.push('renew'); renewed = resolve; }),
    onRetryAt: () => {},
  });
});
afterEach(() => { relay.dispose(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** A connection that has shown it answers the probe. */
function live() {
  sockets[0].open();
  sockets[0].receive(answer);
  log.length = 0;
  return sockets[0];
}

test.each(['online', 'pageshow'])('%s: no answer to the probe replaces the connection at once, and the old one is not heard again', type => {
  const old = live();
  wake(type);
  expect(old.probes()).toBe(1);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
  expect(log).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(log).toEqual(['down', 'connect']);
  expect(old.readyState).toBe(WebSocket.CLOSING);   // uploads and launches wait for its close event
  old.receive({ type: 'machine_list', machines: [] });
  old.drop();
  expect(log).toEqual(['down', 'connect']);
  sockets[1].open();
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(2);
});

test('an answered probe keeps the connection, and an unchanged answer does not reach the page again', () => {
  const s = live();
  show('visible');
  s.receive(answer);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect([log, sockets.length]).toEqual([[], 1]);
  show('visible');
  s.receive({ type: 'session_questions', questions: [{ id: 'q' }] });
  expect(log).toEqual(['session_questions']);
});

test('messages that were already on the way only restart the wait', () => {
  const s = live();
  wake();
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
  s.receive({ type: 'pty_data' });
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(2);
});

test('an old relay that never answers is not probed, so its connection stays', () => {
  sockets[0].open();
  wake();
  vi.advanceTimersByTime(10 * QUIET_PROBE_MS);
  expect(sockets[0].probes()).toBe(0);
  expect(sockets).toHaveLength(1);
});

test('a connection that dies before the first answer is noticed when the relay said it can answer', () => {
  const welcome = { type: 'whoami', features: ['project-page/1'] };
  sockets[0].open();
  sockets[0].receive(welcome);
  wake();
  expect(sockets[0].probes()).toBe(1);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(2);
  // The next relay may be an older one
  sockets[1].open();
  sockets[1].receive({ type: 'whoami', features: [] });
  wake();
  expect(sockets[1].probes()).toBe(0);
});

test('the first answer is the one to the question of the page itself, not to a probe sent meanwhile', () => {
  sockets[0].open();
  sockets[0].receive({ type: 'whoami', features: ['project-page/1'] });
  wake();
  const { check } = outcomes(sockets[0]);
  sockets[0].receive(answer);
  expect(check.whenConfirmed(() => {})).toBe(true);
  sockets[0].receive(answer);
  expect(check.whenConfirmed(() => {})).toBe(false);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(1);
});

test('waits as long as the send buffer keeps shrinking', () => {
  const s = live();
  s.bufferedAmount = 5_000_000;
  wake();
  for (let i = 1; i <= 5; i++) { s.bufferedAmount -= 1_000_000; vi.advanceTimersByTime(PROBE_TIMEOUT_MS); }
  expect([s.bufferedAmount, sockets.length]).toEqual([0, 1]);
  s.receive(answer);

  s.bufferedAmount = 5_000_000;
  wake();
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(2);
});

test('waits longer while an upload has not been acknowledged', async () => {
  const s = live();
  const uploads = createUploadTransport(() => s);
  vi.useRealTimers();   // reading the file is real
  uploads.upload({ file: new File(['x'], 'a.txt'), name: 'a.txt', machineId: 'workbox', sessionId: 'notes', onResult: () => {} });
  await vi.waitFor(() => expect(s.sent.map(m => m.type)).toEqual(['upload_file']));
  vi.useFakeTimers();
  wake();
  vi.advanceTimersByTime(BUSY_TIMEOUT_MS - 1);
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(2);
  uploads.dispose();
});

test.each([
  ['file', 'file_content', c => c.readFile('workbox', '/w/big.md')],
  ['document list', 'project_docs', c => c.listDocs('workbox', '/w')],
  ['image', 'project_asset', c => c.request({ type: 'read_project_asset', machineId: 'workbox', cwd: '/w', path: 'a.png' })],
] as [string, string, (client: ReturnType<typeof createDocClient>) => Promise<unknown>][])(
'waits longer while a requested %s has not arrived, even after its reader gave up; once it is here, no longer', async (_what, reply, ask) => {
  const s = live();
  const files = createDocClient(s as unknown as WebSocket, { timeoutMs: 1000 });
  const refused = expect(ask(files)).rejects.toThrow();
  const { requestId } = s.sent.at(-1) as unknown as { requestId: string };
  await vi.advanceTimersByTimeAsync(1000);
  await refused;
  wake();
  vi.advanceTimersByTime(BUSY_TIMEOUT_MS - 1);
  expect(sockets).toHaveLength(1);
  s.receive({ type: reply, requestId });
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1);
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(sockets).toHaveLength(2);
});

test('small questions an old relay may never answer do not lengthen the wait', () => {
  const s = live();
  void createDocClient(s as unknown as WebSocket).request({ type: 'show_history' }).catch(() => {});
  wake();
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(2);
});

test('going to the background ends the probe; coming back starts a new one', () => {
  const s = live();
  wake();
  show('hidden');
  vi.advanceTimersByTime(10 * PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(1);
  show('visible');
  expect(s.probes()).toBe(2);
});

test('a timer that fires long after its time (the computer slept) waits another round', () => {
  live();
  wake();
  vi.setSystemTime(Date.now() + 3600_000);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(2);
});

test('in the foreground a quiet connection is probed too', () => {
  const s = live();
  vi.advanceTimersByTime(QUIET_PROBE_MS);
  expect(s.probes()).toBe(1);
});

test('a handshake that hangs counts as a lost connection', async () => {
  vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
  expect(log).toEqual(['connect', 'down', 'renew']);
  renewed(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(2);
});

test('waking up replaces a handshake that already hangs, not one that just started', () => {
  wake();
  expect(sockets).toHaveLength(1);
  vi.advanceTimersByTime(3000);
  wake();
  expect(log).toEqual(['connect', 'down', 'connect']);
});

test('waking up during a renewal also ends the long wait that earlier failures built up', async () => {
  for (let i = 0; i < 6; i++) {
    sockets.at(-1)!.drop();
    renewed(null);
    await vi.advanceTimersByTimeAsync(30_000);
  }
  sockets.at(-1)!.drop();
  const failed = sockets.length;
  wake();
  expect(sockets).toHaveLength(failed);
  renewed(null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets).toHaveLength(failed + 1);
});

test('waking up while the ticket is being renewed does not reconnect with the old one', async () => {
  live().drop(4001);
  expect(log).toEqual(['down', 'renew']);
  wake();
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(1);
  renewed('new');
  await vi.advanceTimersByTimeAsync(1000);
  expect(sockets.map(s => new URL(s.url).searchParams.get('token'))).toEqual(['old', 'new']);
});

test('paused: the connection is closed and stays closed until the page is shown again, then it is there at once', () => {
  const s = live();
  show('hidden');
  expect(relay.pause()).toBe(true);
  expect(s.readyState).toBe(WebSocket.CLOSING);
  expect(log).toEqual(['down', 'no socket']);
  s.drop();
  wake();   // the network comes back while nobody looks
  vi.advanceTimersByTime(3600_000);
  expect(relay.pause()).toBe(true);
  expect(sockets).toHaveLength(1);
  ticketRef.current = 'new';
  show('visible');
  expect(sockets.map(x => new URL(x.url).searchParams.get('token'))).toEqual(['old', 'new']);
  sockets[1].open();
  vi.advanceTimersByTime(60_000);
  expect(sockets).toHaveLength(2);
});

test('paused while waiting to reconnect: the retry is called off', async () => {
  live().drop();
  show('hidden');
  expect(relay.pause()).toBe(true);
  vi.advanceTimersByTime(3600_000);
  expect(sockets).toHaveLength(1);
  show('visible');
  expect(sockets).toHaveLength(2);
});

test('during a renewal it does not pause: only one connection follows', async () => {
  live().drop(4001);
  show('hidden');
  expect(relay.pause()).toBe(false);
  show('visible');
  expect(sockets).toHaveLength(1);
  renewed('new');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets.length).toBeGreaterThan(1);
  expect(new URL(sockets[1].url).searchParams.get('token')).toBe('new');
});

test('saving power: closed after a minute in the background, later while a file is still on its way', async () => {
  const s = live();
  const uploads = createUploadTransport(() => s);
  vi.useRealTimers();   // reading the file is real
  uploads.upload({ file: new File(['x'], 'a.txt'), name: 'a.txt', machineId: 'workbox', sessionId: 'notes', onResult: () => {} });
  await vi.waitFor(() => expect(s.sent.map(m => m.type)).toEqual(['upload_file']));
  vi.useFakeTimers();
  const stop = savePower(relay);
  show('hidden');
  vi.advanceTimersByTime(HIDDEN_PAUSE_MS - 1);
  show('visible');
  show('hidden');   // looked at it in between: the minute starts again
  vi.advanceTimersByTime(HIDDEN_PAUSE_MS + 10 * PAUSE_RETRY_MS);
  expect(log).toEqual([]);
  const { uploadId } = s.sent[0] as unknown as { uploadId: string };
  s.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'file_uploaded', uploadId, path: '/tmp/a.txt' }) }));
  vi.advanceTimersByTime(PAUSE_RETRY_MS);
  expect(log).toEqual(['down', 'no socket']);
  show('visible');
  expect(sockets).toHaveLength(2);
  stop();
  sockets[1].open();
  show('hidden');
  vi.advanceTimersByTime(10 * HIDDEN_PAUSE_MS);
  expect(sockets[1].readyState).toBe(WebSocket.OPEN);
  uploads.dispose();
});

test('an upload whose terminal was closed does not keep the connection open', async () => {
  const s = live();
  const uploads = createUploadTransport(() => s);
  uploads.upload({ file: new File(['x'], 'a.txt'), name: 'a.txt', machineId: 'workbox', sessionId: 'notes', onResult: () => {} });
  uploads.dispose();
  const stop = savePower(relay);
  show('hidden');
  vi.advanceTimersByTime(HIDDEN_PAUSE_MS);
  expect(log).toEqual(['down', 'no socket']);
  stop();
});

const outcomes = (s: Socket) => {
  const seen: string[] = [];
  const check = relayCheck(s as unknown as WebSocket)!;
  return { seen, check, confirm: (name: string) => check.confirm(outcome => seen.push(`${name} ${outcome}`)) };
};

test('a line is confirmed by the answer to a check sent after it, not by an earlier one, and the page does not redraw for it', () => {
  const s = live();
  const { seen, confirm } = outcomes(s);
  wake();
  confirm('line');
  expect(s.probes()).toBe(2);
  s.receive({ type: 'pty_data' });
  s.receive(answer);
  expect(seen).toEqual([]);
  s.receive(answer);
  expect([seen, log]).toEqual([['line answered'], []]);
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect(sockets).toHaveLength(1);
});

test('lines on a dead connection are lost, in order, and sending more of them does not put off noticing it', () => {
  const s = live();
  const { seen, confirm } = outcomes(s);
  s.bufferedAmount = 300;   // the line itself, not handed to the system yet
  confirm('first');
  s.bufferedAmount = 0;
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS - 1000);
  confirm('second');
  expect(seen).toEqual([]);
  vi.advanceTimersByTime(1000);
  expect([seen, sockets.length]).toEqual([['first lost', 'second lost'], 2]);
});

test('a long paste gets the time a slow network needs for it, whatever else arrives meanwhile; the line after it does not', () => {
  const s = live();
  const seen: string[] = [];
  const terminal = createTerminalTransport({
    machineId: 'workbox', sessionId: 'notes', getRelayWs: () => s as unknown as WebSocket, getTerm: () => null, getDirectUrls: () => undefined, onDirectLost: () => {},
  });
  const line = (name: string, unsent = 0) => {
    s.bufferedAmount = unsent;
    terminal.sendInput('AAA', outcome => seen.push(`${name} ${outcome}`));
    s.bufferedAmount = 0;   // the system has taken it, the relay has not got it yet
  };
  line('before');
  line('paste', 500_000);
  s.receive({ type: 'pty_data' });
  s.receive(answer);
  vi.advanceTimersByTime(BUSY_TIMEOUT_MS + 60_000);
  expect([seen, sockets.length]).toEqual([['before answered'], 1]);
  s.receive(answer);
  line('after');
  vi.advanceTimersByTime(PROBE_TIMEOUT_MS);
  expect([seen, sockets.length]).toEqual([['before answered', 'paste answered', 'after lost'], 2]);
});

test('a line behind a large upload on a dead connection waits no longer than the relay would', () => {
  const s = live();
  const seen: string[] = [];
  const terminal = createTerminalTransport({
    machineId: 'workbox', sessionId: 'notes', getRelayWs: () => s as unknown as WebSocket, getTerm: () => null, getDirectUrls: () => undefined, onDirectLost: () => {},
  });
  s.bufferedAmount = 26_000_000;
  terminal.sendInput('AAA', outcome => seen.push(outcome));
  vi.advanceTimersByTime(150_000);
  expect([seen, sockets.length]).toEqual([['lost'], 2]);
});

test('a line the relay could not pass on is lost, once, whatever the answer behind it says', () => {
  const s = live();
  const seen: string[] = [];
  const terminal = createTerminalTransport({
    machineId: 'workbox', sessionId: 'notes', getRelayWs: () => s as unknown as WebSocket, getTerm: () => null, getDirectUrls: () => undefined, onDirectLost: () => {},
  });
  for (const name of ['first', 'second']) terminal.sendInput('AAA', outcome => seen.push(`${name} ${outcome}`));
  const { requestId } = s.sent.filter(m => m.type === 'terminal_input')[1] as unknown as { requestId: string };
  s.receive(answer);
  s.receive({ type: 'terminal_input_lost', machineId: 'workbox', sessionId: 'notes', requestId });
  s.receive(answer);
  expect(seen).toEqual(['first answered', 'second lost']);
});

test('a connection that ends right after a line loses it; one the app closes itself to save power, or by signing out, does not', () => {
  const first = outcomes(live());
  first.confirm('cut');
  sockets[0].drop();
  expect(first.seen).toEqual(['cut lost']);

  vi.advanceTimersByTime(1000);
  sockets[1].open();
  sockets[1].receive(answer);
  const second = outcomes(sockets[1]);
  second.confirm('paused');
  relay.pause();
  expect(second.seen).toEqual(['paused left']);

  show('visible');
  sockets[2].open();
  sockets[2].receive(answer);
  const third = outcomes(sockets[2]);
  third.confirm('signed out');
  relay.dispose();
  expect(third.seen).toEqual(['signed out left']);
});

test('sending and putting the phone away at once: the answer counts whenever it comes, and going to the background loses nothing', () => {
  const s = live();
  const { seen, confirm } = outcomes(s);
  confirm('line');
  show('hidden');
  vi.advanceTimersByTime(10 * PROBE_TIMEOUT_MS);
  expect(seen).toEqual([]);
  s.receive(answer);
  expect(seen).toEqual(['line answered']);
});

test('an old relay that never answered is not asked about lines either', () => {
  sockets[0].open();
  const { seen, confirm, check } = outcomes(sockets[0]);
  confirm('line');
  wake();
  expect([sockets[0].probes(), check.whenConfirmed(() => {}), seen]).toEqual([0, false, ['line left']]);
});

test('after waking up the connection is in doubt until the check sent then is answered', () => {
  const s = live();
  const { check, confirm } = outcomes(s);
  const held: string[] = [];
  const hold = () => check.whenConfirmed(outcome => held.push(outcome));
  confirm('line');
  expect(hold()).toBe(false);   // a line on its way is no reason to hold the next one
  show('hidden');
  show('visible');
  expect(hold()).toBe(true);
  s.receive(answer);   // the answer to the line, perhaps received before the phone slept
  expect(held).toEqual([]);
  expect(hold()).toBe(true);
  s.receive(answer);
  expect(held).toEqual(['answered', 'answered']);
  expect(hold()).toBe(false);
});

test('coming back online right after a line: the answer to the line does not let a held one go', () => {
  const s = live();
  const { check, confirm } = outcomes(s);
  confirm('line');
  wake();
  wake();
  expect(s.probes()).toBe(2);   // one for the line, one for both wakings
  const held: string[] = [];
  expect(check.whenConfirmed(outcome => held.push(outcome))).toBe(true);
  s.receive(answer);
  expect(held).toEqual([]);
  s.receive(answer);
  expect(held).toEqual(['answered']);
});

test.each([
  ['the first list of sessions', { type: 'active_sessions', machineId: 'workbox', sessions: [] }],
  ['an empty list of machines, for an account without any', { type: 'machine_list', machines: [] }],
])('what is fetched ahead waits for %s', async (_name, list) => {
  vi.resetModules();   // a page that has not heard from the relay yet
  const load = vi.fn(async () => ({}));
  (await import('../src/lazy-chunk.js')).prefetchChunk(load);
  const { openRelayConnection } = await import('../src/relay-reconnect');
  const page = openRelayConnection({ ticketRef, onSocket: () => {}, onOpen: () => {}, onMessage: () => {}, onDown: () => {}, renewTicket: async () => null, onRetryAt: () => {} });
  const socket = sockets.at(-1)!;
  socket.open();
  socket.receive({ type: 'whoami' });
  socket.receive({ type: 'machine_list', machines: [{ machineId: 'workbox' }] });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(load).not.toHaveBeenCalled();
  socket.receive(list);
  await vi.advanceTimersByTimeAsync(2000);
  expect(load).toHaveBeenCalledTimes(1);
  page.dispose();
});
