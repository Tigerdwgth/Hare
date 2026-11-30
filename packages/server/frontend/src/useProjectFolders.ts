import { useState, useCallback } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { isSameSession } from './session-key';

// 项目文件夹（跨开发机）：树与「会话 → 文件夹」的归属都记在 relay 上、按登录用户存
// （packages/server/session-folders.mts）。桌面版（Dashboard）与手机版（mobile/useRelay）共用这一个 hook。
//
// 数据怎么来：
//   · 树：relay 连上时、以及这个人的树每次变化后推一条 `project_folders`（全量，只有自己的）；
//   · 归属：relay 下发 active_sessions 时，每个会话的 `folderId` 就是这个人把它放进的文件夹（没归类为 null）。
//     所以这里只存树，归属跟着会话列表走 —— 桌面版归了类，手机版收到的列表里它已经在那个文件夹里。
//
// 没收到过 `project_folders`（旧 relay）时 available 为假，界面不显示文件夹这一层。
//
// 本地先改的取舍：改名、挪动、归类这类不产生新 id 的操作立刻反映到本地，relay 随后回推为准
// （被拒时 relay 也会把树原样重推一次，本地的改动因此被纠正）；新建、删除等回推。

/** 树上的一个文件夹（relay 推来的形态，与 session-folders.mts 的 FolderView 一致）。parentId 为 null = 根级。 */
export interface ProjectFolder {
  id: string;
  name: string;
  parentId: string | null;
}

/** relay → 浏览器：这个人的整棵树（全量，只有自己的）。 */
export interface ProjectFoldersMessage {
  type: 'project_folders';
  folders: ProjectFolder[];
}

/** 浏览器 → relay：这个 hook 会发出的五种请求。parentId / folderId 为 null = 根级 / 不归类。 */
export type ProjectFolderRequest =
  | { type: 'move_session'; machineId: string; sessionId: string; folderId: string | null }
  | { type: 'create_folder'; name: string; parentId: string | null }
  | { type: 'rename_folder'; folderId: string; newName: string }
  | { type: 'delete_folder'; folderId: string }
  | { type: 'move_folder'; folderId: string; parentId: string | null };

/** 会话列表里这个 hook 用到的字段：哪台机器上的哪个会话、归在哪个文件夹（没归类为 null）。 */
export interface FiledSession {
  machineId: string;
  sessionId: string;
  folderId?: string | null;
}

/** relay 推来的消息五花八门，只认 project_folders。 */
function isProjectFoldersMessage(msg: { type: string }): msg is ProjectFoldersMessage {
  return msg.type === 'project_folders';
}

/**
 * @param send 往 relay 发一条消息
 * @param setActiveSessions 会话列表的 setState（归类时本地先改用）
 */
export default function useProjectFolders<S extends FiledSession>(
  send: (msg: ProjectFolderRequest) => unknown,
  setActiveSessions: Dispatch<SetStateAction<S[]>>,
) {
  const [folders, setFolders] = useState<ProjectFolder[] | null>(null);   // null = relay 没推过

  /** 返回这条消息是不是归这里管 */
  const handleMessage = useCallback((msg: { type: string }): boolean => {
    if (!isProjectFoldersMessage(msg)) return false;
    setFolders(msg.folders || []);
    return true;
  }, []);

  /** 把会话放进文件夹；folderId 为空 = 从文件夹里拿出来（回到所在开发机的分组里）。 */
  const moveSession = useCallback((machineId: string, sessionId: string, folderId: string | null | undefined) => {
    const fid = folderId || null;
    send({ type: 'move_session', machineId, sessionId, folderId: fid });
    setActiveSessions(prev => prev.map(s => (isSameSession(s, machineId, sessionId) ? { ...s, folderId: fid } : s)));
  }, [send, setActiveSessions]);

  const createFolder = useCallback((name: string | null | undefined, parentId: string | null | undefined) => {
    send({ type: 'create_folder', name: String(name || '').trim() || '新文件夹', parentId: parentId || null });
  }, [send]);

  const renameFolder = useCallback((folderId: string, newName: string | null | undefined) => {
    const name = String(newName || '').trim();
    if (!name) return;
    send({ type: 'rename_folder', folderId, newName: name });
    setFolders(prev => (prev || []).map(f => (f.id === folderId ? { ...f, name } : f)));
  }, [send]);

  const deleteFolder = useCallback((folderId: string) => {
    send({ type: 'delete_folder', folderId });
  }, [send]);

  const moveFolder = useCallback((folderId: string, parentId: string | null | undefined) => {
    const pid = parentId || null;
    send({ type: 'move_folder', folderId, parentId: pid });
    setFolders(prev => (prev || []).map(f => (f.id === folderId ? { ...f, parentId: pid } : f)));
  }, [send]);

  return {
    available: folders !== null, folders,
    handleMessage, moveSession, createFolder, renameFolder, deleteFolder, moveFolder,
  };
}
