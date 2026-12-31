// packages/server/i18n/preview.mts
// 预览的出错页和 markdown 中转页上的文字（docs/project-docs.md 第 11 节、docs/i18n.md 第 10 节）。
// 这两种页面由 relay 直接发给浏览器，没有前端替它们渲染。
import type { SiteErrorCode } from '../../../lib/site-files.mts';
import { translator, type Locale, type Translation } from './catalog.mts';

const zh = {
  'readOnly': '预览只支持读取',
  'badAddress': '预览地址不合法',
  'invalid': '预览链接无效',
  'expired': '预览链接已过期',
  'expired.detail': '回到 Hare 的文档面板重新打开这个页面（面板里的预览会自动续期）。',
  'revoked': '登录已失效',
  'revoked.detail': '这个预览链接是在改密码 / 撤销登录之前签发的，请重新登录后再打开。',
  'noAccess': '无权访问该会话',
  'noAccess.detail': '这个预览是从一个会话里打开的，而你已经看不到那个会话了（共享被取消或会话已转交）。',
  'offline': '开发机 {machine} 不在线',
  'offline.detail': '它的 daemon 重新连上 relay 之后刷新即可。',
  'outdated': '开发机 {machine} 的 daemon 不支持直接浏览',
  'outdated.detail': '升级那台机器上的 Hare 并重启 daemon（Node 须 ≥ 22.18）。',
  'busy': '这台开发机上同时打开的预览文件太多',
  'busy.detail': '稍后刷新再试。',
  'notFound': '找不到这个文件',
  'notShown': '这个文件不能预览',
  'failed': '从开发机读取失败',
  /** reason 是开发机或 relay 说的原因，只有中文 */
  'failed.detail': '{reason}',
  'markdown': '这是项目里的一篇 markdown 文档 {path}。在 Hare 的文档面板里会用 markdown 渲染器打开它；整页打开时可以{link}。',
  'markdown.raw': '看原文',
} as const;

const en: Translation<typeof zh> = {
  'readOnly': 'Previews can only be read',
  'badAddress': 'This preview address is not valid',
  'invalid': 'This preview link is not valid',
  'expired': 'This preview link has expired',
  'expired.detail': 'Open the page again from the documents in Hare. A preview shown there renews itself.',
  'revoked': 'This sign-in is no longer valid',
  'revoked.detail': 'The preview link is from before a password change or a sign-out everywhere. Sign in again, then open the page again.',
  'noAccess': 'You cannot open this session',
  'noAccess.detail': 'This preview was opened from a session that you no longer see. It is not shared with you any more, or it belongs to somebody else now.',
  'offline': 'The machine {machine} is offline',
  'offline.detail': 'Reload this page once its daemon is connected again.',
  'outdated': 'The daemon on {machine} is too old for previews',
  'outdated.detail': 'Upgrade Hare on that machine and restart the daemon (Node 22.18 or newer).',
  'busy': 'Too many previewed files are open on this machine',
  'busy.detail': 'Reload in a moment.',
  'notFound': 'This file was not found',
  'notShown': 'This file cannot be previewed',
  'failed': 'The file could not be read from the machine',
  'failed.detail': 'The machine did not answer in time, or the connection broke off. Reload to try again.',
  'markdown': '{path} is a Markdown document of the project. The document panel in Hare opens it formatted. Here you can {link}.',
  'markdown.raw': 'read its source',
};

export const t = translator(zh, en);

const REFUSED: Readonly<Record<Exclude<SiteErrorCode, 'io'>, string>> = {
  bad_path: 'The address does not lead to a file of this project.',
  forbidden: 'Hidden files, keys and files outside the project folder are not shown, nor are paths that this machine blocks.',
  not_found: 'It may have been moved or deleted. A folder opens only if it has an index.html.',
  not_file: 'It is not a regular file.',
  too_large: 'It is larger than this machine lets previews be.',
  busy: 'Too many previewed files are open on this machine. Reload in a moment.',
};

/** 开发机为什么不给这个文件。它说的话（said）更具体，但多半是中文，所以英文按 code 说；io 的说明是系统给的英文，两种语言都用它。 */
export const whyRefused = (locale: Locale, code: SiteErrorCode, said: string) => locale === 'en' && code !== 'io' ? REFUSED[code] : said;
