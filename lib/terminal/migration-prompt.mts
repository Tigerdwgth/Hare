import { stripVTControlCharacters } from 'node:util';
import tmux from '../tmux-exec.js';

type Prompt = 'empty' | 'draft' | 'unknown';

// The edit buffer is local to the source TUI. Only recognize the focused
// composer. Text elsewhere in the conversation can contain identical prompts.
export function migrationPrompt(pane: string, agent: string): Prompt {
  const r = tmux.spawnTmuxSync(['display-message', '-p', '-t', pane,
    '#{cursor_x} #{cursor_y} #{pane_in_mode}', ';', 'capture-pane', '-e', '-p', '-t', pane], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(String(r.stderr).trim());
  const styled = String(r.stdout).split('\n');
  const [x, y, inMode] = styled.shift()!.split(' ').map(Number);
  if (inMode) return 'unknown';
  const rows = styled.map(stripVTControlCharacters);
  const line = rows[y];
  if (line === undefined) return 'unknown';

  if (agent === 'claude') {
    const border = (s: string) => /^─+\s*$/u.test(s);
    let top = y;
    while (top > 0 && !border(rows[top - 1])) top--;
    if (!top || !rows[top].startsWith('❯') || !rows.slice(y + 1).some(border)) return 'unknown';
    if (top !== y || !border(rows[y + 1]) || x !== 2) return 'draft';
    if (!/^❯[ \u00a0] ?$/u.test(line)) return 'draft';
    // The buffer can contain spaces with its cursor back at column two.
    // Claude paints these footer hints only when input.value.length is zero.
    return /(?:^|\s)(?:\? for shortcuts|← for agents)(?:\s|$)/u.test(rows[y + 2])
      ? 'empty' : 'unknown';
  }

  if (agent === 'codex') {
    const marker = /^([ ]*)› /u.exec(line);
    if (!marker) return 'unknown';
    if (x !== marker[0].length || rows[y + 1]?.trim()) return 'draft';
    // Codex renders its placeholder with the dim attribute only while the
    // textarea is empty. A user entering the same sentence is a draft.
    const suffix = styled[y].slice(styled[y].indexOf('›') + 1);
    if (line.trimEnd() === '›') return 'unknown';
    return /\x1b\[2m/u.test(suffix) || /\x1b\[2m[^\x1b]*› [^\x1b]*\S/u.test(styled[y])
      ? 'empty' : 'draft';
  }

  // OpenCode puts one padding row on each side of the editable rows and
  // paints the model, bottom border and command shortcuts beneath them.
  const edge = /^( *)┃/u.exec(line);
  if (!edge) return 'unknown';
  const left = edge[0];
  const bottom = rows.findIndex((s, i) => i > y && s.startsWith(edge[1] + '╹'));
  if (bottom < 0 || !rows.slice(bottom + 1).some(s => s.includes('ctrl+p'))) return 'unknown';
  const padding = (i: number) => rows[i]?.trimEnd() === left;
  if (x !== left.length + 2 || !padding(y - 1) || !padding(y + 1) || bottom !== y + 3) return 'draft';
  if (rows[y - 2]?.startsWith(left)) return 'draft';
  return line.trimEnd() === left ? 'empty' : 'draft';
}
