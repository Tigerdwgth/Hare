import sessionStatus from '../../../../../i18n/session-status.json';
import composerActions from './composerActions';
import project from './project';
// 简体中文词条（源语言）：所有功能域在这里汇总。加一个功能域 = 两种语言各加一个文件 + 两个 index 各加一行（docs/i18n.md）
import type { Catalog } from '../../types';
import common from './common';
import feishu from './feishu';
import time from './time';
import language from './language';
import appearance from './appearance';
import auth from './auth';
import settings from './settings';
import profile from './profile';
import dashboard from './dashboard';
import sessions from './sessions';
import terminal from './terminal';
import tasks from './tasks';
import migrate from './migrate';
import machines from './machines';
import usage from './usage';
import quota from './quota';
import messages from './messages';
import docs from './docs';
import notify from './notify';
import mobile from './mobile';
import pixel from './pixel';
import errors from './errors';

const zhCN = {
  status: sessionStatus['zh-CN'],
  composerActions,
  project,
  common,
  feishu,
  time,
  language,
  appearance,
  auth,
  settings,
  profile,
  dashboard,
  sessions,
  terminal,
  tasks,
  migrate,
  machines,
  usage,
  quota,
  messages,
  docs,
  notify,
  mobile,
  pixel,
  errors,
} as const satisfies Catalog;

export default zhCN;
