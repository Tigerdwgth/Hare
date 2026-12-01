// 浏览器存储的改名迁移（VibeAnything → Hare，docs/rename-to-hare.md）。
//
// 改名前，这个浏览器里记下的偏好有两种带旧名字的前缀：`vibeanything:`（提示音开关、像素小镇的布局 /
// 座位 / 选中的机器 / 名单开合）和它的缩写 `va-docs-`（文档面板的开合、宽度、清单与目录的开合）。
// 现在统一叫 `hare:` / `hare-docs-`。这里在页面启动时把旧键搬到新键上，用户不会因为改名丢布局。
//
// 不带产品名前缀的键（登录用的 token、主题、开着的终端标签、侧栏宽度、目录页开发机……）没有改名，不用搬。
// 前端别处一律只读写新键；旧前缀只在这个文件里出现。等用过旧版的浏览器都打开过一次新版，这个文件可以删。

/** [旧前缀, 新前缀]。按前缀搬，是因为像素小镇的布局按机器分开存（`…:pixelLayout:<机器名>`），键名列不全。 */
const RENAMED_PREFIXES = [
  ['vibeanything:', 'hare:'],
  ['va-docs-', 'hare-docs-'],
];

/**
 * 把一个存储里带旧前缀的键搬到新前缀下：新键还没有就写过去，然后删掉旧键。
 * 新键已经有值时不覆盖（新版已经写过，它更新），旧键同样删掉。搬过一次之后旧键没了，再调就是空转。
 * @param {Storage} storage localStorage 或 sessionStorage
 * @returns {number} 搬过去的键数
 */
export function migrateRenamedKeys(storage) {
  const renames = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    const hit = RENAMED_PREFIXES.find(([from]) => key.startsWith(from));
    if (hit) renames.push([key, hit[1] + key.slice(hit[0].length)]);
  }
  let moved = 0;
  for (const [oldKey, newKey] of renames) {
    if (storage.getItem(newKey) === null) {
      storage.setItem(newKey, storage.getItem(oldKey));
      moved += 1;
    }
    storage.removeItem(oldKey);
  }
  return moved;
}

/**
 * 页面启动时调一次（见 storage-migration-boot.js）。
 * 存储用不了（隐私模式、被策略禁用）或配额满时什么都不搬：这些偏好本来也存不住，页面照常起来。
 */
export function migrateRenamedStorage() {
  for (const name of ['localStorage', 'sessionStorage']) {
    try { migrateRenamedKeys(window[name]); } catch { /* 见上 */ }
  }
}
