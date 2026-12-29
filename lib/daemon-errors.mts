// lib/daemon-errors.mts
// 开发机 daemon 经 WebSocket 发给浏览器、要直接显示给人的报错带稳定 code（docs/i18n.md 第 5 节）。
// 约定与 relay 那边一致：在原来的中文 `error` 之外带 `code`（snake_case，按域加前缀）与可选的 `params`，
// 前端认识 code 就按当前语言渲染，不认识 / 旧 daemon 没有 code 就显示原文。
//
// 这份 code 清单导出成常量，前端 tests/i18n-server-codes.test.ts 直接读它，核对每个 code 两种语言都有词条 ——
// 所以在这里加一个 code，就要在 frontend/src/i18n/locales/{zh-CN,en}/errors.ts 各加一条，漏了哪边测试会红。

export const DAEMON_ERROR_CODES = [
  'launch_directory_missing',
  'launch_not_directory',
  'launch_directory_denied',
  // ── 消息字段校验（lib/ws-client.js 的 assertMessageFields）
  'invalid_message_field',   // 字段 X 类型不合法
  'name_conflict',
  'spawn_failed',
  'agent_skills_read_failed',
  'agent_model_read_failed',
  'agent_model_unsupported', // 这个会话里的助手不是 Claude Code 或 Codex
  // ── 会话改名（lib/pty-manager.js 的 renameSession）
  'rename_empty_name',       // 名称不能为空
  'rename_session_not_found',// 会话不存在: X
  'rename_name_taken',       // 已存在同名会话: X
  'rename_failed',           // zmx 改名失败（底层输出在 params.detail）
  'stop_failed',
  'stop_cleanup_failed',
  // ── 文件访问（lib/ws-client.js 的 _listDir / _readFile、lib/project-docs.js）
  'access_denied',           // Access denied
  'directory_read_failed',
  'not_regular_file',        // Not a regular file
  'file_too_large',          // File too large（读文件 / 读文档资源共用）
  // ── 项目文档（lib/project-docs.js）
  'path_not_absolute',       // 目录必须是绝对路径
  'not_a_directory',         // 不是目录
  'not_in_project_root',     // 不在项目目录内
  'missing_asset_path',      // 没有给文件路径
  'unsupported_asset_type',  // 不支持的资源类型：X
  'file_not_found',          // 文件不存在
  'show_index_missing',
  'show_read_failed',
  'project_docs_git_error',  // 文档的 git 状态读取失败（底层输出在 params.detail）
] as const;

export type DaemonErrorCode = (typeof DAEMON_ERROR_CODES)[number];

export type DaemonErrorParams = Readonly<Record<string, string | number>>;

/** 带 code 的报错：message 是中文原文（原样发给旧前端），code / params 给新前端按语言渲染。 */
export class DaemonError extends Error {
  readonly code: DaemonErrorCode;
  readonly params?: DaemonErrorParams;
  constructor(code: DaemonErrorCode, message: string, params?: DaemonErrorParams) {
    super(message);
    this.name = 'DaemonError';
    this.code = code;
    this.params = params;
  }
}

/** 从任意抛出的值里读出它带的 code（不是 DaemonError 就没有）。 */
export function codeOf(err: unknown): DaemonErrorCode | undefined {
  return err instanceof DaemonError ? err.code : undefined;
}

/** 从任意抛出的值里读出它带的 params（不是 DaemonError 就没有）。 */
export function paramsOf(err: unknown): DaemonErrorParams | undefined {
  return err instanceof DaemonError ? err.params : undefined;
}
