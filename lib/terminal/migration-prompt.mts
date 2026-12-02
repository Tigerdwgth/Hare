import { stripVTControlCharacters } from 'node:util';
import tmux from '../tmux-exec.js';

type Prompt = 'empty' | 'draft' | 'unknown';

export const CODEX_EMPTY_LINE = '^ *› (Ask Codex to do anything|Ask a follow-up question) *$';
export const OPENCODE_EMPTY_LINE = '^ *┃  Ask anything([.][.][.]|…) "[^"]+" *$';
const codexEmptyLine = new RegExp(CODEX_EMPTY_LINE, 'u');
const openCodeEmptyLine = new RegExp(OPENCODE_EMPTY_LINE, 'u');

// tmux emits a separate SGR sequence for each foreground color. Ignore runs
// without an explicit color: their meaning depends on the preceding rows.
function coloredText(line: string) {
  return Array.from(line.matchAll(/\x1b\[(3[0-7]|9[0-7]|38;(?:5;\d+|2;\d+;\d+;\d+))m([^\x1b]+)/gu),
    ([, color, text]) => ({ color, text: text.trim() })).filter(run => run.text);
}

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
    const suffix = line.slice(marker[0].length).trimEnd();
    if (!suffix) return 'unknown';
    if (!codexEmptyLine.test(line)) return 'draft';
    const [prefix, styledSuffix] = styled[y].split('›');
    // The enabled arrow is bold (optionally colored by reasoning effort).
    if (!/\x1b\[1m(?:\x1b\[(?:3[0-9]|9[0-7]|38;[\d;]+)m)*$/u.test(prefix)) return 'unknown';
    const dimText = /\x1b\[2m([^\x1b]+)/u.exec(styledSuffix);
    // Disabled/unfocused composers can dim the whole widget. The enabled
    // composer paints the dim placeholder separately, after the prompt arrow.
    return dimText && dimText[1].trimEnd() === suffix ? 'empty' : 'draft';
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
  const input = line.slice(x).trimEnd();
  if (!input) {
    // An ordinary restored OpenCode session paints no placeholder. A stored
    // zero-width character can then be byte-identical to an empty editor.
    return styled[y] === styled[y - 1] ? 'unknown' : 'draft';
  }
  if (!openCodeEmptyLine.test(line)) return 'draft';
  // OpenCode uses the model's foreground for typed text and the provider's
  // foreground for placeholders. Identical theme colors cannot prove empty.
  const labels = coloredText(styled[y + 2]).filter(run => run.text !== '┃' && run.text !== '·');
  const [, model, provider] = labels;
  const paint = coloredText(styled[y]).find(run => run.text === input);
  if (!paint || !model || !provider || model.color === provider.color) return 'unknown';
  return paint.color === provider.color ? 'empty' : 'draft';
}
