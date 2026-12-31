// lib/release-source.mts
// Hare 从哪里下载（docs/install.md 第 4、8 节）。install.sh 里有一份同样的规则（sh 写的），两边要一致：
//   - 发布包：GitHub Release 的 hare.tar.gz + hare.tar.gz.sha256（最新版走 releases/latest/download/ 的跳转）；
//   - 源码包：GitHub 按 ref 生成的 archive（没有校验和，只靠 HTTPS）；
//   - HARE_GITHUB_PROXY：加在 https://github.com/… 前面的前缀（国内网络）；HARE_BUNDLE_URL：直接给一个包的地址。
import type { BuildInfo } from './version-info.mts';

export const REPO = 'Tigerdwgth/Hare';
export const BUNDLE_NAME = 'hare.tar.gz';

/** 加上 HARE_GITHUB_PROXY 前缀（只对 github.com 的地址）。 */
export function viaGithubProxy(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const proxy = env.HARE_GITHUB_PROXY || '';
  return proxy && url.startsWith('https://github.com/') ? `${proxy}${url}` : url;
}

/** 安装脚本的地址（README 里的也是它）。 */
export function installScriptUrl(): string {
  return `https://raw.githubusercontent.com/${REPO}/main/install.sh`;
}

/**
 * 在一台新机器上装 Hare 的命令，后面直接接 `hare join` 的参数。照 build（签发邀请码的那台）的装法装：
 * Release 整包装的就装最新 Release；按 ref 装的装同一个 ref；git 检出的装 main 的源码。
 */
export function installCommand(build: Pick<BuildInfo, 'source' | 'ref'>): string {
  const ref = build.source === 'release' ? '' : ` --ref ${build.source === 'ref' ? build.ref : 'main'}`;
  return `curl -fsSL ${installScriptUrl()} | sh -s --${ref}`;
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
