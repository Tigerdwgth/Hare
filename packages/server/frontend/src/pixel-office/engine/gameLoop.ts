import { MAX_DELTA_TIME_SEC } from '../../pixel-constants.js'

export interface GameLoopCallbacks {
  update: (dt: number) => void
  render: (ctx: CanvasRenderingContext2D) => void
  /**
   * 这一帧画面的摘要（见 sceneKey.ts）。与上次 render 时的摘要相同就跳过 render ——
   * 静止的小镇原来每帧全量重画（实测每帧 7~8ms，60Hz 下占半个核）。
   * 返回 null 表示这一帧必须画（例如编辑模式：鬼影、网格跟着鼠标走，不值得逐项摘要）。
   */
  sceneKey: () => string | null
}

export interface GameLoop {
  stop: () => void
  /** 画布被外部清空（改 canvas.width/height 会清掉整张位图）之后调用：下一帧无条件重画 */
  invalidate: () => void
}

/**
 * update 每帧都跑（小人的计时器、寻路照常走）；render 只在场景摘要变了时跑。
 * 页面隐藏时浏览器不派发 rAF，整个循环自然停住。
 */
export function startGameLoop(
  canvas: HTMLCanvasElement,
  callbacks: GameLoopCallbacks,
): GameLoop {
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = false

  let lastTime = 0
  let rafId = 0
  let stopped = false
  let lastKey: string | null = null
  let dirty = true

  const frame = (time: number) => {
    if (stopped) return
    const dt = lastTime === 0 ? 0 : Math.min((time - lastTime) / 1000, MAX_DELTA_TIME_SEC)
    lastTime = time

    callbacks.update(dt)

    const key = callbacks.sceneKey()
    if (dirty || key === null || key !== lastKey) {
      dirty = false
      lastKey = key
      ctx.imageSmoothingEnabled = false
      callbacks.render(ctx)
    }

    rafId = requestAnimationFrame(frame)
  }

  rafId = requestAnimationFrame(frame)

  return {
    stop: () => {
      stopped = true
      cancelAnimationFrame(rafId)
    },
    invalidate: () => {
      dirty = true
    },
  }
}
