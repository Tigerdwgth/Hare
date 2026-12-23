import path from 'node:path';

// The v0.172 CLI starts a TUI for a prompt, resume, or fork. Its other entry points
// (including app-server and remote-control) keep their original transport policy.
const commands = new Set(('agents tcp-tunnel exec e review login git-credential logout mcp plugin app-server remote-control app ' +
  'completion update doctor sandbox debug execpolicy apply a queue archive delete migrate-rollouts migrate-nfs-db unarchive ' +
  'cloud cloud-tasks responses-api-proxy exec-server features help').split(' '));

const valueOptions = new Set(['-c', '--config', '-C', '--cd', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval',
  '-p', '--profile', '--local-provider', '--enable', '--disable', '--add-dir', '--remote', '--remote-auth-token-env']);

/** Subcommand and operands, excluding global/TUI options and their values. A leading -- introduces a prompt. */
export function codexPositionals(args: string[]): string[] {
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return words.length ? words.concat(args.slice(i + 1)) : words;
    if (valueOptions.has(arg)) i++;
    else if (arg === '-i' || arg === '--image') {
      // Clap accepts one or more image paths, up to the next option.
      while (i + 1 < args.length && !args[i + 1].startsWith('-')) i++;
    } else if (!arg.startsWith('-')) words.push(arg);
  }
  return words;
}

/**
 * Codex draws images only in terminals it knows by name. It has no name for Hare, so these variables claim Orca, which
 * is xterm.js too and gets the same Kitty graphics (docs/terminal-backends.md). Codex only: other programs would
 * also act on TERM_PROGRAM.
 */
export const CODEX_IMAGE_ENV = 'TERM_PROGRAM=Orca ORCA_IMAGE_PROTOCOL=kitty';

/** An embedded app-server runs each hook below this pane's TUI, including after /new. */
export function paneLocalCommand(argv: string[]): string[] {
  const [exe, ...args] = argv;
  if (path.basename(exe) !== 'codex' || commands.has(codexPositionals(args)[0])) return argv;
  const endOptions = args.indexOf('--');
  const options = endOptions < 0 ? args : args.slice(0, endOptions);
  if (options.some(a => a === '--no-daemon' || a === '--remote' || a.startsWith('--remote='))) return argv;
  return [exe, '--no-daemon', ...args];
}
