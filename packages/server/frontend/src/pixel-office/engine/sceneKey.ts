// 场景摘要：renderFrame 画出来的东西取决于哪些输入，就把哪些输入拼进来。
// 摘要与上一次画的那一帧相同 → 画面一个像素都不会变，游戏循环跳过这次 render。
//
// 只收「会改变画面」的字段，不收纯逻辑计时器（wanderTimer、seatTimer、frameTimer……）：
// 那些每帧都在变，收进来就等于每帧重画。小人走路（x/y）、打字翻帧（frame）、气泡淡出
// （bubbleTimer 只在淡出那 0.5 秒里收）、生成/消散特效（matrixEffectTimer）照常每帧都变，
// 动画因此一帧不少；全员静止时摘要不变，就不画。
//
// 引用类的输入（tileMap / furniture / layout / seats）都是整体替换、从不原地改
// （见 officeState.rebuildFromLayout / rebuildFurnitureInstances、editorActions 全是不可变更新），
// 所以按对象身份比较即可。

import { BUBBLE_FADE_DURATION_SEC } from '../../pixel-constants.js'
import type { OfficeState } from './officeState.js'
import { getSceneVersion } from './sceneVersion.js'

export interface SceneView {
  width: number
  height: number
  zoom: number
  panX: number
  panY: number
}

const refIds = new WeakMap<object, number>()
let nextRefId = 1
function refId(o: object | null | undefined): number {
  if (!o) return 0
  let id = refIds.get(o)
  if (id === undefined) {
    id = nextRefId++
    refIds.set(o, id)
  }
  return id
}

export function computeSceneKey(os: OfficeState, view: SceneView): string {
  const layout = os.getLayout()
  const parts: Array<string | number | boolean | null | undefined> = [
    getSceneVersion(),
    view.width, view.height, view.zoom,
    // renderFrame 里平移按整数设备像素取整，取整后相同的平移画出来一样
    Math.round(view.panX), Math.round(view.panY),
    refId(os.tileMap), refId(os.furniture), refId(layout), refId(os.seats),
    os.selectedAgentId, os.hoveredAgentId,
    os.hoveredTile ? `${os.hoveredTile.col},${os.hoveredTile.row}` : '',
  ]
  for (const ch of os.characters.values()) {
    parts.push(
      ch.id, ch.x, ch.y, ch.state, ch.dir, ch.frame, ch.isActive, ch.phase, ch.currentTool,
      ch.palette, ch.hueShift, ch.seatId, ch.bubbleType,
      // 等待气泡只在最后 0.5 秒淡出，透明度 = bubbleTimer / 淡出时长；之前一直是不透明的
      ch.bubbleType === 'waiting' && ch.bubbleTimer < BUBBLE_FADE_DURATION_SEC ? ch.bubbleTimer : -1,
      ch.matrixEffect, ch.matrixEffect ? ch.matrixEffectTimer : -1,
    )
  }
  return parts.join('|')
}
