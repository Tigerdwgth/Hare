import { useState, useCallback, useEffect, useRef } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { isSameSession } from './session-key';
import { t } from './i18n';
import { sendOrNotify, type Notify } from './session-action-feedback';

// 项目文件夹（跨开发机）：树与「会话 → 文件夹」的归属都记在 relay 上、按登录用户存
// （packages/server/session-folders.mts）。接在 useRelay.js 上，两个页面共用。
//
// 数据怎么来：
//   · 树：relay 连上时、以及这个人的树每次变化后推一条 `project_folders`（全量，只有自己的）；
//   · 归属：relay 下发 active_sessions 时，每个会话的 `folderId` 就是这个人把它放进的文件夹（没归类为 null）。
//     所以这里只存树，归属跟着会话列表走 —— 桌面版归了类，手机版收到的列表里它已经在那个文件夹里。
//
// 没收到过 `project_folders`（旧 relay）时 available 为假，界面不显示文件夹这一层。能力按**每条连接**认：
// relay 在每条连接上先发 whoami、再发 project_folders、再发 session_list，所以一条连接上收到 whoami 之后、
// 先到的是 session_list 就说明这次连上的是旧 relay（比如 relay 回退了），文件夹这一层跟着收起来，
// 不会留着一个点了没反应的旧入口。
//
// 本地先改的取舍：改名、挪动、归类这类不产生新 id 的操作立刻反映到本地，relay 随后回推为准
// （被拒、落盘失败时 relay 会把权威的树和那台机器的会话重推给这个页面，本地的改动因此被纠正）；新建、删除等回推。
// 没发出去（断线中，send 返回 false）的操作本地一律不改，并提示没连上。

/** 树上的一个文件夹（relay 推来的形态，与 session-folders.mts 的 FolderView 一致）。parentId 为 null = 根级。 */
export interface ProjectFolder {
  panel?: import('./FolderProjectPanel').FolderPanelData;
  pinnedOrder?: number;
  id: string;
  name: string;
  parentId: string | null;
}

/** relay → 浏览器：这个人的整棵树（全量，只有自己的）。 */
/** 正在命名的新文件夹：建在哪个文件夹下面（null = 最外层）。 */
export interface FolderDraft { parentId: string | null }

export interface ProjectFoldersMessage {
  type: 'project_folders';
  folders: ProjectFolder[];
}

/** 浏览器 → relay：这个 hook 会发出的请求。parentId / folderId 为 null = 根级 / 不归类。 */
export type ProjectFolderRequest =
  | { type: 'move_session'; machineId: string; sessionId: string; folderId: string | null; position?: number }
  | { type: 'pin_in_folder'; machineId: string; sessionId: string; pinned: boolean }
  | { type: 'create_folder'; name: string; parentId: string | null }
  | { type: 'rename_folder'; folderId: string; newName: string }
  | { type: 'delete_folder'; folderId: string }
  | { type: 'pin_folder'; folderId: string; pinned: boolean; position?: number }
  | { type: 'move_folder'; folderId: string; parentId: string | null; position?: number };

/** 会话列表里这个 hook 用到的字段：哪台机器上的哪个会话、归在哪个文件夹（没归类为 null）。 */
export interface FiledSession {
  machineId: string;
  sessionId: string;
  folderId?: string | null;
  /** 它是所在文件夹里置顶的那一个（每个文件夹至多一个） */
  folderPinned?: boolean;
}

/** relay 推来的消息五花八门，只认 project_folders。 */
function isProjectFoldersMessage(msg: { type: string }): msg is ProjectFoldersMessage {
  return msg.type === 'project_folders';
}

/**
 * @param send 往 relay 发一条消息；返回 false = 没连上、没发出去
 * @param setActiveSessions 会话列表的 setState（归类时本地先改用）
 */
export default function useProjectFolders<S extends FiledSession>(
  send: (msg: ProjectFolderRequest) => boolean,
  setActiveSessions: Dispatch<SetStateAction<S[]>>,
  notify: Notify,
) {
  const [folders, setFolders] = useState<ProjectFolder[] | null>(null);   // null = relay 没推过
  // 这条连接收到 whoami 之后还没见到 project_folders（见文件头：先到 session_list = 旧 relay）
  const awaitingTree = useRef(false);

  /** 返回这条消息是不是归这里管（whoami / session_list 只是看一眼，照样交给后面的处理） */
  const handleMessage = useCallback((msg: { type: string }): boolean => {
    if (msg.type === 'whoami') {
      awaitingTree.current = true;
      return false;
    }
    if (msg.type === 'session_list' && awaitingTree.current) {
      awaitingTree.current = false;
      setFolders(null);
      return false;
    }
    if (!isProjectFoldersMessage(msg)) return false;
    awaitingTree.current = false;
    setFolders(msg.folders || []);
    return true;
  }, []);

  const request = useCallback((msg: ProjectFolderRequest) => sendOrNotify(send, notify, msg), [send, notify]);

  /** 把会话放进文件夹；folderId 为空 = 从文件夹里拿出来（回到所在开发机的分组里）。 */
  const moveSession = useCallback((machineId: string, sessionId: string, folderId: string | null | undefined, position?: number) => {
    const fid = folderId || null;
    if (!request({ type: 'move_session', machineId, sessionId, folderId: fid, ...(position === undefined ? {} : { position }) })) return;
    // 离开原文件夹时文件夹内置顶跟着取消（relay 同样处理）；在同一个文件夹里换位置不影响
    setActiveSessions(prev => prev.map(s => (isSameSession(s, machineId, sessionId)
      ? { ...s, folderId: fid, pinnedAt: undefined, ...(s.folderId === fid ? {} : { folderPinned: undefined }) } : s)));
  }, [request, setActiveSessions]);

  /** 在会话所在的文件夹里置顶 / 取消置顶；每个文件夹只置顶一个，置顶别的会话就把原来的换下来。 */
  const pinInFolder = useCallback((machineId: string, sessionId: string, pinned: boolean) => {
    if (!request({ type: 'pin_in_folder', machineId, sessionId, pinned })) return;
    setActiveSessions(prev => {
      const folderId = prev.find(s => isSameSession(s, machineId, sessionId))?.folderId;
      return prev.map(s => (isSameSession(s, machineId, sessionId) ? { ...s, folderPinned: pinned || undefined }
        : pinned && s.folderPinned && s.folderId === folderId ? { ...s, folderPinned: undefined } : s));
    });
  }, [request, setActiveSessions]);

  // 正在命名、还没建出来的文件夹（侧栏里的一行输入框）：先起名再建，连点「新建」也只有这一行，不会一下建出一堆
  const [draft, setDraft] = useState<FolderDraft | null>(null);
  const startCreateFolder = useCallback((parentId: string | null | undefined) => setDraft({ parentId: parentId || null }), []);
  const cancelCreateFolder = useCallback(() => setDraft(null), []);

  /** 返回有没有发出去：没发出去时命名的那一行（手机上是面板）留着，起好的名字不丢 */
  const createFolder = useCallback((name: string | null | undefined, parentId: string | null | undefined): boolean => {
    const sent = request({ type: 'create_folder', name: String(name || '').trim() || t('sessions.newFolderName'), parentId: parentId || null });
    if (sent) setDraft(null);
    return sent;
  }, [request]);

  const foldersRef = useRef(folders);
  useEffect(() => { foldersRef.current = folders; }, [folders]);
  /** 返回有没有办成；名字没改（点开又点到别处）不发请求，算办成 */
  const renameFolder = useCallback((folderId: string, newName: string | null | undefined): boolean => {
    const name = String(newName || '').trim();
    if (!name || foldersRef.current?.some(f => f.id === folderId && f.name === name)) return true;
    if (!request({ type: 'rename_folder', folderId, newName: name })) return false;
    setFolders(prev => (prev || []).map(f => (f.id === folderId ? { ...f, name } : f)));
    return true;
  }, [request]);

  const deleteFolder = useCallback((folderId: string) => {
    request({ type: 'delete_folder', folderId });
  }, [request]);

  const moveFolder = useCallback((folderId: string, parentId: string | null | undefined, position?: number) => {
    const pid = parentId || null;
    if (!request({ type: 'move_folder', folderId, parentId: pid, ...(position === undefined ? {} : { position }) })) return;
    setFolders(prev => (prev || []).map(f => (f.id === folderId ? { ...f, parentId: pid } : f)));
  }, [request]);

  const pinFolder = useCallback((folderId: string, pinned: boolean, position?: number) => {
    request({ type: 'pin_folder', folderId, pinned, ...(position === undefined ? {} : { position }) });
  }, [request]);

  return {
    available: folders !== null, folders, draft,
    handleMessage, moveSession, pinInFolder, startCreateFolder, cancelCreateFolder, createFolder, renameFolder, deleteFolder, moveFolder, pinFolder,
    /** 会话列表和它的菜单要的那几样，两个页面都原样传下去 */
    actions: {
      onMoveSession: moveSession, onPinInFolder: pinInFolder, onCreateFolder: createFolder, onRenameFolder: renameFolder,
      onDeleteFolder: deleteFolder, onMoveFolder: moveFolder, onPinFolder: pinFolder,
    },
  };
}
