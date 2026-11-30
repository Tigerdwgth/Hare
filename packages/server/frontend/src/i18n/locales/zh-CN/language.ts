// 语言选择与切换（源语言）。两种语言自己的名字（「简体中文」「English」）不在这里：
// 它们不随界面语言变，放在 i18n/index.ts 的 LOCALE_NAMES。
import type { Domain } from '../../types';

export default {
  /** 第一次打开时的标题：还不知道用户读哪种语言，所以两种都写 */
  chooseTitle: '选择界面语言 · Choose your language',
  chooseHint: '以后可以在「设置」里随时更改。',
  label: '界面语言',
  switchTo: '切换界面语言',
  savedToAccount: '已保存到账号，换设备登录也是这个语言。',
  deviceOnly: '这个 relay 版本还不能把语言存进账号，只记在这台设备上。',
  saveFailed: '没能保存到账号，只在这台设备上生效：{error}',
} as const satisfies Domain;
