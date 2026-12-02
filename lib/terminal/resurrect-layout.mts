// tmux-resurrect's stable layout records are tab-delimited. Field 11 of a pane
// record is the saved process command; ":" means there is no process to replay.
import fs from 'node:fs';
import bindings from '../agent-bindings.js';

const { sessions, zmxSessions } = bindings.loadBindings();
const fd = fs.openSync(process.argv[2], 'r');
let saved: string;
let snapshotTime: number;
try {
  snapshotTime = fs.fstatSync(fd).mtimeMs;
  saved = fs.readFileSync(fd, 'utf8');
} finally {
  fs.closeSync(fd);
}
// Only snapshots that predate migration belong to the old pane. Users can
// reuse the same tmux name and pane for a different job afterwards.
type SourcePane = { session: string; paneIndex: string; migratedAt: number };
const migrated = new Set<string>();
for (const entry of Object.values(zmxSessions) as { resurrectPane?: SourcePane }[]) {
  const source = entry.resurrectPane;
  if (source && Math.floor(snapshotTime) <= source.migratedAt) {
    migrated.add(`${source.session}\t${source.paneIndex}`);
  }
}
const nativeAgent = /^(?:\S*\/)?(?:claude|codex|opencode)(?:\s|$)/;
const nodeAgent = /^(?:\S*\/)?node\s+\S*\/(?:claude|codex|opencode)(?:\.js)?(?:\s|$)/;

process.stdout.write(saved.split('\n').map(line => {
  const fields = line.split('\t');
  if (fields[0] !== 'pane' || !fields[10] || fields[10] === ':') return line;
  const [, name, window] = fields;
  const entry = Object.hasOwn(sessions, name) && sessions[name];
  const index = `${window}.${fields[5]}`;
  const bound = (entry && !entry.endedAt && entry.paneIndex === index) || migrated.has(`${name}\t${index}`);
  const command = fields[10].slice(1);
  if (bound || nativeAgent.test(fields[9]) || nativeAgent.test(command) || nodeAgent.test(command)) {
    fields[10] = ':';
    return fields.join('\t');
  }
  return line;
}).join('\n'));
