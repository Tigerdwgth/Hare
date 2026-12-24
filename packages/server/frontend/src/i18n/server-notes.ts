import { describeServerMessage, type ServerMessage } from './server-errors';

/**
 * 一组理由（推荐候选的 reasons / blockers）：texts 是服务端的中文原句，codes 的同一位置是它的 code；旧 relay 没有 codes，显示原句。
 * 单独一个文件：只有懒加载的面板用它，放进 server-errors.ts 会跟着进手机的主包。
 */
export function describeNotes(texts: readonly string[] | undefined, codes: readonly ServerMessage[] | undefined): string[] {
  return (texts ?? []).map((error, i) => describeServerMessage({ ...codes?.[i], error }));
}
