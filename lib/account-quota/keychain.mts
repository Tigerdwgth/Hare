import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { QuotaFailure } from './shared.mts';

// Claude Code and agy store their logins with /usr/bin/security, so the item's ACL trusts exactly
// that tool: reading through it never prompts, the same way the CLIs read their own logins.
// Any other reader (osascript, node) is not on the ACL and is refused once interaction is disabled.
// security exits with the low byte of the OSStatus.
const ITEM_NOT_FOUND = 44;         // errSecItemNotFound (-25300)
const INTERACTION_NOT_ALLOWED = 36; // errSecInteractionNotAllowed (-25308): keychain locked, e.g. an ssh-only session

export async function readKeychain(service: string, account = ''): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)('/usr/bin/security',
      ['find-generic-password', '-s', service, ...(account ? ['-a', account] : []), '-w'], { timeout: 10_000 });
    return stdout.replace(/\n$/, '');
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === ITEM_NOT_FOUND) return undefined;
    if (code === INTERACTION_NOT_ALLOWED) throw new QuotaFailure('keychain_locked');
    throw error;
  }
}
