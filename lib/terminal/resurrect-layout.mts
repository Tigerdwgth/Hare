// tmux-resurrect's stable layout records are tab-delimited. Field 11 of a pane
// record is the saved process command; ":" means there is no process to replay.
import fs from 'node:fs';
import bindings from '../agent-bindings.js';

const { sessions } = bindings.loadBindings();
const saved = fs.readFileSync(process.argv[2], 'utf8');
const nativeAgent = /^(?:\S*\/)?(?:claude|codex|opencode)(?:\s|$)/;
const nodeAgent = /^(?:\S*\/)?node\s+\S*\/(?:claude|codex|opencode)(?:\.js)?(?:\s|$)/;

process.stdout.write(saved.split('\n').map(line => {
  const fields = line.split('\t');
  if (fields[0] !== 'pane' || !fields[10] || fields[10] === ':') return line;
  const [, name, window] = fields;
  const entry = Object.hasOwn(sessions, name) && sessions[name];
  const bound = entry && !entry.endedAt && entry.paneIndex === `${window}.${fields[5]}`;
  const command = fields[10].slice(1);
  if (bound || nativeAgent.test(fields[9]) || nativeAgent.test(command) || nodeAgent.test(command)) {
    fields[10] = ':';
    return fields.join('\t');
  }
  return line;
}).join('\n'));
