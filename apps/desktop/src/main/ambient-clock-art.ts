import type { AmbientRedPlane, ClockStyle } from '@codepulse/shared'

/**
 * Clock faces for the 384 x 208 picture area. Digits are drawn as strokes along skeletons, so they
 * stay smooth at any size without enlarging a bitmap font. As in ambient-pet-art.ts every pixel is
 * decided at its centre: the e-paper only has black, white and red.
 */
const WIDTH = 384
const HEIGHT = 208
/** MCU limit for one red rectangle, see docs/device-api-v1.md. */
const RED_MAX_BYTES = 3072
const PAPER = 0
const INK = 1
const RED = 2
type Color = 0 | 1 | 2
type Pt = readonly [number, number]
type Canvas = Uint8Array

function segmentDistance(px: number, py: number, [ax, ay]: Pt, [bx, by]: Pt): number {
  const dx = bx - ax,
    dy = by - ay
  const len2 = dx * dx + dy * dy
  const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

/** Paint every pixel of the box whose centre is inside. */
function paint(
  c: Canvas,
  [x0, y0, x1, y1]: readonly [number, number, number, number],
  color: Color,
  inside: (x: number, y: number) => boolean,
): void {
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(HEIGHT - 1, y1); y++)
    for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(WIDTH - 1, x1); x++)
      if (inside(x + 0.5, y + 0.5)) c[y * WIDTH + x] = color
}

/** Round-capped polyline. */
function stroke(c: Canvas, points: readonly Pt[], width: number, color: Color = INK): void {
  const xs = points.map((p) => p[0]),
    ys = points.map((p) => p[1])
  const box = [
    Math.min(...xs) - width,
    Math.min(...ys) - width,
    Math.max(...xs) + width,
    Math.max(...ys) + width,
  ] as const
  paint(c, box, color, (x, y) => {
    for (let i = 1; i < points.length; i++)
      if (segmentDistance(x, y, points[i - 1]!, points[i]!) <= width / 2) return true
    return false
  })
}

function roundRect(
  c: Canvas,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  color: Color = INK,
): void {
  paint(c, [x, y, x + w, y + h], color, (px, py) => {
    const qx = Math.abs(px - x - w / 2) - w / 2 + r,
      qy = Math.abs(py - y - h / 2) - h / 2 + r
    return Math.min(Math.max(qx, qy), 0) + Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) <= r
  })
}

function disc(c: Canvas, cx: number, cy: number, r: number, color: Color = INK): void {
  paint(c, [cx - r, cy - r, cx + r, cy + r], color, (x, y) => Math.hypot(x - cx, y - cy) <= r)
}

/** Points along an ellipse, degrees clockwise from three o'clock. */
function arc(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  from: number,
  to: number,
  steps = 40,
): Pt[] {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const a = ((from + ((to - from) * i) / steps) * Math.PI) / 180
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] as const
  })
}

/** Digit skeletons (stroke centre lines) in a 56 x 104 box. */
const DIGITS: readonly (readonly (readonly Pt[])[])[] = [
  [[...arc(28, 28, 28, 28, 180, 360), ...arc(28, 76, 28, 28, 0, 180), [0, 28]]],
  [
    [
      [10, 20],
      [34, 0],
      [34, 104],
    ],
  ],
  [[...arc(28, 28, 28, 28, 190, 390), [1, 104], [56, 104]]],
  [
    arc(28, 26.5, 26, 26.5, 200, 450),
    arc(28, 77, 28, 27, 270, 520),
    [
      [20, 51.5],
      [28, 51.5],
    ],
  ],
  [
    [
      [38, 0],
      [0, 74],
      [56, 74],
    ],
    [
      [42, 44],
      [42, 104],
    ],
  ],
  [[[51, 0], [8, 0], [4, 46], ...arc(27, 72, 29, 32, 232, 500)]],
  [
    arc(28, 75, 28, 29, 0, 360),
    [
      [0.5, 72],
      [2, 58],
      [10, 40],
      [38, 0],
    ],
  ],
  [
    [
      [0, 0],
      [56, 0],
      [19, 104],
    ],
  ],
  [arc(28, 25, 23, 25, 0, 360), arc(28, 77, 28, 27, 0, 360)],
  [
    arc(28, 29, 28, 29, 0, 360),
    [
      [55.5, 32],
      [54, 46],
      [46, 64],
      [18, 104],
    ],
  ],
]

/** `nudge` moves the narrow "1" left so the gaps between digits look even. */
function digit(
  c: Canvas,
  n: number,
  x: number,
  y: number,
  scale: number,
  width: number,
  color: Color = INK,
  nudge = 6 * scale,
): void {
  const left = n === 1 ? x - nudge : x
  for (const line of DIGITS[n]!)
    stroke(
      c,
      line.map(([a, b]) => [left + a * scale, y + b * scale] as const),
      width,
      color,
    )
}

const digitsOf = (h: number, m: number) => [Math.floor(h / 10), h % 10, Math.floor(m / 10), m % 10]

/** Large digits over a row of 24 hour cells that fill up as the day goes by. */
function drawBig(c: Canvas, h: number, m: number): void {
  const digits = digitsOf(h, m),
    y = 20
  for (const [i, x] of [17, 100, 226, 309].entries()) digit(c, digits[i]!, x, y, 1.06, 14)
  disc(c, 192, y + 36, 7.5, RED)
  disc(c, 192, y + 76, 7.5, RED)
  for (let i = 0; i < 24; i++) {
    const x = 11 + i * 14.7 + Math.floor(i / 6) * 4.5
    const filled = Math.max(0, Math.min(1, h + m / 60 - i))
    roundRect(c, x, 168, 11, 20, 3.5)
    if (filled === 1) continue
    roundRect(c, x + 2, 170, 7, 16, 2, PAPER)
    if (filled > 0) roundRect(c, x + 2, 170 + 16 * (1 - filled), 7, 16 * filled + 0.5, 1)
  }
}

/** Split-flap cards: white digits on black, a seam across the middle and a notch on each side. */
function drawFlip(c: Canvas, h: number, m: number): void {
  const digits = digitsOf(h, m)
  const w = 80,
    y = 22,
    mid = y + 82
  for (const [i, x] of [6, 92, 212, 298].entries()) {
    roundRect(c, x, y, w, 164, 14)
    digit(c, digits[i]!, x + w / 2 - 28, mid - 52, 1, 13, PAPER, 4.2)
    for (const row of [mid - 1, mid])
      for (let px = x; px < x + w; px++)
        c[row * WIDTH + px] = c[row * WIDTH + px] === INK ? PAPER : INK
    roundRect(c, x - 1, mid - 8, 6, 16, 2.5, PAPER)
    roundRect(c, x + w - 5, mid - 8, 6, 16, 2.5, PAPER)
  }
  disc(c, 192, mid - 22, 6.5, RED)
  disc(c, 192, mid + 22, 6.5, RED)
}

/** A dial with the time in small digits and one dot per hour beside it. */
function drawDial(c: Canvas, h: number, m: number): void {
  const cx = 104,
    cy = 104,
    radius = 100
  const at = (degrees: number, r: number): Pt => {
    const a = ((degrees - 90) * Math.PI) / 180
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)]
  }
  stroke(c, arc(cx, cy, radius - 2, radius - 2, 0, 360, 160), 4)
  for (let i = 0; i < 60; i++) {
    const outer = radius - 10
    if (i % 5) disc(c, ...at(i * 6, outer - 2), 1.4)
    else {
      const quarter = i % 15 === 0
      stroke(c, [at(i * 6, outer - (quarter ? 17 : 11)), at(i * 6, outer)], quarter ? 7 : 3.5)
    }
  }
  const hourAngle = (h % 12) * 30 + m / 2
  stroke(c, [at(hourAngle, -12), at(hourAngle, 50)], 10)
  stroke(c, [at(m * 6, -16), at(m * 6, 76)], 6)
  disc(c, cx, cy, 10)
  disc(c, cx, cy, 5.5, RED)
  const digits = digitsOf(h, m)
  for (const [i, x] of [230, 265, 317, 352].entries()) digit(c, digits[i]!, x, 56, 0.5, 7)
  disc(c, 304, 73, 3.6)
  disc(c, 304, 92, 3.6)
  for (let i = 0; i < 24; i++) {
    const x = 233 + (i % 12) * 12.5,
      y = 136 + Math.floor(i / 12) * 15
    disc(c, x, y, 4.6)
    if (i >= h) disc(c, x, y, 2.8, PAPER)
  }
}

export interface ClockArt {
  /** 384 x 208, row-major, MSB first, 1 = black. */
  imageHex: string
  /** Smallest byte-aligned rectangle around the red ink. */
  red: AmbientRedPlane
}

function pack(c: Canvas): ClockArt {
  const black = Buffer.alloc((WIDTH * HEIGHT) / 8)
  let left = WIDTH,
    right = -1,
    top = HEIGHT,
    bottom = -1
  for (let i = 0; i < c.length; i++) {
    if (c[i] === INK) black[i >> 3]! |= 0x80 >> (i & 7)
    if (c[i] !== RED) continue
    const x = i % WIDTH,
      y = Math.floor(i / WIDTH)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = y
  }
  const x = left & ~7,
    w = (right | 7) + 1 - x,
    h = bottom - top + 1
  if ((w * h) / 8 > RED_MAX_BYTES) throw new Error('clock red plane is too large')
  const red = Buffer.alloc((w * h) / 8)
  for (let row = 0; row < h; row++)
    for (let col = 0; col < w; col++)
      if (c[(top + row) * WIDTH + x + col] === RED) {
        const bit = row * w + col
        red[bit >> 3]! |= 0x80 >> (bit & 7)
      }
  return { imageHex: black.toString('hex'), red: { x, y: top, w, h, hex: red.toString('hex') } }
}

const FACES: Record<ClockStyle, (c: Canvas, h: number, m: number) => void> = {
  big: drawBig,
  flip: drawFlip,
  dial: drawDial,
}
/** The latest face per style: the card list is built on every status poll, the time changes rarely. */
const latest = new Map<ClockStyle, { key: number; art: ClockArt }>()

export function renderClockArt(style: ClockStyle, hour: number, minute: number): ClockArt {
  const key = hour * 60 + minute
  const cached = latest.get(style)
  if (cached?.key === key) return cached.art
  const canvas = new Uint8Array(WIDTH * HEIGHT)
  FACES[style](canvas, hour, minute)
  const art = pack(canvas)
  latest.set(style, { key, art })
  return art
}
