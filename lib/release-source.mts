// lib/release-source.mts
// Hare 从哪里下载（docs/install.md 第 4、8 节）。install.sh 里有一份同样的规则（sh 写的），两边要一致：
//   - 发布包：GitHub Release 的 hare.tar.gz + hare.tar.gz.sha256（最新版走 releases/latest/download/ 的跳转）；
//   - 源码包：GitHub 按 ref 生成的 archive（没有校验和，只靠 HTTPS）；
//   - HARE_GITHUB_PROXY：加在 https://github.com/… 前面的前缀（国内网络）；HARE_BUNDLE_URL：直接给一个包的地址。
export const REPO = 'Tigerdwgth/Hare';
export const BUNDLE_NAME = 'hare.tar.gz';

/** 加上 HARE_GITHUB_PROXY 前缀（只对 github.com 的地址）。 */
export function viaGithubProxy(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const proxy = env.HARE_GITHUB_PROXY || '';
  return proxy && url.startsWith('https://github.com/') ? `${proxy}${url}` : url;
}

/** 安装脚本的地址（README、`hare invite` 打印的一行命令用它）。 */
export function installScriptUrl(): string {
  return `https://raw.githubusercontent.com/${REPO}/main/install.sh`;
}

/** 发布包地址：version 形如 v4.3.0；不给就是最新版。 */
export function bundleUrl(version: string | null = null, env: NodeJS.ProcessEnv = process.env): string {
  if (env.HARE_BUNDLE_URL) return env.HARE_BUNDLE_URL;
  const base = `https://github.com/${REPO}/releases`;
  return viaGithubProxy(version ? `${base}/download/${version}/${BUNDLE_NAME}` : `${base}/latest/download/${BUNDLE_NAME}`, env);
}

/** 源码包地址（按分支 / tag / 提交）。 */
export function sourceUrl(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  return viaGithubProxy(`https://github.com/${REPO}/archive/${encodeURIComponent(ref)}.tar.gz`, env);
}
