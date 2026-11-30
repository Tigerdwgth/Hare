'use strict';

/**
 * 比较两个点分版本号（「1.19.5」「0.171.0」「2.1.329-beta」），返回负数 / 0 / 正数。
 * 开发机（lib/migration/probe.js）和 relay（packages/server/placement.js）共用：
 * 放在 lib/ 下，开发机只同步 lib/ 也能跑，不必带上 packages/server/。
 */
function compareVersions(a, b) {
  const pa = String(a).split(/[.\-+]/).map(n => Number.parseInt(n, 10) || 0);
  const pb = String(b).split(/[.\-+]/).map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

module.exports = { compareVersions };
