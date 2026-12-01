import { useTheme } from './theme';
import { useT } from './i18n/react';
import NewSessionPanel from './NewSessionPanel';
import { useDialogFocus } from './useDialogFocus';

type Machine = { machineId: string; defaultWorkDir?: string };
type Session = { machineId: string; folderId?: string | null; cwd: string; mtime?: number };

export function folderLaunchDirectory(folderId: string, machine: Machine, sessions: Session[]): string {
  const recent = sessions.filter(s => s.folderId === folderId && s.machineId === machine.machineId && s.cwd)
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0];
  return recent ? recent.cwd : machine.defaultWorkDir || '';
}

export default function FolderLaunch({ folderId, machines, sessions, sourceDirectory, initialCommand, onLaunch, onClose }: {
  folderId?: string; sourceDirectory?: { machineId: string; cwd: string }; initialCommand?: string[]; machines: Machine[]; sessions: Session[];
  onLaunch: (machineId: string, cwd: string, command: string[], folderId?: string) => void | Promise<void>;
  onClose: () => void;
}) {
  const T = useTheme();
  const t = useT();
  const ref = useDialogFocus(onClose);
  const title = folderId ? t('sessions.launchInFolder') : t('mobile.newSessionButton');
  return <div ref={ref} role="dialog" aria-modal="true" aria-label={title} style={{ position: 'fixed', inset: 0, zIndex: 1200, background: T.scrim, display: 'grid', placeItems: 'center' }}>
    <div className="hare-pop" style={{ width: 'min(460px, calc(100% - 32px))', maxHeight: '90dvh', overflowY: 'auto',
      background: T.material, backdropFilter: 'blur(16px)', color: T.textPrimary,
      padding: T.space4, borderRadius: T.radiusLg, border: `1px solid ${T.border}`, boxShadow: T.shadow }}>
      <h3 style={{ fontSize: T.fontTitle, margin: '0 0 12px 0' }}>{title}</h3>
      <NewSessionPanel machines={machines} sessions={sessions} T={T} initialCommand={machine => initialCommand && initialCommand[0] === 'vim' && sourceDirectory && sourceDirectory.machineId !== machine.machineId ? undefined : initialCommand}
        initialDirectory={machine => folderId ? folderLaunchDirectory(folderId, machine, sessions)
          : sourceDirectory && sourceDirectory.machineId === machine.machineId ? sourceDirectory.cwd : undefined}
        onCancel={onClose} onCreate={(mid, cwd, command) => onLaunch(mid, cwd, command, folderId)} />
    </div>
  </div>;
}
