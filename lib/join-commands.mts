// lib/join-commands.mts
// 签发邀请码以后，要在开发机上执行的命令（docs/install.md 第 6 节）。Dashboard 的「管理开发机」和 `hare invite` 给的是同一份。
// 前端也打包这个文件，所以它不引用别的模块。

export interface IssuedInvite {
  code: string;
  /** 码只能换成这台机器的令牌；不指名为 null。 */
  machineId: string | null;
  /** 还没装 Hare 的机器用的安装命令，后面接参数。旧 relay 不给。 */
  install?: string;
  /** relay 自己的地址。经开发机的入口签发时才有：那时用的网址是那台开发机，写进它的配置，它就会连自己。 */
  server?: string;
}

export interface JoinCommand {
  /** 给哪种机器用：缺 Hare 或 zmx 的，还是两样都装了的。 */
  where: 'missing' | 'installed';
  text: string;
}

/** 这个地址只在这台电脑上有用：换一台设备打开，访问到的是那台设备自己。 */
export const onlyOnThisComputer = (origin: string): boolean =>
  /^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(origin).hostname);

/**
 * @param origin 签发时用的地址：面板那一页的来源，或 `hare invite --server` 给的
 * @returns server = 命令里写的 relay 地址；commands 按先用哪条排
 */
export function joinCommands(invite: IssuedInvite, origin: string): { server: string; commands: JoinCommand[] } {
  const server = invite.server && !onlyOnThisComputer(invite.server) ? invite.server : origin;
  // 不写 --machine-id：占位的 <…> 照抄进 shell 会被当成重定向，没指名时新机器用自己的主机名
  // zsh 把 IPv6 地址的方括号当通配符，不加引号就不执行
  const args = `--server ${server.includes('[') ? `'${server}'` : server} --code ${invite.code}`;
  const missing: JoinCommand[] = invite.install ? [{ where: 'missing', text: `${invite.install} ${args}` }] : [];
  // 那台上的 Hare 可能比 relay 旧：旧的 hare join 见地址没变、旧令牌还有效就不换，换了也不重启 daemon，所以分三步。
  // 写在一行里：前一步没成就停下；在 Hare 自己的网页终端里执行时，换完令牌那台就断线，另起的行送不过去
  const installed: JoinCommand = { where: 'installed', text: `hare join --join-only ${args} && hare --daemon stop && hare setup` };
  // 换令牌的机器多半什么都装着；重装过系统的用另一条
  return { server, commands: invite.machineId ? [installed, ...missing] : [...missing, installed] };
}
