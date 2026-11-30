// TS 写的组件测试共用的小工具：查 DOM 时把「没找到」变成一句说清楚的失败，
// 而不是在下一行报「Cannot read properties of null」。
//
// 只给「这里必须有」的查询用；断言「没有」时照旧直接 querySelector 再 toBeNull()。

declare global {
  // React 18+ 的 act() 靠这个全局判断自己是不是跑在测试环境里（react-dom 的约定，@types/react 没有声明它）
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

/** 值必须存在；为 null / undefined 时以 what 为名报错。 */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`没找到：${what}`);
  return value;
}

/**
 * 在 scope 里找第一个匹配 selector 的元素，找不到就失败。
 * 给了 kind（如 HTMLTextAreaElement）还要求是那种元素，返回值就是那个类型 —— 不用 as 硬转。
 */
export function $(scope: ParentNode, selector: string): HTMLElement;
export function $<T extends Element>(scope: ParentNode, selector: string, kind: abstract new () => T): T;
export function $(scope: ParentNode, selector: string, kind: abstract new () => Element = HTMLElement): Element {
  const el = must(scope.querySelector(selector), selector);
  const tag = el.tagName.toLowerCase();
  if (!(el instanceof kind)) throw new Error(`${selector} 不是 ${kind.name}，而是 <${tag}>`);
  return el;
}

/** scope 里所有匹配 selector 的 HTML 元素。 */
export function $$(scope: ParentNode, selector: string): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>(selector)];
}

/** 按 aria-controls 找到折叠按钮控制的那块内容。 */
export function controlledBy(toggle: Element): HTMLElement {
  const id = must(toggle.getAttribute('aria-controls'), 'aria-controls');
  return must(document.getElementById(id), `#${id}`);
}
