// 项目文档面板与开发机之间的请求（消息格式见 docs/project-docs.md），包成返回 Promise 的函数，都按 requestId 配对：
//   listDocs  → list_project_docs / project_docs
//   readFile  → read_file / file_content
//   request   → 其余的：list_dir、show_*、read_project_asset、site_grant、site_changes。只有面板用的写在 doc-store.ts，不进首屏
import { useMemo, useState } from 'react';
import { expectReply } from '../awaited-replies';
import { parseWsMessage } from '../ws-message';
import { t } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';

const DEFAULT_TIMEOUT_MS = 15_000;

/** 回执里给人看的错误：认识的 code 按当前语言，否则开发机 / relay 的原文（i18n/server-errors.ts） */
const serverError = (msg) => describeServerMessage(msg, msg.error);
/** 旧的开发机读不到文件时只给系统的原话（ENOENT: no such file…），不带 code */
const codeOf = (msg) => msg.code ?? (/^ENOENT\b/.test(msg.error) ? 'file_not_found' : undefined);

let nextRequest = 0;
/** 浏览器内唯一、别人猜不到的请求号（relay 按它把回执配对回来）。 */
export function newRequestId() {
  const random = crypto.getRandomValues(new Uint32Array(2));
  return `doc-${++nextRequest}-${random[0].toString(36)}${random[1].toString(36)}`;
}

/**
 * @param {WebSocket|null} ws 与 relay 的连接；null（还没连上）时所有请求直接失败
 * @param {{ timeoutMs?: number, owner?: object }} [opts] owner：读过的文档留在谁名下（doc-store.ts），重连换了客户端还是同一个
 */
export function createDocClient(ws, { timeoutMs = DEFAULT_TIMEOUT_MS, owner = {} } = {}) {
  const byRequestId = new Map();   // requestId → { resolve, reject, timer }
  function settle(key, fn) {
    const pending = byRequestId.get(key);
    if (!pending) return;
    byRequestId.delete(key);
    clearTimeout(pending.timer);
    fn(pending);
  }

  function onMessage(event) {
    const msg = parseWsMessage(event);
    if (!msg) return;
    if (msg.type === 'project_docs' || msg.type === 'dir_entries' || msg.type === 'project_asset' || msg.type === 'site_granted' || msg.type === 'file_content' || msg.type === 'show_result' || msg.type === 'show_state') {
      settle(msg.requestId, (p) => ((msg.error || (msg.type === 'show_result' && msg.code)) ? p.reject(Object.assign(new Error(serverError({ ...msg, code: codeOf(msg) })), { code: codeOf(msg) })) : p.resolve(msg)));
    } else if (msg.type === 'site_changes_result') {
      // 凭据过期 / 作废只带 code、没有 error：照常交回去，由调用方去换一张新的
      settle(msg.requestId, (p) => (msg.error ? p.reject(new Error(serverError(msg))) : p.resolve(msg)));
    }
  }
  // 连接断了：还在等的请求全部按失败结束（重连后是一条新连接、一个新的客户端）
  function onClose() {
    for (const pending of byRequestId.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(t('docs.disconnected')));
    }
    byRequestId.clear();
  }
  ws?.addEventListener('message', onMessage);
  ws?.addEventListener('close', onClose);

  /**
   * 发一条请求并登记等回执。连接没开、发不出去直接失败；到点没回也失败，不让界面一直转圈。
   * @param {object} payload
   * @returns {Promise<any>}
   */
  function request(payload) {
    return new Promise((resolve, reject) => {
      if (ws?.readyState !== WebSocket.OPEN) {
        reject(new Error(t('docs.notConnected')));
        return;
      }
      const requestId = newRequestId();
      const timer = setTimeout(() => {
        byRequestId.delete(requestId);
        reject(new Error(t('docs.noResponse')));
      }, timeoutMs);
      byRequestId.set(requestId, { resolve, reject, timer });
      // read_file / read_project_asset / list_project_docs：回来的可能有好几 MB。show_*、site_* 都很小，旧 relay 还不回
      if (/^(read|list)_/.test(payload.type)) expectReply(ws, requestId);
      ws.send(JSON.stringify({ ...payload, requestId }));
    });
  }

  return {
    ws,
    owner,
    /** 任意一条带回执的请求（show_*、read_project_asset、site_grant、site_changes……）。 */
    request,
    /** A terminal candidate is clickable only when the connected machine confirms the path. */
    probeShow(session, target) {
      return request({ type: 'show_probe', ...session, target }).then(result => result.item.target, () => null);
    },
    /**
     * 项目的核心文档清单。带 knownHash（上次回执里的 hash）时，开发机清单没变只回 { unchanged: true, hash }。
     * 旧版 relay / daemon 不认 knownHash，照回整份（没有 hash 字段）。
     * @returns {Promise<{ root: string, git: boolean, docs: object[], capsHit: object[], limits: object, gitError?: string, hash?: string }
     *   | { unchanged: true, hash: string }>}
     */
    listDocs(machineId, cwd, { knownHash } = {}) {
      return request({ type: 'list_project_docs', machineId, cwd, ...(typeof knownHash === 'string' && { knownHash }) });
    },

    /**
     * 读文档正文。带 knownMtime 时，文件没变只回 { unchanged: true }。
     * @param {string} machineId
     * @param {string} path
     * @param {{ knownMtime?: number, includeProjectRoot?: boolean, sessionId?: string }} [opts]
     * @returns {Promise<{ content?: string, unchanged?: boolean, mtime?: number, size?: number }>}
     */
    readFile(machineId, path, { knownMtime, includeProjectRoot = false, sessionId } = {}) {
      return request({
        type: 'read_file', machineId, path,
        ...(sessionId && { sessionId }),
        ...(includeProjectRoot && { includeProjectRoot: true }),
        ...(typeof knownMtime === 'number' ? { knownMtime } : {}),
      });
    },
  };
}

/** 跟着连接走的文档客户端：重连换了 WebSocket 就换一个新的（旧连接关闭时它自己把没等到的请求结束掉）。 */
export function useDocClient(ws) {
  const [owner] = useState(() => ({}));
  return useMemo(() => createDocClient(ws, { owner }), [ws, owner]);
}
