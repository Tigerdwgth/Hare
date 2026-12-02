import { stripVTControlCharacters } from 'node:util';
import tmux from '../tmux-exec.js';

type Prompt = 'empty' | 'draft' | 'unknown' | 'workspace-trust' | 'interruptible';

export const CODEX_EMPTY_LINE = '^ *› (Ask Codex to do anything|Ask a follow-up question) *$';
export const OPENCODE_EMPTY_LINE = '^ *┃  Ask anything([.][.][.]|…) "[^"]+" *$';
const claudeEmptyFooter = /^(?:(?:⏵⏵ [^·]+(?: · [^·]+)*|⏸ manual mode on) · )?(?:\? for shortcuts|← (?:for agents|[1-9][0-9]*\+? agents?))(?: · .*|  +.*| *)$/u;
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
export function captureMigrationPrompt(pane: string): string {
  const r = tmux.spawnTmuxSync(['display-message', '-p', '-t', pane,
    '#{cursor_x} #{cursor_y} #{pane_in_mode}', ';', 'capture-pane', '-e', '-p', '-t', pane], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(String(r.stderr).trim());
  return String(r.stdout);
}

export function migrationPrompt(pane: string, agent: string): Prompt {
  return classifyMigrationPrompt(captureMigrationPrompt(pane), agent);
}

// The metadata line at index zero makes this the one-based row used by C/r.
export function claudeFooterRow(capture: string): number {
  return capture.split('\n').findLastIndex(row => stripVTControlCharacters(row).trim() !== '');
}

export function claudeComposerRows(rows: string[]) {
  const bottom = rows.findLastIndex(row => /^─+ *$/u.test(row));
  const top = rows.findLastIndex((row, i) => i < bottom && /^─+(?: .+ ─)? *$/u.test(row)) + 1;
  return { top, bottom };
}

function claudePrompt(styled: string[], rows: string[], x: number, y: number, footerAt: number): Prompt {
  if (footerAt < 0) return 'unknown';
  const footer = rows[footerAt].trim();
  if (footer === trustFooter && workspaceTrustDialog(rows.join('\n'))) return 'workspace-trust';
  const { top, bottom } = claudeComposerRows(rows);
  if (!top || !/^❯[ \u00a0]/u.test(rows[top])) return 'unknown';
  if (/(?:^| · )esc to interrupt(?: · |$)/u.test(footer)) return 'interruptible';
  if (y < top || y >= bottom || (y === top && x < 2)) {
    // Without the terminal cursor, identify the editor by its own paint and
    // the native bypass footer. tmux can emit a separate color run per word.
    const marker = '\x1b[39m❯\u00a0';
    if (footerAt <= bottom || !styled[top].startsWith(marker)) return 'unknown';
    const runs = coloredText(styled[footerAt]);
    const words = (color: string) => runs.filter(run => run.color === color).map(run => run.text).join(' ');
    const mode = words('38;5;211');
    const help = words('38;5;246');
    if (mode !== '⏵⏵ bypass permissions on' || footer !== mode + ' ' + help ||
        !help.startsWith('(shift+tab to cycle)')) return 'unknown';
    if (top + 1 !== bottom || styled[top] !== marker) return 'draft';
    return /^\(shift\+tab to cycle\) · ← [1-9][0-9]*\+? agents?$/u.test(help) ? 'empty' : 'unknown';
  }
  if (y !== top || top + 1 !== bottom || x !== 2) return 'draft';
  // Claude Code 2.1.331 paints the placeholder only for value.length === 0.
  // The editor can also dim dictated/interim input or append a dim completion
  // after typed text. Require both the placeholder's own paint and the native
  // empty-input footer, below any user-defined status lines.
  // A software cursor inverts just the first placeholder character.
  const input = styled[top].slice(styled[top].indexOf('❯') + 2);
  const suffix = input.replace(/^\x1b\[7m[^\x1b]\x1b\[0m(?:\x1b\[(?:39|49)m)*/u, '');
  const blank = /^❯[ \u00a0]$/u.test(rows[top]);
  const placeholder = (suffix === '' && suffix !== input) ||
    /^\x1b\[2m(?:\x1b\[(?:39|49)m)*[^\x1b]+\x1b\[0m(?:\x1b\[(?:39|49)m)* *$/u.test(suffix);
  if (!blank && !placeholder) return 'draft';
  return footerAt > bottom && claudeEmptyFooter.test(footer) ? 'empty' : 'unknown';
}

const trustFooter = 'Enter to confirm · Esc to cancel';

/** Inspect the visible selection dialog only. A resumed turn can quote the same text. */
export function workspaceTrustDialog(screen: string): { directory?: string } | undefined {
  const lines = stripVTControlCharacters(screen).split('\n').map(row => row.trim()).filter(Boolean);
  if (lines.at(-1) !== trustFooter) return;
  const choices = lines.slice(-3, -1);
  if (choices.filter(row => row.startsWith('❯ ')).length !== 1 ||
      choices.map(row => row.replace(/^(?:❯ )?(?:[12]\. )?/u, '')).sort().join('\n') !== 'No, exit\nYes, I trust this folder') return;
  const heading = lines.indexOf('Accessing workspace:');
  if (heading < 0) return;
  return { directory: lines[heading + 1] };
}

export function classifyMigrationPrompt(capture: string, agent: string): Prompt {
  const styled = capture.split('\n');
  const [x, y, inMode] = styled.shift()!.split(' ').map(Number);
  if (inMode) return 'unknown';
  const rows = styled.map(stripVTControlCharacters);
  const line = rows[y];
  if (line === undefined) return 'unknown';

  if (agent === 'claude') {
    return claudePrompt(styled, rows, x, y, claudeFooterRow(capture) - 1);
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
