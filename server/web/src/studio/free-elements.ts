/** The free canvas's element model and starting layouts. No DOM here: tests import it under Node. */

export type Ink = 'black' | 'red' | 'white'
export type Paint = Ink | 'none'
export type FontFace = 'sans' | 'serif' | 'mono'

interface Box {
  id: string
  x: number
  y: number
  w: number
  h: number
}

export interface TextElement extends Box {
  type: 'text'
  text: string
  size: number
  bold: boolean
  font: FontFace
  align: 'left' | 'center' | 'right'
  color: Ink
}

export interface ShapeElement extends Box {
  type: 'rect' | 'ellipse'
  fill: Paint
  /** Share of pixels a fill keeps, as an ordered dot pattern: 25, 50, 75 or 100. */
  shade: number
  stroke: Paint
  strokeWidth: number
}

/** `w` and `h` are the line's run and rise, so either may be negative. */
export interface LineElement extends Box {
  type: 'line'
  color: Ink
  strokeWidth: number
}

/** Freehand stroke; points are fractions of the box, so resizing the box scales the stroke. */
export interface PathElement extends Box {
  type: 'path'
  points: [number, number][]
  color: Ink
  strokeWidth: number
}

export interface ImageElement extends Box {
  type: 'image'
  /** The picture as a data URL, kept so it can be converted again when an option changes. */
  src: string
  /** `dither` suits photos and paintings; `line` keeps logos and line art crisp. */
  mode: 'dither' | 'line'
  /** -40..40 */
  brightness: number
  keepRed: boolean
}

export interface QrElement extends Box {
  type: 'qr'
  url: string
  color: Ink
}

export type FreeElement =
  | TextElement
  | ShapeElement
  | LineElement
  | PathElement
  | ImageElement
  | QrElement

export type FreeElementType = FreeElement['type']

export const ELEMENT_NAMES: Record<FreeElementType, string> = {
  text: '文字',
  rect: '矩形',
  ellipse: '圆',
  line: '线条',
  path: '手绘',
  image: '图片',
  qr: '二维码',
}

export const newElementId = () => Math.random().toString(36).slice(2, 10)

type Draft<T> = T extends FreeElement ? Omit<T, 'id'> : never

const text = (
  x: number,
  y: number,
  w: number,
  h: number,
  value: string,
  size: number,
  rest: Partial<TextElement> = {},
): Draft<TextElement> => ({
  type: 'text',
  x,
  y,
  w,
  h,
  text: value,
  size,
  bold: false,
  font: 'sans',
  align: 'left',
  color: 'black',
  ...rest,
})

const rect = (
  x: number,
  y: number,
  w: number,
  h: number,
  rest: Partial<ShapeElement> = {},
): Draft<ShapeElement> => ({
  type: 'rect',
  x,
  y,
  w,
  h,
  fill: 'black',
  shade: 100,
  stroke: 'none',
  strokeWidth: 0,
  ...rest,
})

export interface FreeTemplate {
  key: string
  label: string
  elements: Draft<FreeElement>[]
}

/** Starting points, not forms: every element stays editable once placed. */
export const FREE_TEMPLATES: FreeTemplate[] = [
  { key: 'blank', label: '空白', elements: [] },
  {
    key: 'poster',
    label: '海报',
    elements: [
      rect(0, 0, 384, 64, { fill: 'red' }),
      text(16, 14, 352, 38, '周五发布日', 30, { bold: true, color: 'white' }),
      { ...rect(288, 88, 80, 80, { shade: 50 }), type: 'ellipse' },
      text(16, 84, 260, 46, 'v1.9 冻结代码\n下午 3 点开始回归', 18),
      text(16, 180, 352, 14, 'CODEPULSE · RELEASE', 11, { bold: true, font: 'mono' }),
    ],
  },
  {
    key: 'quote',
    label: '每日一句',
    elements: [
      rect(0, 0, 384, 208, { fill: 'none', stroke: 'black', strokeWidth: 2 }),
      rect(16, 20, 6, 56, { fill: 'red' }),
      text(32, 16, 330, 66, '今天也留一点\n时间给自己。', 26, { bold: true, font: 'serif' }),
      { type: 'line', x: 32, y: 150, w: 320, h: 0, color: 'black', strokeWidth: 1 },
      text(32, 160, 320, 17, '每日一句', 13),
    ],
  },
  {
    key: 'count',
    label: '倒计时',
    elements: [
      text(0, 12, 384, 20, '距离上线还有', 16, { align: 'center' }),
      text(96, 36, 192, 130, '12', 104, { bold: true, align: 'center', color: 'red' }),
      text(0, 166, 384, 23, '天', 18, { bold: true, align: 'center' }),
      rect(24, 194, 336, 6, { shade: 25 }),
      rect(24, 194, 210, 6),
    ],
  },
]

export function templateElements(key: string): FreeElement[] {
  const template = FREE_TEMPLATES.find((t) => t.key === key)
  return (template?.elements ?? []).map((e) => ({ ...e, id: newElementId() }) as FreeElement)
}

/** The words on the canvas, for the card's plain-text fallback on firmware without bitmaps. */
export function canvasText(elements: FreeElement[]): string {
  const words = elements
    .filter((e): e is TextElement => e.type === 'text')
    .map((e) => e.text.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
  return Array.from(words).slice(0, 400).join('')
}
