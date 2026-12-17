import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import paths from './paths.js';
import atomic from './atomic-file.js';
import service from './service.js';

const settings = () => path.join(paths.getBaseDir(), 'pair', 'share.json');
export type ShareSettings = { address: string; name: string; dir: string; cwd: string; launcher?: string };

// 固定安装时选中的配对入口，后续 connect 到另一台机器时不转移授权。
export function installShare(options: ShareSettings) {
  if (process.platform === 'linux' && spawnSync('zenity', ['--version']).status !== 0) {
    throw new Error('Linux 桌面常驻共享需要 zenity 显示确认框。也可以去掉 --always 在终端确认。');
  }
  atomic.writeFileAtomic(settings(), JSON.stringify(options));
  service.installShareService();
  console.log('已为 %s 开启常驻共享。登录桌面后自动连接，收到请求时弹窗确认。运行 hare pair unshare 关闭。', options.name);
}

export function removeShare() {
  service.uninstallService({ kind: 'share' });
  fs.rmSync(settings(), { force: true });
  console.log('已关闭常驻共享，保留原配对。');
}

export function readShare(): ShareSettings {
  return JSON.parse(fs.readFileSync(settings(), 'utf8'));
}

// 请求内容通过参数传递，不拼入 AppleScript 或 shell。
export const dialogScript = `on run argv
  set choice to display dialog (item 1 of argv) with title "Hare 配对请求" buttons {"拒绝", "允许一次"} default button "拒绝" cancel button "拒绝" giving up after 280
  return button returned of choice
end run`;

export async function desktopApprove(message: string, signal: AbortSignal) {
  const run = promisify(execFile);
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/bin/osascript', ['-e', dialogScript, '--', message], { signal });
      return !signal.aborted && stdout.trim() === '允许一次';
    }
    await run('zenity', ['--question', '--no-markup', '--default-cancel', '--timeout=280',
      '--title=Hare 配对请求', '--ok-label=允许一次', '--cancel-label=拒绝', '--text=' + message], { signal });
    return !signal.aborted;
  } catch (err) {
    if (signal.aborted) return false;
    const e = err as { code?: number; stderr?: string };
    if (e.stderr?.includes('(-128)') || (process.platform === 'linux' && (e.code === 1 || e.code === 5))) return false;
    throw new Error('无法显示桌面确认框，请检查桌面登录状态');
  }
}
