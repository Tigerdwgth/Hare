// 通用词条：各处都用得到的按钮与状态字（源语言，见 docs/i18n.md）。
// 只放真正通用的词；某个面板特有的说法放它自己的功能域，哪怕字面相同 —— 英文里同一个中文词常要不同的译法。
import type { Domain } from '../../types';

export default {
  signInSaveFailed: '无法在此设备上保存登录信息。请清理浏览器存储后刷新。{error}',
  invalidResponse: '服务器返回的数据格式无效。',
  invalidTabs: '标签列表格式无效',
  profileLoadFailed: '无法读取个人资料：{error}',
  tabReadFailed: '无法恢复终端标签：{error}',
  tabSaveFailed: '无法保存终端标签：{error}',
  reconnecting: '连接中断，正在重连…',
  retryIn: '{seconds} 秒后重试',
  reconnectNow: '立即重连',
  // 终端标题行里的断线：前一半会念给读屏，倒数不念
  reconnectingNow: '正在重连…',
  offline: '没连上',
  offlineRetryIn: '，{seconds} 秒后重试',
  connecting: '连接中…',
  ok: '确定',
  cancel: '取消',
  close: '关闭',
  save: '保存',
  saving: '保存中…',
  saved: '已保存',
  saveFailed: '保存失败',
  delete: '删除',
  edit: '编辑',
  rename: '重命名',
  retry: '重试',
  refresh: '刷新',
  loading: '加载中…',
  processing: '处理中…',
  copy: '复制',
  copied: '已复制',
  back: '返回',
  more: '更多',
  none: '无',
  unknown: '未知',
  networkError: '连接服务器失败',
  /** 列表项之间的分隔（中文用顿号，英文用逗号） */
  listSeparator: '、',
} as const satisfies Domain;
