// 浏览器 → 开发机的文件上传通道：大小检查、读文件、请求编号、发送、回执配对、断线处理，全在这一处。
//
// 三个入口共用它：桌面终端里粘贴 / 拖入（路径立刻敲进终端）、桌面输入框的附件（路径等回车再发）、
// 手机版（粘贴 / 拖入 / 相册）。原来三处各写一遍，断线处理已经分叉（2026-11-30 审查），
// 其中输入框附件那份在回执前断线时卡片永远「上传中」，回车也就永远发不出去。
// 「为什么要先落盘再敲路径」见 terminal-upload.js 顶部；开发机侧的落盘在 lib/ws-client.js 的 _saveUpload。
//
// ── 三条规矩 ──
//  · **连接在读完文件之后现取**。读一张大图要几百毫秒（手机上选图时页面还可能被切到后台），
//    期间 ws 可能已经重连过；拿开头那条旧连接 send，浏览器会静默丢掉。发之前再确认一次是 OPEN。
//  · **回执只会从发出请求的那条连接回来**（relay 只回给请求方）。所以回执监听挂在「发出去的那条」
//    连接上，而不是组件当前拿着的那条；那条连接一关，它上面还没等到回执的上传就再也等不到了，
//    当场按「可重试」的失败结案，不能让调用方一直等。
//  · **手机上没连上就先等一会儿**（waitMs）。拍照、选图时页面被切到后台，回来那一刻连接多半刚断、
//    正在重连，当场报「没连上」等于每次都要再选一遍。桌面的附件卡片自己有「重试」，不等。
//  · **一次只读一个文件**。一批 20MB 的图同时读，几份 base64 会同时摞在内存里；
//    排队读完一份、发出去，那份字符串就可以回收了。

import { expectReply } from './awaited-replies';
import { parseWsMessage } from './ws-message';
import { fileToBase64, DEFAULT_MAX_UPLOAD_MB } from './terminal-upload';
import { t } from './i18n';
import { describeServerMessage } from './i18n/server-errors';

/** 上传要用到的那一面 WebSocket（测试里是按规范状态机走的替身，见 dashboard-harness.js） */
export interface UploadSocket {
  readonly readyState: number;
  send(data: string): void;
  addEventListener(type: 'message' | 'close', listener: (event: Event) => void): void;
  removeEventListener(type: 'message' | 'close', listener: (event: Event) => void): void;
}

/**
 * 一次上传的结局。
 * retryable：文件本身没问题，是连接的事（没连上 / 开发机不在线 / 回执前断了），连上之后原样再传一次就行；
 * 读不出来、太大、开发机拒收的，再传也一样，不可重试。
 */
export type UploadResult =
  | { ok: true; path: string }
  | { ok: false; error: string; retryable: boolean };

export interface UploadJob {
  file: File;
  /** 开发机上落盘用的名字（截图这类剪贴板文件先经 inferFileName 补名） */
  name: string;
  machineId: string;
  sessionId: string;
  /** 恰好调用一次；transport 被 dispose 之后不再调用 */
  onResult: (result: UploadResult) => void;
  /** 轮到它时没连上，先等着 */
  onWait?: () => void;
}

export interface UploadTransport {
  /** 排队上传一个文件 */
  upload(job: UploadJob): void;
  /** 连接（重新）建好了：等着的接着传 */
  connected(): void;
  /** 还有没交结局的上传：排着队的、在读的、在等回执的 */
  busy(): boolean;
  /** 组件卸载：摘掉挂在各条连接上的监听，排着队的、在等回执的都不再回调 */
  dispose(): void;
}

const WS_OPEN = 1;
/** 每个终端面板一条上传通道，这里是还活着的那些 */
const transports = new Set<UploadTransport>();
/** 这个页面还有没传完的上传吗 */
export const uploading = () => [...transports].some(transport => transport.busy());
export const MAX_UPLOAD_BYTES = DEFAULT_MAX_UPLOAD_MB * 1024 * 1024;

/** 开发机的上传回执（lib/ws-client.js 的 file_uploaded） */
interface FileUploadedMessage {
  type: 'file_uploaded';
  uploadId: string;
  path?: string;
  error?: string;
  /** 开发机拒收时的稳定错误码（有词条时按当前语言显示，见 i18n/server-errors.ts） */
  code?: string;
  params?: Record<string, string | number>;
}

function isFileUploaded(msg: unknown): msg is FileUploadedMessage {
  return typeof msg === 'object' && msg !== null
    && (msg as { type?: unknown }).type === 'file_uploaded'
    && typeof (msg as { uploadId?: unknown }).uploadId === 'string';
}

function newUploadId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 回执 → 结局 */
export function resultFromReceipt(msg: Pick<FileUploadedMessage, 'path' | 'error' | 'code' | 'params'>): UploadResult {
  // relay 说开发机不在线：文件没问题，等它回来再传一次就行
  if (msg.error) return { ok: false, error: describeServerMessage(msg, msg.error), retryable: msg.code === 'machine_unavailable' };
  if (!msg.path) return { ok: false, error: t('terminal.uploadNoPath'), retryable: false };
  return { ok: true, path: msg.path };
}

/**
 * @param getSocket 现取当前连接（组件里是 () => wsRef.current）
 * @param options.waitMs 开始时没连上，从 upload() 起最多等多久；0 = 不等
 */
export function createUploadTransport(getSocket: () => UploadSocket | null | undefined, { waitMs = 0 } = {}): UploadTransport {
  /** uploadId → 发在哪条连接上、结局交给谁 */
  const pending = new Map<string, { socket: UploadSocket; onResult: (result: UploadResult) => void }>();
  /** 挂过监听的连接（上面还有在等回执的上传） */
  const watched = new Map<UploadSocket, { onMessage: (e: Event) => void; onClose: () => void }>();
  let queue: Promise<void> = Promise.resolve();
  let unsettled = 0;
  /** 让正在等连接的那一个接着走。一次只跑一个任务，所以最多一个在等 */
  let resume = () => {};
  let disposed = false;

  function unwatch(socket: UploadSocket) {
    const listeners = watched.get(socket);
    if (!listeners) return;
    socket.removeEventListener('message', listeners.onMessage);
    socket.removeEventListener('close', listeners.onClose);
    watched.delete(socket);
  }

  function settle(uploadId: string, result: UploadResult) {
    const entry = pending.get(uploadId);
    if (!entry) return;
    pending.delete(uploadId);
    if (![...pending.values()].some(p => p.socket === entry.socket)) unwatch(entry.socket);
    entry.onResult(result);
  }

  function watch(socket: UploadSocket) {
    if (watched.has(socket)) return;
    const onMessage = (e: Event) => {
      const msg = parseWsMessage(e);
      // 只认自己发起的 uploadId —— 同一会话的其它浏览器 / 其它面板也会收到各自的回执
      if (isFileUploaded(msg) && pending.has(msg.uploadId)) settle(msg.uploadId, resultFromReceipt(msg));
    };
    const onClose = () => {
      for (const [uploadId, entry] of [...pending]) {
        if (entry.socket === socket) settle(uploadId, { ok: false, error: t('terminal.uploadDisconnected'), retryable: true });
      }
      unwatch(socket);
    };
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    watched.set(socket, { onMessage, onClose });
  }

  const isOpen = (socket: UploadSocket | null | undefined): socket is UploadSocket => socket?.readyState === WS_OPEN;
  const offline = (): UploadResult => ({ ok: false, error: t('terminal.uploadOffline'), retryable: true });

  function waitForConnection(ms: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      resume = () => { clearTimeout(timer); resolve(); };
    });
  }

  async function readAndSend(job: UploadJob, deadline: number) {
    if (disposed) return;
    if (!isOpen(getSocket()) && Date.now() < deadline) {
      job.onWait?.();
      while (!disposed && !isOpen(getSocket()) && Date.now() < deadline) await waitForConnection(deadline - Date.now());
      if (disposed) return;
    }
    // 没连上就别花几百毫秒读一个注定发不出去的文件
    if (!isOpen(getSocket())) { job.onResult(offline()); return; }
    let data: string;
    try {
      data = await fileToBase64(job.file);
    } catch {
      if (!disposed) job.onResult({ ok: false, error: t('terminal.uploadReadFailed'), retryable: false });
      return;
    }
    if (disposed) return;
    const socket = getSocket();   // 读文件期间可能已经重连过：现取，再确认一次
    if (!isOpen(socket)) { job.onResult(offline()); return; }
    const uploadId = newUploadId();
    watch(socket);
    pending.set(uploadId, { socket, onResult: job.onResult });
    expectReply(socket, uploadId);
    socket.send(JSON.stringify({
      type: 'upload_file', machineId: job.machineId, sessionId: job.sessionId, uploadId, name: job.name, data,
    }));
  }

  const transport: UploadTransport = {
    upload(job) {
      if (disposed) return;
      if (job.file.size > MAX_UPLOAD_BYTES) {
        job.onResult({ ok: false, error: t('terminal.uploadTooLarge', { mb: DEFAULT_MAX_UPLOAD_MB }), retryable: false });
        return;
      }
      const deadline = Date.now() + waitMs;
      unsettled += 1;
      const tracked: UploadJob = { ...job, onResult: result => { unsettled -= 1; job.onResult(result); } };
      // 一个任务抛了，后面排着的照样要跑：被拒的 promise 上再 .then，回调根本不会执行，整条队列从此哑掉
      queue = queue.then(() => readAndSend(tracked, deadline)).catch((err: unknown) => { console.error('[upload] 上传出错', err); });
    },
    connected: () => resume(),
    busy: () => unsettled > 0,
    dispose() {
      disposed = true;
      resume();
      for (const socket of [...watched.keys()]) unwatch(socket);
      pending.clear();
      transports.delete(transport);
    },
  };
  transports.add(transport);
  return transport;
}
