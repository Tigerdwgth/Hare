/**
 * Floor tiles: one plain 16×16 tile, tinted per layout tile (Photoshop-style Colorize).
 */

import type { SpriteData, FloorColor } from './types.js'
import { getColorizedSprite } from './colorize.js'
import { TILE_SIZE, FALLBACK_FLOOR_COLOR } from '../pixel-constants.js'

// **必须是模块级常量**：spriteCache 用 WeakMap<SpriteData, canvas> 做键，每次新建一份就必然 miss
const FLOOR_SPRITE: SpriteData = Array.from(
  { length: TILE_SIZE },
  () => Array(TILE_SIZE).fill(FALLBACK_FLOOR_COLOR) as string[],
)

/** Wall color constant */
export const WALL_COLOR = '#3A3A5C'

export function getColorizedFloorSprite(color: FloorColor): SpriteData {
  return getColorizedSprite(`floor-${color.h}-${color.s}-${color.b}-${color.c}`, FLOOR_SPRITE, { ...color, colorize: true })
}
