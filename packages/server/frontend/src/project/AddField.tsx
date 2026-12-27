import { useContext, useEffect, useRef, useState } from 'react';
import { useLaunchMachine } from '../DefaultMachine';
import { documentToAdd } from '../docs/FolderDocuments';
import { feishuDocumentUrl } from '../feishu-link';
import { Icon } from '../icons';
import { shortMachineId } from '../machine-name';
import { Docs } from '../docs/FolderDocsProvider';
import { Act } from './parts';
import { usePage } from './page-context';
import type { PanelItems } from './panel-items';

const FILE = /^(~?\/)\S.*\.(md|markdown|html?)$/i;
type Kind = 'todo' | 'feishu' | 'web' | 'file';

/** What a line becomes: a link is a document, a path to a Markdown or HTML file is that file, the rest is a todo. */
export function kindOf(text: string): Kind {
  if (/^https?:\/\/\S+$/i.test(text) && URL.canParse(text)) return feishuDocumentUrl(text) ? 'feishu' : 'web';
  return FILE.test(text) ? 'file' : 'todo';
}

/** The one field to put something into a project. Before Enter it says what the line will become. */
export default function AddField({ items, autoFocus, onDone }: { items: PanelItems; autoFocus?: boolean; onDone?: () => void }) {
  const { p, show, pageDocuments: { supported } } = usePage(), { machines } = useContext(Docs)!;
  const { machineId, choose } = useLaunchMachine(machines);
  const [text, setText] = useState(''), field = useRef<HTMLTextAreaElement>(null);
  const line = text.trim(), kind = kindOf(line);
  useEffect(() => { if (autoFocus) field.current!.focus(); }, [autoFocus]);
  const problem = kind !== 'file' ? null : line.startsWith('~') ? p('fileFullPath') : !machineId ? p('fileNoMachine') : null;
  async function add() {
    if (!line || problem) return;
    const body = kind === 'todo' ? { collection: 'todos', action: 'add', text: line }
      : kind === 'file' ? documentToAdd(machineId, line)
        : { collection: 'documents', action: 'add', url: line, name: '' };
    if (await items.send(body)) { setText(''); onDone?.(); }
  }
  return <form className="pp-add" onSubmit={event => { event.preventDefault(); void add(); }}>
    <div>
      <Icon name="plus" size={16} />
      {/* 长待办折行显示全文；回车就是添加 */}
      <textarea ref={field} rows={1} value={text} readOnly={items.busy} aria-label={p('addPlaceholder')} placeholder={p('addPlaceholder')}
        onChange={event => setText(event.target.value.replace(/\s*\n\s*/g, ' '))}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); void add(); } }} />
      {line && <button type="submit" className="pp-act" data-main disabled={!!problem}>{p('add')}</button>}
      {!line && supported && <Act onClick={() => show({ kind: 'pick-directory' })}>{p('pickDirectory')}</Act>}
      {onDone && !line && <Act onClick={onDone}>{p('collapse')}</Act>}
    </div>
    {line && <p className="pp-note" role="status">
      {problem ?? (kind === 'todo' ? p('willAddTodo') : kind === 'feishu' ? p('willAddFeishu') : kind === 'web' ? p('willAddWeb') : p('willAddFile', { machine: shortMachineId(machineId) }))}
      {kind === 'file' && !problem && machines.length > 1 && <select aria-label={p('fileMachine')} value={machineId} onChange={event => choose(event.target.value)}>
        {machines.map(m => <option key={m.machineId} value={m.machineId}>{shortMachineId(m.machineId)}</option>)}
      </select>}
    </p>}
  </form>;
}
