import type { ComponentProps } from 'react';
import { useTerminalLink } from '../composer-session';
import { TerminalHeading } from '../TerminalHeading';
import { useReadSessionCompletion } from '../useReadSessionCompletion';

type Link = Parameters<typeof useTerminalLink>;
type Read = Parameters<typeof useReadSessionCompletion>;

/** 屏幕上一个会话的标题行，左右分屏时每半一条，各看各的连接。它的终端看得见时（readable），做完的事就算看过了。 */
export default function HalfHeading({ session, sessions, machines, connection, reported, readable, send, ...heading }: Omit<ComponentProps<typeof TerminalHeading>, 'link' | 'session'> & {
  session?: ComponentProps<typeof TerminalHeading>['session'] & Read[0];
  sessions: Link[1]; machines: Link[2]; connection: Link[3]; reported: Link[4];
  readable: boolean; send: Read[2];
}) {
  const link = useTerminalLink(heading.terminal, sessions, machines, connection, reported);
  useReadSessionCompletion(session, readable && link.connected, send);
  return <TerminalHeading {...heading} session={session} link={link} />;
}
