// 开发机：管理面板（邀请码、换 token、撤销、信任共用账号）与负载小条（源语言，见 docs/i18n.md）
import type { Domain } from '../../types';

export default {
  // —— 开发机面板（MachinesPanel）
  title: '开发机',
  neverConnected: '从未连接',
  loadFailed: '读取失败',
  connectFailed: '连接失败',
  inviteFailed: '签发失败',
  revokeFailed: '撤销失败',
  trustFailed: '设置失败',
  copyFailed: '浏览器拒绝了复制，手动选中上面那段文字即可',
  revokeConfirm: '撤销 {machineId} 的 token？它会立刻掉线，需要用新的邀请码重装。',
  trustConfirm: '信任 {machineId} 的共用账号？\n{risk}',
  /** 开关旁的说明：含义与风险。确认框里也是这句。 */
  trustRisk: '这台开发机上不同用户的会话共用一个系统账号，打开后它们的 agent 可以互相冒充并触达对方在其他开发机上的会话；只在这些用户互相信任时打开。',
  labelPlaceholder: '备注（可选，如「实验室 4090」）',
  labelAria: '新开发机备注',
  addMachine: '添加开发机',
  /** 邀请码说明：scope 为空或 inviteScope */
  inviteHeading: '邀请码（一次性，{time} 前有效{scope}）—— 只显示这一次',
  inviteScope: '，仅限 {machineId}',
  runOnNewMachine: '在新开发机上执行：',
  copyCommand: '复制命令',
  /** `hare join` 命令里 --machine-id 的占位：照着贴的人要换成自己的机器名 */
  machineIdPlaceholder: '<这台开发机的名字>',
  loading: '读取中…',
  empty: '还没有开发机用邀请码装过机。点上面「添加开发机」发一个码。',
  /** named 为空或 pendingNamed */
  pendingInvites: { other: '还有 {count} 个邀请码没被用掉{named}—— 用掉或过期后自动消失' },
  pendingNamed: '（指名：{names}）',
  online: '在线',
  offline: '离线',
  installedByTitle: '谁签发的邀请码',
  installedBy: '{user} 装的',
  rotateToken: '换 token',
  rotateTokenTitle: '给这台开发机换一把新 token（旧的当场失效）',
  revoke: '撤销',
  legacyHeading: '仍在用旧的全局 token（环境变量里那份名单，不绑开发机）：换装后就能从这里消失',
  reinstallWithCode: '发码换装',
  trustToggle: '信任共用账号',
  trustToggleAria: '信任 {machineId} 的共用账号',
  sharedTrusted: '这台开发机现在被判为共用账号（上面有多个用户的会话）；已信任，它发起的 agent 请求可以触达其他开发机。',
  sharedUntrusted: '这台开发机现在被判为共用账号（上面有多个用户的会话）：它发起的 agent 请求只能触达本机会话，发不到其他开发机。',

  // —— 负载小条（MachineLoad / machine-load）
  countsTitle: '可见会话：在跑 / 空闲 / 等确认',
  countRunning: '跑 {n}',
  countIdle: '闲 {n}',
  countWaiting: '等 {n}',
  noLoadTitle: '没有负载数据（开发机上的 Hare 版本较旧，或刚连上）',
  cpuTitle: 'CPU 利用率 {pct}',
  /** 小条前的标签，也是 data-load 属性的值 */
  memLabel: '内存',
  memTitle: '内存已用 {pct}',
  memTitleWithDetail: '内存已用 {pct}（{detail}）',
  memFree: '可用 {avail} / {total}',
  gpuTitle: '{label}{bus}：利用率 {util} · 显存 {used} / {total}',
  gpuBus: '（{busId}）',
  gpuError: 'GPU 异常',
  gpuErrorTitle: 'nvidia-smi 报错：{error}',
} as const satisfies Domain;
