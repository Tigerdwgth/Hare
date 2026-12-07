import sessionStatus from '../../../../../i18n/session-status.json';
import composerActions from './composerActions';
import project from './project';
// 英文词条：整份的形状必须与简体中文那份一致（缺一个功能域或键，类型检查就报错）
import type { CatalogShape } from '../../types';
import type zhCN from '../zh-CN';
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

const en: CatalogShape<typeof zhCN> = {
  status: sessionStatus['en'],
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
};

export default en;
