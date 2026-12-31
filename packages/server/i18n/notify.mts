// packages/server/i18n/notify.mts
// 手机 / 飞书通知正文的服务端词条（docs/i18n.md 第 10 节）。relay 在把通知发出去的那一刻就得
// 把标题、正文、按钮文字拼好 —— 推送服务与飞书机器人那边没有前端、做不了按界面语言渲染，
// 所以 relay 自己带一份小词条：zh-CN 与 en 两份，键集合在类型层面必须一致（少一个键、多一个键
// `npm run typecheck` 都报错），`{name}` 换成参数。
//
// 收件人的语言偏好在 users.language（auth.js 的 getProfile 读）；没设过就用中文（保持现状）。
// 前端那份词条目录（frontend/src/i18n/locales/）不在这里复用：这是给服务端进程自己拼句子的，
// 与前端按 code 渲染是两条路，别 require 进来。

import { translator, type Translation } from './catalog.mts';

const zh = {
  'title.status': '{name} {status}',
  'body.ask': '{machine} · 点开回答',
  'body.view': '{machine} · 点开查看',
  'test.title': 'Hare 通知测试',
  'test.body': '收到这条说明通知通了',
  'button.mobile': '手机打开',
  'button.desktop': '电脑打开',
} as const;

const en: Translation<typeof zh> = {
  'title.status': '{name} · {status}',
  'body.ask': '{machine} · Tap to reply',
  'body.view': '{machine} · Tap to view',
  'test.title': 'Hare notification test',
  'test.body': 'You got this because notifications are working',
  'button.mobile': 'Open on phone',
  'button.desktop': 'Open on computer',
};

export const t = translator(zh, en);
