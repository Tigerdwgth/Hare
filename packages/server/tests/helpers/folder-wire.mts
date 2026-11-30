// packages/server/tests/helpers/folder-wire.mts
// 项目文件夹几份测试共用的消息类型与取数小工具：
// session-folders.test.mts、session-folders-relay.test.mts 与根目录的 tests/session-folders-e2e.test.mts。
// 只描述这些用例会看的字段，不是 relay 协议的完整定义。
import assert from 'node:assert/strict';
import type { FolderView } from '../../session-folders.mts';

/** 开发机上报 / relay 下发的会话行。下发时 folderId 是这个人把它放进的文件夹（没归类为 null）。 */
export interface SessionRow {
  sessionId: string;
  folderId?: string | null;
}

/** relay 发给浏览器或开发机的一条消息。 */
export interface WireMessage {
  type: string;
  machineId?: string;
  folders?: FolderView[];
  sessions?: SessionRow[];
  machines?: { machineId: string }[];
  error?: string;
  newSessionId?: string;
}

/** { sessionId: folderId } —— 一台机器上每个会话在哪个文件夹。 */
export type Filing = Record<string, string | null | undefined>;

/** 树里叫这个名字的文件夹；没有就让用例失败。 */
export function named(tree: FolderView[], name: string): FolderView {
  const folder = tree.find((f) => f.name === name);
  assert.ok(folder, `树里没有「${name}」`);
  return folder;
}

/** 这批消息里最近一次 project_folders 带的树；一次都没收到过返回 undefined。 */
export function lastTreeIn(messages: WireMessage[]): FolderView[] | undefined {
  return messages.filter((m) => m.type === 'project_folders').at(-1)?.folders;
}

/** 这批消息里某台机器最近一次 active_sessions 的归类；一次都没收到过返回 null。 */
export function filingIn(messages: WireMessage[], machineId: string): Filing | null {
  const sessions = messages.filter((m) => m.type === 'active_sessions' && m.machineId === machineId).at(-1)?.sessions;
  return sessions ? Object.fromEntries(sessions.map((s) => [s.sessionId, s.folderId])) : null;
}
