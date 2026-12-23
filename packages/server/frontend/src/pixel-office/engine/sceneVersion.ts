// 画面用到的、不在 officeState 里的模块级状态的版本号：现在只有状态配色（statusPalette.ts）。
//
// 游戏循环靠场景摘要（sceneKey.ts）判断这一帧要不要重画，摘要只看 officeState 与视口；
// 所以这类状态的 setter 在替换时调一次 bumpSceneVersion()，摘要里带上这个版本号，下一帧就重画。

let version = 0

export function bumpSceneVersion(): void {
  version++
}

export function getSceneVersion(): number {
  return version
}
