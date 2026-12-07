import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { QuotaFailure } from './shared.mts';

// Block interaction in the Security.framework process itself. A subprocess timeout on
// 'security find-generic-password' would still allow a password prompt to appear.
const keychainRead = `ObjC.import('Security');
function run([service, account]) {
  if ($.SecKeychainSetUserInteractionAllowed(false) !== 0) return 'locked';
  const q = $.NSMutableDictionary.dictionary;
  q.setObjectForKey($.kSecClassGenericPassword, $.kSecClass);
  q.setObjectForKey($(service), $.kSecAttrService);
  if (account) q.setObjectForKey($(account), $.kSecAttrAccount);
  q.setObjectForKey($.kCFBooleanTrue, $.kSecReturnData);
  q.setObjectForKey($.kSecUseAuthenticationUIFail, $.kSecUseAuthenticationUI);
  const result = Ref();
  const status = $.SecItemCopyMatching(q, result);
  if (status === -25300) return 'absent';
  if (status !== 0) return 'locked';
  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(result[0], $.NSUTF8StringEncoding));
}`;

export async function readKeychain(service: string, account = ''): Promise<string | undefined> {
  const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-l', 'JavaScript', '-e', keychainRead, service, account]);
  const result = stdout.trim();
  if (result === 'locked') throw new QuotaFailure('keychain_locked');
  return result === 'absent' ? undefined : result;
}
