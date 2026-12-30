import type { ComponentProps } from 'react';
import { useTerminalLink } from '../composer-session';
import { useReadSessionCompletion } from '../useReadSessionCompletion';
import MobileHeader from './MobileHeader';

type Link = Parameters<typeof useTerminalLink>;
type Read = Parameters<typeof useReadSessionCompletion>;

/** 一个会话的顶栏，左右分屏时每半一条，各看各的连接。它的终端看得见时（reading），做完的事就算看过了。 */
export default function MobileHalfHeader({ terminal, session, sessions, machines, connection, reported, reading, send, ...header }: Omit<ComponentProps<typeof MobileHeader>, 'link' | 'session' | 'machineId'> & {
  terminal: Link[0]; session?: ComponentProps<typeof MobileHeader>['session'] & Read[0];
  sessions: Link[1]; machines: Link[2]; connection: Link[3]; reported: Link[4];
  reading: boolean; send: Read[2];
}) {
  const link = useTerminalLink(terminal, sessions, machines, connection, reported);
  useReadSessionCompletion(session, reading && link.connected, send);
  return <MobileHeader {...header} machineId={terminal?.machineId} session={session} link={link} />;
}
