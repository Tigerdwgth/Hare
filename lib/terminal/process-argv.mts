import fs from 'node:fs';
import subprocess from '../migration/proc.js';

// KERN_PROCARGS2 starts with native argc and exec_path, then zero padding,
// argc NUL-terminated argv strings and the environment. Keep only argv.
// Apple adv_cmds/ps/print.c, getproclline(). Current Darwin targets are little-endian.
export function darwinArgvRange(raw: string): [number, number] {
  const count = raw.charCodeAt(0) + raw.charCodeAt(1) * 256
    + raw.charCodeAt(2) * 65536 + raw.charCodeAt(3) * 16777216;
  let start = raw.indexOf('\0', 4);
  if (start < 0) throw new Error('Invalid Darwin process executable path');
  while (raw[start] === '\0') start++;
  let end = start;
  for (let i = 0; i < count; i++) {
    const nul = raw.indexOf('\0', end);
    if (nul < 0) throw new Error('Incomplete Darwin process argv');
    end = nul + 1;
  }
  return [start, end];
}

// macOS ships the JavaScript for Automation bridge to libSystem. Read all
// candidate PIDs in one process, with no compiler or additional runtime.
async function darwinStrings(pids: number[], field: 'argv' | 'environment'): Promise<Map<number, string[]>> {
  const argmax = Number((await subprocess.mustRun('sysctl kern.argmax', '/usr/sbin/sysctl', ['-n', 'kern.argmax'])).stdout);
  const size = Buffer.alloc(8);
  size.writeBigUInt64LE(BigInt(argmax));
  const mibs = pids.map(pid => {
    const mib = Buffer.alloc(12);
    mib.writeInt32LE(1);   // CTL_KERN
    mib.writeInt32LE(49, 4); // KERN_PROCARGS2
    mib.writeInt32LE(pid, 8);
    return mib.toString('base64');
  });
  const script = `
    ObjC.import('Foundation');
    ObjC.bindFunction('sysctl', ['int', ['void *', 'unsigned int', 'void *', 'void *', 'void *', 'unsigned long']]);
    const decode = value => $.NSData.alloc.initWithBase64EncodedStringOptions(value, 0);
    const argvRange = ${darwinArgvRange.toString()};
    function run(mibs) {
      return JSON.stringify(mibs.map(mib => {
        const size = decode('${size.toString('base64')}').mutableCopy;
        const data = $.NSMutableData.dataWithLength(${argmax});
        if ($.sysctl(decode(mib).bytes, 3, data.mutableBytes, size.mutableBytes, null, 0) !== 0) return null;
        const raw = ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSISOLatin1StringEncoding));
        const [start, end] = argvRange(raw);
        const range = ${field === 'argv' ? '$.NSMakeRange(start, end - start)' : '$.NSMakeRange(end, data.length - end)'};
        return ObjC.unwrap(data.subdataWithRange(range).base64EncodedStringWithOptions(0));
      }));
    }`;
  const { stdout } = await subprocess.mustRun('osascript', '/usr/bin/osascript', ['-l', 'JavaScript', '-e', script, ...mibs], { maxBuffer: Math.max(1024 * 1024, argmax * 2 * pids.length) });
  const args: (string | null)[] = JSON.parse(String(stdout));
  const out = new Map<number, string[]>();
  args.forEach((b64, i) => {
    if (b64 !== null) out.set(pids[i] as number, Buffer.from(b64, 'base64').toString('utf8').split('\0').slice(0, -1));
  });
  return out;
}

export async function processArgvs(pids: number[]): Promise<Map<number, string[]>> {
  if (pids.length && process.platform === 'darwin') return darwinStrings(pids, 'argv');
  const out = new Map<number, string[]>();
  for (const pid of pids) {
    try {
      out.set(pid, fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, -1));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return out;
}

/** Inherited environment of the foreground program, including custom agent data directories. */
export async function processEnvironment(pid: number): Promise<NodeJS.ProcessEnv> {
  const entries = process.platform === 'darwin'
    ? (await darwinStrings([pid], 'environment')).get(pid)
    : fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  if (!entries) throw new Error(`Cannot read environment of PID ${pid}`);
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (const entry of entries) {
    if (!entry) break;
    const separator = entry.indexOf('=');
    if (separator > 0) env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}
