import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { checkBackoff, collectFor, QuotaFailure, readOptional, resetTime } from './shared.mts';
import { readKeychain } from './keychain.mts';
import type { QuotaContext, QuotaRecord } from './shared.mts';

const bucket = z.object({
  id: z.string(), window: z.string(), name: z.string(), remaining_fraction: z.number().min(0).max(1), reset_time: z.string(),
});
const group = z.object({name: z.string(), buckets: z.array(bucket)});
const usage = z.object({
  status: z.literal('SUCCESS'),
  command: z.object({name: z.literal('usage'), data: z.object({groups: z.array(group)})}),
});
export function parseAgyUsage(raw: unknown) {
  const {groups} = usage.parse(raw).command.data;
  return { windows: groups.flatMap(group => group.buckets.map(b => ({
    id: b.id, label: ['weekly','5h'].includes(b.window) ? group.name : group.name + ' · ' + b.name,
    minutes: b.window === 'weekly' ? 10080 : b.window === '5h' ? 300 : null,
    remainingPercent: b.remaining_fraction * 100, resetsAt: resetTime(b.reset_time),
  }))) };
}

// codeassistclient.StoredToken in agy 1.5.25. Decode only the fields used by
// usage. The nested OAuth token may also contain a rotating refresh token.
const storedToken = z.object({
  token: z.object({
    access_token: z.string().optional(), token_type: z.string().optional(),
    expiry: z.iso.datetime({offset: true}).optional(),
  }).nullish(),
  auth_method: z.string().optional(), unified: z.boolean().optional(), id_token_email: z.email().optional(),
  project_id: z.string().optional(), region: z.string().optional(), user_tier: z.string().optional(),
  tier_display_name: z.string().optional(), license_type: z.number().int().optional(),
});

export function parseAgyLogin(raw: string) {
  // macOS go-keyring stores generic-password bytes as tagged hex or base64.
  // The file store and Linux Secret Service return the JSON directly.
  let json = raw;
  if (raw.startsWith('go-keyring-encoded:')) {
    const hex = raw.slice('go-keyring-encoded:'.length);
    if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new QuotaFailure('invalid_data');
    json = Buffer.from(hex, 'hex').toString('utf8');
  } else if (raw.startsWith('go-keyring-base64:')) {
    const b64 = z.base64().parse(raw.slice('go-keyring-base64:'.length).replace(/[\r\n]/g, ''));
    json = Buffer.from(b64, 'base64').toString('utf8');
  }
  const info = storedToken.parse(JSON.parse(json));
  if (!info.token?.access_token || !['consumer', 'gcp'].includes(info.auth_method ?? '') || info.user_tier === 'free-tier') return undefined;
  return {...info, token: info.token};
}

// agy's Go keyring client looks up these attributes in Secret Service. Never
// request UNLOCK. On headless systems agy uses the file under its CLI data dir.
const lookup = `import gi, sys
gi.require_version('Secret', '1')
from gi.repository import Gio, GLib, Secret
try:
    s = Secret.Service.get_sync(Secret.ServiceFlags.OPEN_SESSION)
except GLib.Error as error:
    if any(error.matches(Gio.dbus_error_quark(), code) for code in (Gio.DBusError.SERVICE_UNKNOWN, Gio.DBusError.NAME_HAS_NO_OWNER)):
        sys.exit(0)
    raise
items = s.search_sync(None, {'service':'gemini', 'username':'antigravity'}, Secret.SearchFlags.LOAD_SECRETS)
if items:
    item = items[0]
    if item.get_locked(): sys.exit(2)
    sys.stdout.write(item.get_secret().get_text())
`;

async function login(ctx: QuotaContext) {
  const file = join(ctx.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const fallback = () => readOptional(file);
  if (!/^(1|true)$/i.test(ctx.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE?.trim() ?? '')) {
    let stored: string | undefined;
    if (process.platform === 'darwin') stored = await readKeychain('gemini', 'antigravity');
    else if (process.platform === 'linux' && ctx.env.DBUS_SESSION_BUS_ADDRESS) {
      try {
        const {stdout} = await promisify(execFile)('python3', ['-I','-c',lookup], {env:ctx.env,timeout:5000});
        stored = stdout;
      } catch (error) {
        if ((error as {code?: number}).code === 2) throw new QuotaFailure('keychain_locked');
        // agy itself supports file storage when Secret Service is unavailable.
        const onDisk = await fallback();
        if (onDisk !== undefined) return onDisk;
        throw new QuotaFailure('request_failed');
      }
    }
    if (stored) return stored;
  }
  return fallback();
}

// Run the official CLI in a disposable home. Its credential path points at a
// kernel pipe containing only an access token. Even if agy asks to refresh,
// it has neither the refresh token nor access to the original credential store.
async function runUsage(binary: string, ctx: QuotaContext, input: string) {
  const home = await mkdtemp(join(tmpdir(), 'hare-agy-'));
  try {
    const dir = join(home,'.gemini','antigravity-cli');
    await mkdir(dir,{recursive:true});
    await symlink('/dev/stdin',join(dir,'antigravity-oauth-token'));
    const env: NodeJS.ProcessEnv = {
      HOME:home, PATH:ctx.env.PATH, TMPDIR:home, XDG_CONFIG_HOME:join(home,'config'), XDG_RUNTIME_DIR:home,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1', AGY_CLI_DISABLE_AUTO_UPDATE:'true',
      DBUS_SESSION_BUS_ADDRESS:'unix:path='+join(home,'no-bus'),
    };
    for (const key of ['LANG','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy','SSL_CERT_FILE']) {
      if (ctx.env[key]) env[key] = ctx.env[key];
    }
    // A shell pipeline supplies a real pipe even on Node builds where child
    // stdio is a socketpair (which the CLI cannot reopen via /dev/stdin).
    // exec makes the CLI itself the child killed on timeout. cat exits as soon
    // as it has copied the finite input into the anonymous pipe.
    const result = promisify(execFile)('/bin/bash', ['-c', 'exec "$1" usage --json < <(/bin/cat)', 'hare', binary],
      {env, cwd: home, timeout: 30_000, killSignal: 'SIGKILL'});
    const [command, write] = await Promise.allSettled([result, pipeline(Readable.from([input]), result.child.stdin!)]);
    if (command.status === 'rejected') throw command.reason;
    if (write.status === 'rejected') throw write.reason;
    return parseAgyUsage(JSON.parse(command.value.stdout));
  } catch (error) {
    const message = (error as {stderr?: string}).stderr;
    if (message && /\b429\b|RESOURCE_EXHAUSTED|too many requests/i.test(message)) throw new QuotaFailure('rate_limited', Date.now()+300000);
    if (message && /token.{0,30}expired/i.test(message)) throw new QuotaFailure('expired');
    if (message && /no quota summary is available for this account/i.test(message)) return {windows: []};
    if (message && /please sign in|unauthenticated|unauthorized|\b401\b/i.test(message)) throw new QuotaFailure('unauthorized');
    throw error;
  } finally { await rm(home,{recursive:true,force:true}); }
}

export async function collectAgy(ctx: QuotaContext): Promise<QuotaRecord[]> {
  let binary: string | undefined;
  for (const dir of (ctx.env.PATH || '').split(delimiter).filter(Boolean)) {
    const path = join(dir,'agy');
    try { await access(path,constants.X_OK); binary = path; break; }
    catch (e) { if (!['ENOENT','ENOTDIR','EACCES'].includes((e as NodeJS.ErrnoException).code!)) throw e; }
  }
  if (!binary || ctx.env.GEMINI_API_KEY || ctx.env.AGY_LLM_GATEWAY_URL) return [];
  const raw = await login(ctx);
  if (raw === undefined) return [];
  const info = parseAgyLogin(raw);
  if (!info) return [];
  const email = info.id_token_email;
  const identity = {provider: 'agy' as const, accountKey: email || 'machine:' + ctx.machineId, accountLabel: email || ctx.machineId};
  const command = binary;
  const record = await collectFor(identity, async () => {
    const expiry = info.token.expiry;
    // Go's zero time represents a token issued without an expiry.
    if (expiry && !expiry.startsWith('0001-01-01T00:00:00') && Date.parse(expiry) <= Date.now()) throw new QuotaFailure('expired');
    checkBackoff(ctx);
    const data = await runUsage(command, ctx, JSON.stringify(info));
    const plan = info.tier_display_name || info.user_tier;
    return {...data, ...(plan && {plan})};
  });
  return record.error || record.windows.length ? [record] : [];
}
