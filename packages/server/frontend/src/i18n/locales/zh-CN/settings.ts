// 「设置」面板（源语言）
import type { Domain } from '../../types';

export default {
  defaultMachine: '新建会话默认开发机',
  noDefaultMachine: '未设置（第一台在线开发机）',
  machineDefault: '默认',
  setDefaultMachine: '设为默认',
  defaultMachineOffline: '默认开发机 {name} 离线',
  machineOnline: '在线',
  machineOffline: '离线',
  machineLoadFailed: '无法读取开发机：{error}',
  machineSaveFailed: '无法保存默认开发机：{error}',

  title: '设置',
  tabs: '设置分类',
  tabAccount: '账号',
  tabAppearance: '外观',
  tabNotify: '通知',
  tabLoad: '开发机负载',
  tabPhone: '手机',
  phoneHint: '用手机相机扫一扫，在手机浏览器里打开 Hare，再用同一个账号登录。手机要能访问这个地址。',
  phoneQr: '{address} 的二维码',
  phoneQrFailed: '二维码没画出来。刷新页面再试，或者在手机上输入下面的地址。（{reason}）',
  phoneLocalhost: '这一页是用本机地址（{host}）打开的，手机访问不到。换成手机能访问的地址打开，这里就会显示二维码。',
  signInAccount: '登录账号 {username}',
  changePassword: '修改密码',
  loadHint: '所有在线开发机的当前负载。',
  noLoad: '没有负载数据：这个 Dashboard 的版本还不上报开发机负载。',
} as const satisfies Domain;
