'use strict';

/**
 * 终端输出合批：把同一会话短时间内的多次 PTY onData 并成一条 pty_data 再发。
 *
 * 为什么要合批：tmux attach 客户端的输出是碎的。隔离 tmux 里 cat 5MB 文件，node-pty 回调 4000+ 次、
 * 中位 8 字节，每次都要 base64 + JSON + 一个 WS 帧，relay 再按观众各转一次、浏览器各解析一次。
 *
 * 为什么用「前沿立即发 + 8ms 节流」而不是 setImmediate：
 * - 实测 setImmediate 一条都合不上 —— tmux 的每次写都落在事件循环的不同轮次里（4042 → 4042 条）；
 *   8ms 定时器把同一次 cat 并成约 30 条（中位 1.7KB）。
 * - 会话空闲时来的第一段输出（交互回显）立即发出，不额外等待；之后 8ms 内到的再攒成一批。
 *   持续输出时每 8ms 至多一条，人眼与 60Hz 刷新都分辨不出。
 *
 * 语义：
 * - 每个会话一份缓冲、一个定时器，互不阻塞；同一会话内字节顺序与到达顺序一致。
 * - 攒到 maxBytes 立即发出，单条消息与缓冲占用有上界。
 * - end(id)：先把残余发出去，再发结束标记（data 为空串）—— 与旧协议一致，结束标记之后不会再有数据。
 * - clear()：连接断了，丢弃所有残余（断线期间的输出旧代码同样直接丢，重连后浏览器重开终端会拿到整屏重绘）。
 */

const DEFAULT_DELAY_MS = 8;
const DEFAULT_MAX_BYTES = 64 * 1024;

/**
 * @param {object} opts
 * @param {(sessionId: string, base64: string) => void} opts.send 发出一条 pty_data（base64 的数据）
 * @param {number} [opts.delayMs]
 * @param {number} [opts.maxBytes] 缓冲到这么多字节（UTF-8）就立刻发
 * @param {Function} [opts.setTimer] 注入时钟用，默认 setTimeout
 * @param {Function} [opts.clearTimer] 默认 clearTimeout
 */
function createPtyOutputBatcher({
  send,
  delayMs = DEFAULT_DELAY_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  // sessionId → { chunks: Buffer[], bytes, timer }
  // timer 不为空 = 处于节流窗口内（刚发过一批），这期间来的数据只进缓冲。
  const states = new Map();

  function emit(sessionId, chunks) {
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    send(sessionId, buf.toString('base64'));
  }

  function flushBuffered(sessionId, st) {
    if (st.chunks.length === 0) return false;
    const chunks = st.chunks;
    st.chunks = [];
    st.bytes = 0;
    emit(sessionId, chunks);
    return true;
  }

  function onTimer(sessionId, st) {
    // 窗口里攒到了数据：发出去并再开一个窗口（持续输出时保持每 delayMs 一条）；
    // 没攒到：会话回到空闲，下一段输出又能立即发。
    if (flushBuffered(sessionId, st)) {
      st.timer = setTimer(() => onTimer(sessionId, st), delayMs);
    } else {
      st.timer = null;
      states.delete(sessionId);
    }
  }

  function push(sessionId, data) {
    const buf = Buffer.from(data);
    if (buf.length === 0) return;
    let st = states.get(sessionId);
    if (!st) {
      st = { chunks: [], bytes: 0, timer: null };
      states.set(sessionId, st);
    }
    if (!st.timer) {
      // 空闲状态下的第一段：立即发（回显不加延迟），并开启节流窗口
      emit(sessionId, [buf]);
      st.timer = setTimer(() => onTimer(sessionId, st), delayMs);
      return;
    }
    st.chunks.push(buf);
    st.bytes += buf.length;
    if (st.bytes >= maxBytes) flushBuffered(sessionId, st);
  }

  /** 会话的 PTY 结束：残余先发，再发结束标记。 */
  function end(sessionId) {
    const st = states.get(sessionId);
    if (st) {
      if (st.timer) clearTimer(st.timer);
      states.delete(sessionId);
      flushBuffered(sessionId, st);
    }
    send(sessionId, '');
  }

  /** 连接断开：丢弃全部残余、停掉所有定时器。 */
  function clear() {
    for (const st of states.values()) {
      if (st.timer) clearTimer(st.timer);
    }
    states.clear();
  }

  return { push, end, clear, pendingSessions: () => states.size };
}

module.exports = { createPtyOutputBatcher, DEFAULT_DELAY_MS, DEFAULT_MAX_BYTES };
