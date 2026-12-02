import { EINK_BMP_H as H, EINK_BMP_W as W } from './bwr-pack'

/** `fit` fills about nine tenths of the stage at any scale; the others are exact multiples. */
export type CanvasZoom = 'fit' | 1 | 2 | 3

export const FIT_RATIO = 0.9

/**
 * The sheet's on-screen size in CSS pixels for a stage with `availW`×`availH` free. `fit` may land
 * between whole multiples; the canvas is drawn with `image-rendering: pixelated`, so it stays sharp.
 */
export function sheetSize(zoom: CanvasZoom, availW: number, availH: number) {
  if (zoom !== 'fit') return { w: W * zoom, h: H * zoom }
  const scale = Math.min((availW * FIT_RATIO) / W, (availH * FIT_RATIO) / H)
  return { w: Math.max(120, Math.round(W * scale)), h: Math.max(65, Math.round(H * scale)) }
}
