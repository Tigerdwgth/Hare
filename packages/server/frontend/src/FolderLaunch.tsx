import { useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { shortMachineId } from './machine-name';
import NewSessionPanel from './NewSessionPanel';

type Machine = { machineId: string; defaultWorkDir?: string };
type Session = { machineId: string; folderId?: string | null; cwd: string; mtime?: number };

export function folderLaunchDirectory(folderId: string, machine: Machine, sessions: Session[]): string {
  const recent = sessions.filter(s => s.folderId === folderId && s.machineId === machine.machineId && s.cwd)
    .sort((a, b) => (b.mtime || 0) - (a.mtime || 0))[0];
  return recent ? recent.cwd : machine.defaultWorkDir || '';
}

export default function FolderLaunch({ folderId, machines, sessions, onLaunch, onClose }: {
  folderId: string; machines: Machine[]; sessions: Session[];
  onLaunch: (machineId: string, cwd: string, command: string[], folderId: string) => void;
  onClose: () => void;
}) {
  const T = useTheme();
  const t = useT();
  const [machineId, setMachineId] = useState(machines.length ? machines[0].machineId : '');
  const machine = machines.find(m => m.machineId === machineId);
  return <div role="dialog" aria-label={t('sessions.launchInFolder')} style={{ position: 'fixed', inset: 0, zIndex: 1200, background: '#0008', display: 'grid', placeItems: 'center' }}>
    <div style={{ width: 'min(440px, 96vw)', maxHeight: '90vh', overflowY: 'auto', background: T.bgCard, color: T.textPrimary, padding: 16, borderRadius: T.radiusSm }}>
      <h3>{t('sessions.launchInFolder')}</h3>
      <select aria-label={t('dashboard.pickMachine')} value={machineId} onChange={e => setMachineId(e.target.value)} style={{ width: '100%', padding: 10 }}>
        {machines.map(m => <option key={m.machineId} value={m.machineId}>{shortMachineId(m.machineId)}</option>)}
      </select>
      {machine ? <NewSessionPanel key={machineId} machine={machine} T={T} cwdSuggestions={[]}
        initialCwd={folderLaunchDirectory(folderId, machine, sessions)} onCancel={onClose}
        onCreate={(mid, cwd, command) => { onLaunch(mid, cwd, command, folderId); onClose(); }} />
        : <><p>{t('mobile.noOnlineMachines')}</p><button onClick={onClose}>{t('common.cancel')}</button></>}
    </div>
  </div>;
}
