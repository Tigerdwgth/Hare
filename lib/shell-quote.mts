// lib/shell-quote.mts

/** 单引号包起来，给 sh / bash / zsh 当一个参数用。 */
export function quoteShellArg(value: unknown): string {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}
