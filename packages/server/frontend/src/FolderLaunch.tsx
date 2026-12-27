import { useContext, useLayoutEffect, type ComponentProps } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';
import NewSessionPanel from './NewSessionPanel';
import { useDialogFocus } from './useDialogFocus';
import { OVERLAY } from './layers';
import { useDefaultFolderChoice } from './useDefaultFolderChoice';
import { isTouchOnlyDevice } from './input-device';
import { Docs, type FolderDocsContext } from './docs/FolderDocsProvider';

type Machine = { machineId: string; defaultWorkDir?: string };
type Session = { machineId: string; folderId?: string | null; cwd: string; mtime?: number };
type DefaultFolder = { id: string; label: string };

/** 项目页上有这台机器的目录就开在那里，没有才跟着最近的会话走：它多半是在主目录里起的。 */
export function folderLaunchDirectory(folderId: string, machine: Machine, sessions: Session[], folders?: FolderDocsContext['folders']): string {
  const root = folders?.find(f => f.id === folderId)?.roots?.find(r => r.machineId === machine.machineId);
  if (root) return root.path;
  const recent = sessions.filter(s => s.folderId === folderId && s.machineId === machine.machineId && s.cwd)
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0];
  return recent ? recent.cwd : machine.defaultWorkDir || '';
}

/**
 * 新建会话默认归入的文件夹（当前选中会话所在的那个，见 folder-tree.js 的 launchDefaultFolder）：默认勾上，可以取消。
 * 只决定新会话归到哪个文件夹，不改它的工作目录。
 */
function DefaultFolderOption({ folder, checked, onChange }: { folder: DefaultFolder; checked: boolean; onChange: (checked: boolean) => void }) {
  const T = useTheme();
  const t = useT();
  return <label className="launch-default-folder" style={{ display: 'flex', alignItems: 'center', gap: 6, margin: '0 0 10px', minWidth: 0,
    fontSize: '0.8rem', color: T.textSecondary, cursor: 'pointer' }}>
    <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
    <Icon name="folder" size={14} />
    <span title={folder.label} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
      {t('sessions.fileIntoFolder', { path: folder.label })}
    </span>
  </label>;
}

/** 手机列表里的新建会话面板：默认归到当前选中会话所在的文件夹（可以取消勾选），与对话框一致。只决定归类、不改目录。 */
export function NewSessionWithFolder({ defaultFolder, onCreate, ...panel }: Omit<ComponentProps<typeof NewSessionPanel>, 'onCreate'> & {
  defaultFolder?: DefaultFolder | null; onCreate: (machineId: string, cwd: string, command: string[], folderId?: string) => void | Promise<void>;
}) {
  const { fileInto, setFileInto, target } = useDefaultFolderChoice(defaultFolder);
  return <div style={{ padding: '8px 12px' }}>
    {defaultFolder && <DefaultFolderOption folder={defaultFolder} checked={fileInto} onChange={setFileInto} />}
    <NewSessionPanel {...panel} onCreate={(mid, cwd, command) => (target ? onCreate(mid, cwd, command, target) : onCreate(mid, cwd, command))} />
  </div>;
}

export default function FolderLaunch({ folderId, defaultFolder, machines, sessions, sourceDirectory, initialCommand, onLaunch, onClose }: {
  folderId?: string; defaultFolder?: DefaultFolder | null; sourceDirectory?: { machineId: string; cwd: string }; initialCommand?: string[]; machines: Machine[]; sessions: Session[];
  onLaunch: (machineId: string, cwd: string, command: string[], folderId?: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const T = useTheme();
  const t = useT();
  const ref = useDialogFocus(onClose), folders = useContext(Docs)?.folders;
  // 打开就能改目录、回车启动。手机和平板上不抢：会弹出键盘
  useLayoutEffect(() => {
    if (isTouchOnlyDevice()) return;
    const directory = ref.current!.querySelector<HTMLInputElement>('input[name=cwd]');   // 没有在线开发机时没有这一栏
    directory?.focus();
    directory?.select();
  }, [ref]);
  const { fileInto, setFileInto, target: defaultTarget } = useDefaultFolderChoice(defaultFolder);
  const title = folderId ? t('sessions.launchInFolder') : t('mobile.newSessionButton');
  // 从文件夹的 + 起的会话一定归到那个文件夹；一般的新建会话按勾选归到默认文件夹
  const target = folderId ?? defaultTarget;
  // 点遮罩不关：填到一半的目录会跟着没了
  return <div ref={ref} role="dialog" aria-modal="true" aria-label={title} style={{ ...OVERLAY, zIndex: 1200, background: T.scrim, display: 'grid', placeItems: 'center' }}>
    <div className="hare-pop" style={{ width: 'min(460px, calc(100% - 32px))', maxHeight: 'calc(var(--app-height) * 0.9)', overflowY: 'auto',
      background: T.material, backdropFilter: 'blur(16px)', color: T.textPrimary,
      padding: T.space4, borderRadius: T.radiusLg, border: `1px solid ${T.border}`, boxShadow: T.shadow }}>
      <h3 style={{ fontSize: T.fontTitle, margin: '0 0 12px 0' }}>{title}</h3>
      {!folderId && defaultFolder && <DefaultFolderOption folder={defaultFolder} checked={fileInto} onChange={setFileInto} />}
      <NewSessionPanel machines={machines} sessions={sessions} T={T} initialCommand={machine => initialCommand && initialCommand[0] === 'vim' && sourceDirectory && sourceDirectory.machineId !== machine.machineId ? undefined : initialCommand}
        initialDirectory={machine => folderId ? folderLaunchDirectory(folderId, machine, sessions, folders)
          : sourceDirectory && sourceDirectory.machineId === machine.machineId ? sourceDirectory.cwd : undefined}
        onCancel={onClose} onCreate={(mid, cwd, command) => onLaunch(mid, cwd, command, target)} />
    </div>
  </div>;
}
