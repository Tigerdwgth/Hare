// packages/mobile-contract/shape.mts
// 按 bridge-v1.json 里的写法核对一个值。契约自己的测试、前端的单测、真浏览器测试里扮演 app 的那一头共用。
import contract from './bridge-v1.json' with { type: 'json' };

export type Shape = string | null | { [field: string]: string };

const shapes: Record<string, { [field: string]: string }> = contract.shapes;
const primitives: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isInteger(value),
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
};

/** 一个值为什么不符合写法；符合返回 null。写法：字段表、`a|b`（任一）、`x[]`（数组）、基本类型、shapes 里的名字，其余按字面值比。 */
export function mismatch(shape: Shape, value: unknown, at: string): string | null {
  if (shape === null) return value === null ? null : `${at} 应为 null`;
  if (typeof shape === 'string') {
    if (shape.includes('|')) return shape.split('|').some((one) => mismatch(one, value, at) === null) ? null : `${at} 不是 ${shape}`;
    if (shape.endsWith('[]')) {
      if (!Array.isArray(value)) return `${at} 应为数组`;
      return value.map((item, i) => mismatch(shape.slice(0, -2), item, `${at}[${i}]`)).find(Boolean) ?? null;
    }
    const primitive = primitives[shape];
    if (primitive) return primitive(value) ? null : `${at} 应为 ${shape}`;
    const named = shapes[shape];
    if (named) return mismatch(named, value, at);
    return value === shape ? null : `${at} 应为 ${shape}`;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${at} 应为对象`;
  const fields = new Map(Object.entries(shape).map(([name, type]) => [name.replace(/\?$/, ''), { type, optional: name.endsWith('?') }]));
  const extra = Object.keys(value).find((name) => !fields.has(name));
  if (extra) return `${at}.${extra} 没有写在字段表里`;
  for (const [name, { type, optional }] of fields) {
    if (!(name in value)) {
      if (optional) continue;
      return `${at}.${name} 缺失`;
    }
    const found = mismatch(type, (value as Record<string, unknown>)[name], `${at}.${name}`);
    if (found) return found;
  }
  return null;
}
