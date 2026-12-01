// 项目文档面板与开发机之间的三种请求（消息格式见 docs/project-docs.md），包成返回 Promise 的函数：
//   listDocs  → list_project_docs / project_docs（按 requestId 配对）
//   readAsset → read_project_asset / project_asset（按 requestId 配对）
//   readFile  → read_file / file_content（按 machineId + path 配对，沿用文件浏览器原有的协议）
//   grantSite / siteChanges → site_grant / site_granted、site_changes / site_changes_result（直接浏览 HTML 看板，按 requestId 配对）
// 一条 WebSocket 连接只建一个（useDocClient）：relay 对同一路径的 read_file 只回一次，
// 所以同一路径的读取要在这里排队，不能让两个组件各发各的。
import { useMemo } from 'react';
import { parseWsMessage } from '../ws-message';
import { t } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';

const DEFAULT_TIMEOUT_MS = 15_000;

/** 回执里给人看的错误：认识的 code 按当前语言，否则开发机 / relay 的原文（i18n/server-errors.ts） */
const serverError = (msg) => describeServerMessage(msg, msg.error);

let nextRequest = 0;
/** 浏览器内唯一、别人猜不到的请求号（relay 按它把回执配对回来）。 */
function newRequestId() {
  const random = crypto.getRandomValues(new Uint32Array(2));
  return `doc-${++nextRequest}-${random[0].toString(36)}${random[1].toString(36)}`;
}

/**
 * @param {WebSocket|null} ws 与 relay 的连接；null（还没连上）时所有请求直接失败
 * @param {{ timeoutMs?: number }} [opts]
 */
export function createDocClient(ws, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const byRequestId = new Map();   // requestId → { resolve, reject, timer }
  const byFile = new Map();        // `${machineId}\0${path}` → { resolve, reject, timer }
  const fileQueues = new Map();    // 同上的键 → 排在最后的那次读取

  const fileKey = (machineId, path) => `${machineId}\0${path}`;

  function settle(map, key, fn) {
    const pending = map.get(key);
    if (!pending) return;
    map.delete(key);
    clearTimeout(pending.timer);
    fn(pending);
  }

  function onMessage(event) {
    const msg = parseWsMessage(event);
    if (!msg) return;
    if (msg.type === 'project_docs' || msg.type === 'project_asset' || msg.type === 'site_granted') {
      settle(byRequestId, msg.requestId, (p) => (msg.error ? p.reject(Object.assign(new Error(serverError(msg)), { code: msg.code })) : p.resolve(msg)));
    } else if (msg.type === 'site_changes_result') {
      // 凭据过期 / 作废只带 code、没有 error：照常交回去，由调用方去换一张新的
      settle(byRequestId, msg.requestId, (p) => (msg.error ? p.reject(new Error(serverError(msg))) : p.resolve(msg)));
    } else if (msg.type === 'file_content') {
      settle(byFile, fileKey(msg.machineId, msg.path), (p) => (msg.error ? p.reject(new Error(serverError(msg))) : p.resolve(msg)));
    }
  }
  // 连接断了：还在等的请求全部按失败结束（重连后是一条新连接、一个新的客户端）
  function onClose() {
    for (const map of [byRequestId, byFile]) {
      for (const pending of map.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(t('docs.disconnected')));
      }
      map.clear();
    }
  }
  ws?.addEventListener('message', onMessage);
  ws?.addEventListener('close', onClose);

  /** 发一条请求并登记等回执。连接没开、发不出去直接失败；到点没回也失败，不让界面一直转圈。 */
  function request(map, key, payload) {
    return new Promise((resolve, reject) => {
      if (ws?.readyState !== WebSocket.OPEN) {
        reject(new Error(t('docs.notConnected')));
        return;
      }
      const timer = setTimeout(() => {
        map.delete(key);
        reject(new Error(t('docs.noResponse')));
      }, timeoutMs);
      map.set(key, { resolve, reject, timer });
      ws.send(JSON.stringify(payload));
    });
  }

  return {
    ws,
    /**
     * 项目的核心文档清单。
     * @returns {Promise<{ root: string, git: boolean, docs: object[], capsHit: object[], limits: object, gitError?: string }>}
     */
    listDocs(machineId, cwd) {
      const requestId = newRequestId();
      return request(byRequestId, requestId, { type: 'list_project_docs', machineId, cwd, requestId });
    },

    /**
     * 文档引用的图片 / 样式 / 脚本，拼成 data: URL。
     * @param {string} cwd 用来定项目根的目录（开发机按它现算，根外的文件不给）
     * @returns {Promise<string>}
     */
    async readAsset(machineId, cwd, path) {
      const requestId = newRequestId();
      const r = await request(byRequestId, requestId, { type: 'read_project_asset', machineId, cwd, path, requestId });
      return `data:${r.mime};base64,${r.data}`;
    },

    /**
     * 直接浏览：为开发机上的一个 html（或目录）申请预览凭据。开发机按 cwd（会话所在目录）定项目根，文件不在那个项目里就按文件所在目录定。
     * 失败时 Error 带 code（offline / machine_outdated / forbidden / not_found …）。
     * @returns {Promise<{ token: string, url: string, base: string, root: string, rel: string, expiresAt: number, ttlMs: number }>}
     */
    grantSite(machineId, { path, cwd, sessionId, annotated } = {}) {
      const requestId = newRequestId();
      return request(byRequestId, requestId, {
        type: 'site_grant', ...(annotated ? { annotated:true } : {}), machineId, path, requestId,
        ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}),
      });
    },

    /**
     * 这张预览凭据取过的文件里哪些变了（报过的不再报）。凭据过期 / 作废时回执带 code（expired / revoked / invalid）。
     * @returns {Promise<{ changed: string[], page?: string | null, tracked?: number, code?: string }>}
     */
    siteChanges(machineId, token) {
      const requestId = newRequestId();
      return request(byRequestId, requestId, { type: 'site_changes', machineId, token, requestId });
    },

    /**
     * 读文档正文。带 knownMtime 时，文件没变只回 { unchanged: true }。
     * @returns {Promise<{ content?: string, unchanged?: boolean, mtime?: number, size?: number }>}
     */
    readFile(machineId, path, { knownMtime } = {}) {
      const key = fileKey(machineId, path);
      const read = () => request(byFile, key, {
        type: 'read_file', machineId, path,
        ...(typeof knownMtime === 'number' ? { knownMtime } : {}),
      });
      // 同一路径排队：前一次不管成败，结束了才发下一次
      const queued = (fileQueues.get(key) || Promise.resolve()).then(read, read);
      fileQueues.set(key, queued);
      const clear = () => { if (fileQueues.get(key) === queued) fileQueues.delete(key); };
      queued.then(clear, clear);
      return queued;
    },
  };
}

/** 跟着连接走的文档客户端：重连换了 WebSocket 就换一个新的（旧连接关闭时它自己把没等到的请求结束掉）。 */
export function useDocClient(ws) {
  return useMemo(() => createDocClient(ws), [ws]);
}
