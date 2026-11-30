// 画面用到的「模块级素材」的版本号：角色/地板/墙的精灵、家具目录、状态配色。
//
// 游戏循环靠场景摘要（sceneKey.ts）判断这一帧要不要重画，摘要只看 officeState 与视口；
// 这些素材是模块级变量、异步到达，不在 officeState 里，所以由各自的 setter 在替换时
// 调一次 bumpSceneVersion()，摘要里带上这个版本号 —— 素材一到，下一帧就重画。

let version = 0

export function bumpSceneVersion(): void {
  version++
}

export function getSceneVersion(): number {
  return version
}
