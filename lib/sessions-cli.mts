import client from './messaging/client.js';

const usage = 'hare sessions migrate-to-zmx [--dry-run] [--session <name>]';

export async function run(argv: string[]): Promise<number> {
  if (argv.includes('--help')) {
    console.log(usage);
    return 0;
  }
  const [command, ...flags] = argv;
  let dryRun = false;
  let session: string | undefined;
  try {
    if (command !== 'migrate-to-zmx') throw new Error(usage);
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--dry-run') dryRun = true;
      else if (flags[i] === '--session' && flags[i + 1] && !flags[i + 1].startsWith('--')) session = flags[++i];
      else throw new Error(usage);
    }
    const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    const result = await client.request('migrate_to_zmx', { dryRun, session, interactive }, {
      onWorkspaceReview({ real, cwd }) {
        const quoted = "'" + real.replaceAll("'", "'\\''") + "'";
        console.error('Claude 等待你核对本次启动的目录 / Review the directory in Claude: ' + JSON.stringify(cwd));
        console.error('在另一终端打开目标窗格 / Open the target in a second terminal: hare zmx attach ' + quoted);
        console.error('按 Ctrl+C 可取消迁移并保留源窗格 / Ctrl+C cancels migration and keeps the source pane.');
      },
    }) as { sessions: { status: string }[] };
    console.log(JSON.stringify(result, null, 2));
    return result.sessions.some(row => row.status === 'failed') ? 1 : 0;
  } catch (err) {
    const error = err as Error & { code?: string };
    console.error(`[${error.code || 'bad_request'}] ${error.message}`);
    return 1;
  }
}
