// 「设置」面板（源语言）
import type { Domain } from '../../types';

export default {
  title: '设置',
  tabs: '设置分类',
  tabAccount: '账号',
  tabAppearance: '外观',
  tabNotify: '通知',
  tabLoad: '开发机负载',
  signInAccount: '登录账号 {username}',
  changePassword: '修改密码',
  loadHint: '所有在线开发机的当前负载。',
  noLoad: '没有负载数据：这个 Dashboard 的版本还不上报开发机负载。',
} as const satisfies Domain;
