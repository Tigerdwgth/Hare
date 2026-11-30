// 界面文字覆盖率检查的核心（命令行入口是 ./i18n-check.mjs，用法见 docs/i18n.md 第 6 节）。
//
// 用 TypeScript 的解析器把源码切成语法树，只看「字面量」：字符串、模板字符串的各段、JSX 文本、正则。
// 注释天然不在其中，不用靠正则去猜哪里是注释。找出两类问题：
//   1. 还留在代码里的中文字面量 —— 界面文字应该在词条里；
//   2. t('功能域.键') 里写了不存在的键 —— .jsx 不做类型检查，键名写错只有这里查得出来。
//
// 确属数据而非界面文字的中文（要和服务端 / 开发机发来的中文原文比对的正则、给 agent 看的提示词……）
// 在同一行或上一行写 `i18n-allow: <理由>` 放行，整个文件都是数据时在文件开头写 `i18n-allow-file: <理由>`。
// 理由不能空：没写理由的放行标记本身算一个问题。
import ts from 'typescript';

/** 汉字、中日韩标点、全角字符。只含「…」「·」「→」这类通用符号的字符串不算中文。 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
const ALLOW_LINE = /i18n-allow:\s*(\S.*)?$/;
const ALLOW_FILE = /i18n-allow-file:\s*(\S.*)?$/;
/** 翻译函数：t(key) / t.rich(key) / translate(locale, key)，第一个（translate 是第二个）字符串参数是键。 */
const KEY_CALLEES: Readonly<Record<string, number>> = { t: 0, translate: 1 };

export interface Finding {
  file: string;
  line: number;
  column: number;
  text: string;
}

export interface AllowedFinding extends Finding {
  reason: string;
}

export interface ScanResult {
  /** 还留在代码里、没有放行的中文字面量 */
  remaining: Finding[];
  /** 放行了的（带理由），供审阅 */
  allowed: AllowedFinding[];
  /** 词条里不存在的键 */
  unknownKeys: Finding[];
  /** 写了放行标记却没写理由 */
  allowWithoutReason: Finding[];
  /** 键是拼出来的（模板字符串），静态核对不了，列出来供人工确认 */
  dynamicKeys: Finding[];
}

function scriptKindOf(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.ts')) return ts.ScriptKind.TS;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** 字面量节点在源码里的文字（JSX 文本去掉首尾空白，多行折成一行，方便看清单）。 */
function literalText(node: ts.Node, source: ts.SourceFile): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return node.text;
  if (ts.isJsxText(node)) return node.getText(source).replace(/\s+/g, ' ').trim();
  if (ts.isRegularExpressionLiteral(node)) return node.text;
  return null;
}

/** console.* 的参数是给开发者看的日志，不是界面文字。 */
function insideConsoleCall(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isCallExpression(cur)) {
      const callee = cur.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'console') return true;
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) return false;
  }
  return false;
}

/** 被调用的是不是翻译函数；是的话返回键所在的参数位置。 */
function keyArgIndex(call: ts.CallExpression): number | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return KEY_CALLEES[callee.text];
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'rich' && ts.isIdentifier(callee.expression) && callee.expression.text === 't') return 0;
  return undefined;
}

// 标记后面的理由。写在 JSX 注释里时，注释的结尾符号（星号斜杠、右花括号）不算理由。
function reasonOf(raw: string | undefined): string | null {
  return raw?.replace(/\*\/\}?\s*$/, '').trim() || null;
}

function allowReason(lines: readonly string[], line: number): string | null | undefined {
  for (const candidate of [lines[line], lines[line - 1]]) {
    const m = candidate === undefined ? null : ALLOW_LINE.exec(candidate);
    if (m) return reasonOf(m[1]);
  }
  return undefined;
}

/**
 * 扫一个文件。hasKey：词条里有没有这个键（'功能域.键'）。
 */
export function scanSource(file: string, code: string, hasKey: (key: string) => boolean): ScanResult {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const lines = code.split('\n');
  const result: ScanResult = { remaining: [], allowed: [], unknownKeys: [], allowWithoutReason: [], dynamicKeys: [] };
  const at = (node: ts.Node, text: string): Finding => {
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file, line: pos.line + 1, column: pos.character + 1, text };
  };

  const head = lines.slice(0, 15).map((l) => ALLOW_FILE.exec(l)).find(Boolean);
  const fileReason = head ? reasonOf(head[1]) : undefined;
  if (fileReason === null) result.allowWithoutReason.push({ file, line: 1, column: 1, text: 'i18n-allow-file' });

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const index = keyArgIndex(node);
      const arg = index === undefined ? undefined : node.arguments[index];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
        if (!hasKey(arg.text)) result.unknownKeys.push(at(arg, arg.text));
      } else if (arg && ts.isTemplateExpression(arg)) {
        result.dynamicKeys.push(at(arg, arg.getText(source)));
      }
    }
    const text = literalText(node, source);
    if (text !== null && CJK.test(text) && !insideConsoleCall(node)) {
      const finding = at(node, text);
      const reason = fileReason ?? allowReason(lines, finding.line - 1);
      if (reason === undefined) result.remaining.push(finding);
      else if (reason === null) result.allowWithoutReason.push(finding);
      else result.allowed.push({ ...finding, reason });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return result;
}

/** 源码里的一个字面量（console.* 的参数不算） */
export interface Literal {
  line: number;
  text: string;
}

/**
 * 一个文件里所有字面量的文字（字符串、模板各段、JSX 文本与属性、正则），注释不在其中。
 * 给别的「源码里不该出现某些字符」的守护测试用（旧表情、写死的旧强调色），判据与上面的中文扫描一致。
 */
export function collectLiterals(file: string, code: string): Literal[] {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, scriptKindOf(file));
  const out: Literal[] = [];
  const visit = (node: ts.Node): void => {
    const text = literalText(node, source);
    if (text !== null && !insideConsoleCall(node)) {
      out.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, text });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return out;
}

/** 把多份结果并成一份。 */
export function mergeResults(results: readonly ScanResult[]): ScanResult {
  const merged: ScanResult = { remaining: [], allowed: [], unknownKeys: [], allowWithoutReason: [], dynamicKeys: [] };
  for (const r of results) {
    merged.remaining.push(...r.remaining);
    merged.allowed.push(...r.allowed);
    merged.unknownKeys.push(...r.unknownKeys);
    merged.allowWithoutReason.push(...r.allowWithoutReason);
    merged.dynamicKeys.push(...r.dynamicKeys);
  }
  return merged;
}

/** 检查是否通过：没有残留中文、没有未知的键、放行标记都写了理由。 */
export function passes(result: ScanResult): boolean {
  return !result.remaining.length && !result.unknownKeys.length && !result.allowWithoutReason.length;
}

/**
 * 从一个功能域的词条文件（src/i18n/locales/zh-CN/<功能域>.ts）里取出键名：默认导出的那个对象字面量的属性名。
 * 不 import 词条模块本身：Node 直接跑 .ts 时要求 import 写全扩展名，而前端源码按 Vite 的习惯不写。
 */
export function collectDomainKeys(domain: string, code: string): string[] {
  const source = ts.createSourceFile(`${domain}.ts`, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const keys: string[] = [];
  const unwrap = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    while (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isParenthesizedExpression(cur)) cur = cur.expression;
    return cur;
  };
  for (const stmt of source.statements) {
    if (!ts.isExportAssignment(stmt)) continue;
    const obj = unwrap(stmt.expression);
    if (!ts.isObjectLiteralExpression(obj)) continue;
    for (const prop of obj.properties) {
      if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) keys.push(`${domain}.${prop.name.text}`);
    }
  }
  return keys;
}

/** 词条目录是否应被扫描：词条文件本身就是中文的家，不扫。 */
export function shouldScan(relPath: string): boolean {
  if (!/\.(jsx?|tsx?)$/.test(relPath)) return false;
  if (/\.d\.ts$/.test(relPath)) return false;
  return !relPath.split(/[\\/]/).join('/').includes('src/i18n/locales/');
}
