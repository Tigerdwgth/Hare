// i18n-allow-file: These patterns match terminal output in its original language.
import { useEffect, useState, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';

/** Options that cannot be read for this long are gone */
const GONE_MS = 150;

/**
 * The options on the screen while the agent asks for a permission and the terminal is in sight.
 * They stay while the connection is down. Once it is back the terminal is cleared and replayed, and for a moment nothing can be
 * read: they go only if that lasts, so that the terminal does not get higher and lower again.
 */
export function usePermissionOptions(terminal: RefObject<Terminal | null>, asked: boolean): string[] {
  const [options, setOptions] = useState<string[]>([]);
  useEffect(() => {
    if (!asked) { setOptions([]); return; }
    const term = terminal.current!;
    const show = (next: string[]) => setOptions(current => next.length === current.length && next.every((label, i) => current[i] === label) ? current : next);
    let missing = 0;
    const refresh = () => {
      const next = readPermissionOptions(term);
      if (next.length) show(next);
      else missing ||= window.setTimeout(() => { missing = 0; show(readPermissionOptions(term)); }, GONE_MS);
    };
    refresh();
    const parsed = term.onWriteParsed(refresh), resized = term.onResize(refresh);
    return () => { clearTimeout(missing); parsed.dispose(); resized.dispose(); };
  }, [asked]);   // eslint-disable-line react-hooks/exhaustive-deps
  return options;
}

// Read the live screen, independent of the user's scroll position. A wrapped row
// continues the same label, including any spaces written at the right margin.
export function readPermissionOptions(term: Terminal): string[] {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  let previousReachedMargin = false;
  for (let index = buffer.baseY; index < buffer.length; index++) {
    const row = buffer.getLine(index)!;
    const next = buffer.getLine(index + 1);
    const text = row.translateToString(!next?.isWrapped);
    // zmx replays a screen with cursor positioning, losing isWrapped. A filled
    // right margin followed by unindented continuation text recovers that wrap.
    const continuation = previousReachedMargin && /^\S/u.test(text) && !/^\d+[.)、]\s/u.test(text);
    if ((row.isWrapped || continuation) && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
    const lastCell = row.getCell(term.cols - 1)!;
    previousReachedMargin = lastCell.getChars() !== '' || lastCell.getWidth() === 0;
  }
  return numberedOptions(lines);
}

/** The line under a list the agent has open: Claude Code, Codex and agy all name Enter and Esc there. */
const listFooter = /^\s*(?:.{0,60}[·:]\s.*)?(?:press )?enter (?:to )?(?:confirm|select|save|use)\b.*\besc\b/iu;

/**
 * The agent has a list open and takes keys for it. No hook tells of these lists, Claude's question about a new model among them.
 * In the middle of a turn Claude draws its box and status lines below the list, so the footer counts anywhere on the live screen.
 */
export function listOpen(term: Terminal): boolean {
  const buffer = term.buffer.active;
  const row = (i: number) => buffer.getLine(i)?.translateToString(true) ?? '';
  for (let i = buffer.baseY; i < buffer.length; i++) {
    let text = row(i);
    if (listFooter.test(text)) return true;
    // On a phone the footer takes two or three rows. The agents break it between words themselves, some columns before the margin
    for (let next = i + 1; next <= i + 2 && row(next).trim(); next++) {
      const [word] = row(next).trim().split(' ', 1);
      if (row(next - 1).length + 1 + word!.length <= term.cols - 3) break;
      text += ' ' + row(next).trim();
      if (listFooter.test(text)) return true;
    }
  }
  return false;
}

const marker = /(?:^\s*(?:[❯›>]\s*)?|\s{2,})(\d+[.)、]\s+\S)/gu;
const permissionHeader = /permission needed|do you want to (?:allow|proceed|run)|would you like to (?:allow|run)|允许|是否继续|权限确认/iu;
const commandPreview = /^\s*(?:run command|command|运行命令|命令)\s*[:：]/iu;
const footer = /^\s*(?:enter to (?:confirm|select)|esc to cancel|press esc to cancel|回车确认|按 Esc 取消)/iu;

// Accept only the last complete, consecutively numbered menu. A selection cursor
// or permission prompt distinguishes choices from numbered instructions in output.
export function numberedOptions(lines: string[]): string[] {
  const options: string[] = [];
  let prompted = false;
  let selected = false;
  let consecutive = true;
  for (const line of lines) {
    if (!line.trim() || footer.test(line)) continue;
    const matches = [...line.matchAll(marker)];
    if (!matches.length || line.slice(0, matches[0].index).trim()) {
      prompted = permissionHeader.test(line) || (prompted && !options.length && commandPreview.test(line));
      options.length = 0;
      selected = false;
      consecutive = true;
      continue;
    }
    if (/^\s*[❯›>]/u.test(line)) selected = true;
    for (const [i, match] of matches.entries()) {
      const start = match.index + match[0].indexOf(match[1]);
      const label = line.slice(start, matches[i + 1]?.index).trimEnd();
      if (!label.startsWith(String(options.length + 1)) || !/^\d[.)、]/u.test(label)) consecutive = false;
      options.push(label);
    }
  }
  return consecutive && (selected || prompted) && options.length >= 2 ? options : [];
}
