// relay / daemon 发来、要直接给人看的文字（docs/i18n.md 第 5 节）。
//
// 约定：服务端在原来的中文 `error`（或 `message` / `reason`）之外再带一个稳定的 `code`（snake_case）和可选的 `params`。
// 前端认识这个 code（errors 功能域里有同名的键）就按当前语言渲染；不认识（更新的服务端加了新 code）
// 就显示服务端给的原文；服务端是旧版本、根本不带 code 时也是原文。
import { lookup, translate, type LooseParams } from './catalog';
import { getLocale } from './store';

export interface ServerMessage {
  code?: unknown;
  params?: unknown;
  error?: unknown;
  message?: unknown;
  reason?: unknown;
}

function isParams(value: unknown): value is LooseParams {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 服务端的 code 有没有对应的词条。只查当前语言：另一种语言的分块不一定加载了，两边的键有测试保证一致。 */
export function knowsServerCode(code: unknown): code is string {
  return typeof code === 'string' && /^[a-z][a-z0-9_]*$/.test(code) && lookup(getLocale(), `errors.${code}`) !== undefined;
}

/**
 * 一条服务端消息该显示的文字：认识的 code → 当前语言的词条；否则服务端原文（error / message / reason 依次）；
 * 都没有时用 fallback（调用方给的、已经按当前语言取好的兜底说明）。
 */
export function describeServerMessage(msg: ServerMessage | null | undefined, fallback = ''): string {
  if (!msg) return fallback;
  if (knowsServerCode(msg.code)) return translate(getLocale(), `errors.${msg.code}`, isParams(msg.params) ? msg.params : undefined);
  for (const field of [msg.error, msg.message, msg.reason]) {
    if (typeof field === 'string' && field) return field;
  }
  return fallback;
}
