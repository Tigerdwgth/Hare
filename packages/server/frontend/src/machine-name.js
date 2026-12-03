// 开发机名字的显示形态。桌面版会话列表、机器下拉、开发机面板共用这一份。
//
// machineId 是台账里的真名（日志、归属、WS 握手都用它），但它常常很长：
//   · 主机名默认带域：`laptop-a.tailnet-example.ts.net`
//   · 容器/集群里带一串随机后缀：`edgebox-r0a1b2c3d4e5-5f6a7b8c9-x2k4q`
// 这些名字塞进侧栏会被截断成一排省略号，一眼分不出是哪台。所以**显示**用短名，
// 完整名放 title（鼠标悬停看得到），真名本身绝不改 —— 改了就对不上台账。

/**
 * 列表里显示的短名。
 * @param {string} mid 台账里的 machineId
 * @returns {string} 短名；mid 为空时回 'local'（会话可能来自没报名字的本地连接）
 */
export function shortMachineId(mid) {
  if (!mid || mid === 'local') return 'local';
  // 只剥掉 DNS 域名：`laptop-a.tailnet-example.ts.net` → `laptop-a`。
  //
  // 这里**故意不**按 `-` 截断。原来 SessionTabs 里那份实现是「超过两段就只留前两段」，
  // 本意是对付 k8s 的随机后缀（`edgebox-r0a1b2c3d4e5-5f6a7b8c9-x2k4q`），但它会把
  // `gpu-node-05` 砍成 `gpu-node` —— 同一批机器的编号正好在被砍掉的那一段，
  // 两台机器在列表里看起来一模一样。宁可让长名字靠 CSS 省略号 + title 处理，
  // 也不能把有意义的部分丢掉：名字是用来区分机器的。
  return String(mid).split('.')[0] || String(mid);
}

/** 短名与真名不一致时才需要 title —— 一致时加了反而是多余的悬停提示。 */
export function machineTitle(mid) {
  const short = shortMachineId(mid);
  return short === mid ? undefined : mid;
}

const machineOrder = new Intl.Collator('en', { numeric: true });

/**
 * 开发机分组 / 机器标签的排列顺序：按 machineId（数字段按数值比，gpu-2 排在 gpu-10 前面）。
 *
 * 为什么不按「到达顺序」或 relay 的 machine_list 顺序：两者都会随推送变 ——
 * 合并时刚推送的机器被挪到末尾、daemon 断线重连会让它在 machine_list 里排到最后，
 * 列表因此在用户眼前乱跳（拖拽到一半也会重排）。machineId 是唯一不随推送、重连、
 * 换设备而变的东西，桌面和手机看到的顺序也因此一致。
 * @param {string} a
 * @param {string} b
 */
export function compareMachineId(a, b) {
  return a === b ? 0 : machineOrder.compare(String(a || 'local'), String(b || 'local'));
}
