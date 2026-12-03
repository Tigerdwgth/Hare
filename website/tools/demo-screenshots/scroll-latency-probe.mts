import assert from 'node:assert/strict';
import type { TraceEvent } from './scroll-trace.mts';

export type Point = {x: number; y: number};
type Input = {time: number; dispatch: number};
type View = {time: number; row: number; dy: string; lastInput: number};
type Send = {time: number; steps: number; lastInput: number};
export type Gesture = {clock: number; startRow: number; inputs: Input[]; views: View[]; sends: Send[]};

// Stringified into the measured page. A numeric row is part of the content that
// xterm actually put in the DOM. Parsing/receiving output alone does not count.
export function installViewObserver() {
  const screen = document.querySelector('.xterm-screen')!;
  const rows = screen.querySelector('.xterm-rows') as HTMLElement;
  const topRow = () => Number(/^Row\s+(\d+)/u.exec(rows.firstElementChild!.textContent!)![1]);
  const gesture: Gesture = {clock: 0, startRow: 0, inputs: [], views: [], sends: []};
  let dy = rows.style.translate, row = topRow();
  gesture.startRow = row;
  gesture.clock = performance.mark('hare-input-clock').startTime;
  const observe = () => {
    const next = topRow(), translate = rows.style.translate;
    if (next !== row || translate !== dy) {
      row = next;
      dy = translate;
      gesture.views.push({time: performance.now(), row, dy, lastInput: gesture.inputs.length});
    }
  };
  const observer = new MutationObserver(observe);
  observer.observe(rows, {childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['style']});
  const onInput = (e: Event) => { gesture.inputs.push({time: e.timeStamp, dispatch: performance.now()}); };
  const events = ['pointermove', 'wheel'];
  for (const event of events) window.addEventListener(event, onInput, {capture: true, passive: true});
  const original = WebSocket.prototype.send;
  WebSocket.prototype.send = function(data) {
    if (typeof data === 'string') {
      const message = JSON.parse(data);
      if (message.type === 'terminal_input') {
        const sequence = atob(message.data);
        const steps = [...sequence.matchAll(/\x1b\[<(64|65);\d+;\d+[Mm]/g)]
          .reduce((sum, match) => sum + (match[1] === '64' ? -1 : 1), 0);
        gesture.sends.push({time: performance.now(), steps, lastInput: gesture.inputs.length});
      }
    }
    return original.call(this, data);
  };
  (window as any).scrollPagerSettled = () => topRow() === gesture.startRow
    + 5 * gesture.sends.reduce((sum, s) => sum + s.steps, 0);
  (window as any).finishScrollGesture = () => {
    observe();
    observer.disconnect();
    for (const event of events) window.removeEventListener(event, onInput, true);
    WebSocket.prototype.send = original;
    return gesture;
  };
}

function percentiles(values: number[]) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  assert(sorted.length, 'No attributed inputs');
  const p = (rank: number) => sorted[Math.ceil(sorted.length * rank) - 1];
  return {p50: p(.5), p95: p(.95), p99: p(.99), count: sorted.length};
}

// Join DOM changes to their main-thread Commit, then to Chrome's feedback for
// that compositor sequence. Several commits may be combined in a later frame.
function mainPresentations(events: TraceEvent[], pid: number, tid: number) {
  const pipelines = new Map<string, TraceEvent>();
  const presented = new Map<string, number>();
  const key = (tree: number, seq: number) => tree + '/' + seq;
  for (const event of events.filter(e => e.pid === pid && e.name === 'PipelineReporter')
    .sort((a, b) => a.ts - b.ts || (a.ph === 'e' ? -1 : 1))) {
    const id = event.id2!.local;
    if (event.ph === 'b') pipelines.set(id, event);
    if (event.ph === 'e') {
      const begin = pipelines.get(id);
      pipelines.delete(id);
      if (!begin) continue;
      const frame = begin.args.frame_reporter;
      if (frame.state === 'STATE_PRESENTED_ALL') presented.set(key(frame.layer_tree_host_id, frame.frame_sequence), event.ts);
    }
  }
  return events.filter(e => e.pid === pid && e.tid === tid && e.name === 'Commit' && e.ph === 'X')
    .map(e => ({commit: e.ts, feedback: presented.get(key(e.args.layerTreeId, e.args.frameSeqId))!}))
    .filter(e => e.feedback).sort((a, b) => a.commit - b.commit);
}

export function inputPresentation(events: TraceEvent[], gestures: Gesture[], remote: boolean) {
  const clocks = events.filter(e => e.name === 'hare-input-clock').sort((a, b) => a.ts - b.ts);
  assert.equal(clocks.length, gestures.length);
  const frames = mainPresentations(events, clocks[0].pid, clocks[0].tid);
  const delays: number[] = [], afterSend: number[] = [], dispatchDelay: number[] = [], first: number[] = [];
  let totalInputMs = 0, changesInSpan = 0, unpresentedTail = 0, totalChanges = 0;
  const detail = gestures.map((g, i) => {
    assert(g.inputs.length > 1 && g.views.length > 0, 'No terminal scroll response');
    const offset = clocks[i].ts - g.clock * 1000;
    const toPage = (us: number) => (us - offset) / 1000;
    const display = new Map<number, View>();
    for (const view of g.views) {
      if (!view.lastInput) continue;
      const frame = frames.find(f => f.commit >= offset + view.time * 1000);
      assert(frame, 'No main-frame presentation after terminal change');
      display.set(toPage(frame.feedback), view);
    }
    const entries = [...display].sort((a, b) => a[0] - b[0]);
    const signedDirection = Math.sign(entries.at(-1)![1].row - g.startRow);
    assert.equal(signedDirection, i % 2 ? 1 : -1, 'Scroll direction');
    let expected = g.startRow, assigned = 0;
    const sends = g.sends.map(send => ({...send, expected: expected += send.steps * 5}));
    assert.equal(sends.length > 0, remote);
    if (remote) {
      assert(sends.every(s => s.steps * signedDirection > 0), 'Pager must receive SGR wheel input');
      assert.equal(entries.at(-1)![1].row, expected, 'Pager response differs from accumulated SGR wheel distance');
    }
    for (const [time, view] of entries) {
      // Remote rows encode the cumulative count of actual inputs processed by
      // less. A screen update from an older response cannot satisfy a new input.
      const reached = (s: {expected: number}) => (view.row - s.expected) * signedDirection >= 0;
      const last = remote ? sends.filter(reached).at(-1)?.lastInput ?? 0 : view.lastInput;
      if (!assigned && last) first.push(time - g.inputs[0].time);
      for (; assigned < last; assigned++) {
        const input = g.inputs[assigned];
        delays.push(time - input.time);
        dispatchDelay.push(input.dispatch - input.time);
      }
    }
    for (const send of sends) {
      const frame = entries.find(([, v]) => (v.row - send.expected) * signedDirection >= 0)!;
      afterSend.push(frame[0] - send.time);
    }
    const start = g.inputs[0].time, end = g.inputs.at(-1)!.time;
    // Throughput of distinct terminal images while the finger is moving. Shift
    // the window by the first response so that network propagation isn't also
    // charged as a lower steady-state frame rate.
    const firstFrame = entries[0][0];
    const lastFrame = entries.at(-1)![0];
    totalInputMs += end - start;
    changesInSpan += entries.filter(([t]) => t > firstFrame && t <= firstFrame + (end - start)).length;
    totalChanges += entries.length;
    unpresentedTail += g.inputs.length - assigned;
    return {start, end, firstFrame, lastFrame, entries, inputs: g.inputs.length, assigned, sends};
  });
  return {inputMs: percentiles(delays), dispatchMs: percentiles(dispatchDelay), firstMs: first,
    sendToScreenMs: remote ? percentiles(afterSend) : null,
    fps: 1000 * changesInSpan / totalInputMs, totalChanges, unpresentedTail, detail};
}
