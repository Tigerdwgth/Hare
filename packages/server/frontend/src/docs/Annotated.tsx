import { useContext, type ReactNode } from 'react';
import { AnnotationPanel } from './AnnotationPanel';
import type { DocClient } from './doc-store';
import { Docs } from './FolderDocsProvider';

/** 本机的文档可以写批注（和从项目里打开时是同一份）。没有批注时不占地方，选中文字才出现「批注」。HTML 的目录和看到的位置也由它接着。 */
export default function Annotated({ machineId, sessionId, path, client, children }: { machineId: string; sessionId?: string; path: string; client: DocClient; children: ReactNode }) {
  const docs = useContext(Docs);
  if (!docs) return children;
  return <AnnotationPanel key={path} quiet ws={client.ws} machineId={machineId} path={path} sessions={docs.sessions}
    online={!!docs.machines.find(m => m.machineId === machineId)?.capabilities?.includes('local-docs/1')}
    folderId={docs.sessions.find(s => s.machineId === machineId && s.sessionId === sessionId)?.folderId ?? null}>{children}</AnnotationPanel>;
}
