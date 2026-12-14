// 终端直连在列表页要用到的两样：relay 是否支持、某台机器报的直连地址。
// 单独放一个文件：列表页（桌面与手机首屏）只引这里，直连本身（direct-terminal.ts）随终端一起懒加载。

export const DIRECT_FEATURE = 'direct-terminal/1';

type MachineInfo = { machineId: string; direct?: { urls?: unknown } };

/** machine_list 里这台机器的直连地址（relay 只给开了直连的机器带这个字段）。 */
export function directUrlsOf(machines: readonly MachineInfo[] | null | undefined, machineId: string): string[] | undefined {
  const urls = machines?.find(m => m.machineId === machineId)?.direct?.urls;
  return Array.isArray(urls) && urls.every(u => typeof u === 'string') && urls.length ? urls as string[] : undefined;
}
