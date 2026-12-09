// lib/launch-options.mts
// 开发机自己配的启动选项（~/.hare/config.json 的 launchOptions）：新建会话表单里在内置的
// codex / claude / agy / opencode / shell 之外，多出这台机器专有的几项。
// 典型用法是同一个 agent 换一套模型配置，例如 `claude --settings /path/to/settings.json`：
// 模型地址、密钥都留在开发机上的那份 settings 里，relay 和浏览器只看到显示名与命令行。
//
// daemon 读配置时用它挑出合法的项（不合法的记一行日志），relay 收到 register 时再用它校验一遍（线上数据）。

/** 一个启动选项：表单上显示 label，选中后用 command 作为会话的启动命令（argv，不经过 shell）。 */
export interface LaunchOption {
  label: string;
  command: string[];
}

export const MAX_LAUNCH_OPTIONS = 20;
const MAX_LABEL_LENGTH = 40;
const MAX_ARGS = 32;
const MAX_ARG_LENGTH = 4096;

const isArg = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ARG_LENGTH && !v.includes('\0');

/** 一项为什么不合法；合法返回 null。 */
function problem(item: unknown): string | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return '不是对象';
  const { label, command } = item as Record<string, unknown>;
  if (typeof label !== 'string' || !label.trim() || Array.from(label.trim()).length > MAX_LABEL_LENGTH) return `label 要是 1–${MAX_LABEL_LENGTH} 个字符`;
  if (!Array.isArray(command) || !command.length || command.length > MAX_ARGS || !command.every(isArg)) return `command 要是 1–${MAX_ARGS} 个非空字符串`;
  return null;
}

/**
 * 挑出合法的启动选项（保持原顺序，同名只留第一个，最多 MAX_LAUNCH_OPTIONS 项）。
 * @returns options 合法的项；rejected 每个被丢掉的项的位置与原因
 */
export function parseLaunchOptions(value: unknown): { options: LaunchOption[]; rejected: string[] } {
  if (value == null) return { options: [], rejected: [] };
  if (!Array.isArray(value)) return { options: [], rejected: ['launchOptions 要是数组'] };
  const options: LaunchOption[] = [];
  const rejected: string[] = [];
  value.forEach((item, index) => {
    const why = problem(item);
    const label = why ? '' : String((item as LaunchOption).label).trim();
    if (!why && options.some(o => o.label === label)) rejected.push(`第 ${index + 1} 项：label「${label}」重复`);
    else if (!why && options.length >= MAX_LAUNCH_OPTIONS) rejected.push(`第 ${index + 1} 项：超过 ${MAX_LAUNCH_OPTIONS} 项`);
    else if (why) rejected.push(`第 ${index + 1} 项：${why}`);
    else options.push({ label, command: [...(item as LaunchOption).command] });
  });
  return { options, rejected };
}
