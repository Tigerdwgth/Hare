// 通知设置：这台设备的 Web Push、飞书群机器人、推哪几种（源语言，见 docs/i18n.md）
import type { Domain } from '../../types';

export default {
  title: '通知',
  loading: '载入中…',
  intro: '你的会话等你确认、做完了或 agent 提问时提醒你。只说是哪个会话，不带对话内容。',
  deviceLabel: '这台设备的系统通知',
  pushOn: '已开启',
  pushOff: '未开启',
  sendTest: '发一条试试',
  pushTestSent: '已发出，留意系统通知',
  turnOn: '开启',
  turnedOn: '已开启',
  turnOff: '关闭',
  turnedOff: '已关闭',
  devices: { other: '已开启的设备共 {count} 台' },
  feishuLabel: '飞书群机器人',
  /** signed 为空或 feishuSigned */
  feishuConfigured: '已配置（…{tail}{signed}）',
  feishuSigned: '，带签名',
  feishuTestSent: '已发到飞书群',
  remove: '移除',
  removed: '已移除',
  feishuHowTo: '飞书群 → 设置 → 群机器人 → 添加「自定义机器人」，复制 webhook 地址；建议勾「签名校验」并把密钥填在下面。',
  webhookAria: '飞书 webhook',
  secretAria: '飞书签名密钥',
  secretPlaceholder: '签名密钥（可不填）',
  feishuSaved: '已保存，可以发一条试试',
  kindsLabel: '推哪几种',
  /** 几个通道各自的失败原因拼在一起 */
  errorSeparator: '；',
  requestFailedHttp: '请求失败（HTTP {status}）',
  permissionDenied: '通知权限被拒了，要去系统设置里打开',
  permissionNotGranted: '没有允许通知',
  signOutPushTimeout: '退出时没来得及关掉这台设备的推送，之前账号的通知可能还会送到这里',
  pushInsecure: '要用 https 地址打开这个页面才能开推送',
  pushIosBrowser: 'iPhone 要先在 Safari 里「分享 → 添加到主屏幕」，再从主屏幕图标打开，才能开推送',
  pushNoApi: '这个浏览器不支持网页推送',
  /** 在 Hare app 里 */
  appSettings: '打开 app 的通知设置',
  appNoPush: '这个 app 还不能发系统通知。现在可以用下面的飞书群机器人提醒你。',
} as const satisfies Domain;
