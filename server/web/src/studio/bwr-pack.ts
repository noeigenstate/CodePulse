import { AMBIENT_RED_MAX_BYTES, type AmbientRedPlane } from '@codepulse/shared'

export const EINK_BMP_W = 384
export const EINK_BMP_H = 208
const RED_INK_LUMA = 0.42
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]

export interface PackedBwr {
  imageHex: string
  red?: AmbientRedPlane
}

export interface BwrPackOptions {
  red?: boolean
  invert?: boolean
  /** -50..50 */
  brightness?: number
  /** -50..50 */
  contrast?: number
  /** Auto tone stretch + local contrast (best for photos; disable for crisp poster graphics). */
  toneMap?: boolean
}

export interface ImageConvertOptions extends BwrPackOptions {
  fit?: 'contain' | 'cover'
}

export type PosterFrame = 'clean' | 'editorial' | 'ticket' | 'grid'
export type PosterAccent = 'red' | 'black'
export type PosterAlign = 'left' | 'center'

export interface PosterConfig {
  frame: PosterFrame
  kicker: string
  headline: string
  body: string
  footerLeft: string
  footerRight: string
  accent: PosterAccent
  align: PosterAlign
}

export const DEFAULT_POSTER: PosterConfig = {
  frame: 'editorial',
  kicker: 'TODAY · FOCUS',
  headline: '少即是多',
  body: '把最值得做的一件事，留给今天头脑最清醒的两个小时。',
  footerLeft: 'CODEPULSE STUDIO',
  footerRight: 'NO. 01',
  accent: 'red',
  align: 'left',
}

const clamp = (v: number) => Math.min(1, Math.max(0, v))

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

function setBit(plane: Uint8Array, bit: number): void {
  plane[bit >> 3] = plane[bit >> 3]! | (128 >> (bit & 7))
}

function blur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  const r = Math.max(1, Math.round(Math.sqrt((12 * sigma * sigma) / 3 + 1) / 2))
  const a = Float32Array.from(src)
  const b = new Float32Array(src.length)
  const pass = (from: Float32Array, to: Float32Array, horizontal: boolean) => {
    const outer = horizontal ? h : w
    const inner = horizontal ? w : h
    for (let o = 0; o < outer; o++) {
      const at = (i: number) => {
        const c = Math.min(inner - 1, Math.max(0, i))
        return from[horizontal ? o * w + c : c * w + o]!
      }
      let sum = 0
      for (let i = -r; i <= r; i++) sum += at(i)
      for (let i = 0; i < inner; i++) {
        to[horizontal ? o * w + i : i * w + o] = sum / (2 * r + 1)
        sum += at(i + r + 1) - at(i - r)
      }
    }
  }
  for (let k = 0; k < 3; k++) {
    pass(a, b, true)
    pass(b, a, false)
  }
  return a
}

function rollOff(v: number): number {
  const toe = 0.15
  const shoulder = 0.75
  const top = 0.9
  if (v < toe) return toe * 0.25 + v * 0.75
  if (v > shoulder && v < 0.995) {
    return shoulder + ((v - shoulder) / (0.995 - shoulder)) * (top - shoulder)
  }
  return v
}

function tone(luma: Float32Array, w: number, h: number): Float32Array {
  const histogram = new Uint32Array(256)
  for (let i = 0; i < luma.length; i++) histogram[Math.round(clamp(luma[i]!) * 255)]!++
  const at = (fraction: number) => {
    let seen = 0
    for (let i = 0; i < 256; i++) {
      if ((seen += histogram[i]!) >= fraction * luma.length) return i / 255
    }
    return 1
  }
  const lo = at(0.01)
  const hi = at(0.995)
  if (hi - lo < 0.05) return Float32Array.from(luma)
  const x = luma.map((v) => clamp((v - lo) / (hi - lo)))
  const median = Float32Array.from(x).sort()[x.length >> 1]!
  const gamma = Math.min(1.6, Math.max(0.35, Math.log(0.5) / Math.log(Math.max(median, 1e-3))))
  for (let i = 0; i < x.length; i++) x[i] = x[i]! ** gamma
  const wide = blur(x, w, h, 12)
  for (let i = 0; i < x.length; i++) x[i] = clamp(x[i]! + 0.6 * (x[i]! - wide[i]!))
  const fine = blur(x, w, h, 1.2)
  for (let i = 0; i < x.length; i++) x[i] = clamp(x[i]! + 1.2 * (x[i]! - fine[i]!))
  for (let i = 0; i < x.length; i++) x[i] = rollOff(x[i]!)
  return x
}

function redness(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b)
  const chroma = max - Math.min(r, g, b)
  if (r < max || chroma < 1e-3) return 0
  const hue = ((g - b) / chroma) * 60
  return (
    clamp((18 - Math.abs(hue + 2)) / 10) *
    clamp((chroma / max - 0.5) / 0.3) *
    clamp((max - 0.12) / 0.2)
  )
}

type Rect = { x: number; y: number; w: number; h: number }

function redRectangle(score: Float32Array, minScore = 60): Rect | null {
  const stride = EINK_BMP_W + 1
  const sat = new Float64Array(stride * (EINK_BMP_H + 1))
  for (let y = 0; y < EINK_BMP_H; y++) {
    for (let x = 0; x < EINK_BMP_W; x++) {
      sat[(y + 1) * stride + x + 1] =
        score[y * EINK_BMP_W + x]! +
        sat[y * stride + x + 1]! +
        sat[(y + 1) * stride + x]! -
        sat[y * stride + x]!
    }
  }
  const sum = (x: number, y: number, w: number, h: number) =>
    sat[(y + h) * stride + x + w]! -
    sat[y * stride + x + w]! -
    sat[(y + h) * stride + x]! +
    sat[y * stride + x]!
  let best: (Rect & { s: number }) | null = null
  for (let w = 64; w <= EINK_BMP_W; w += 8) {
    const h = Math.min(EINK_BMP_H, Math.floor((AMBIENT_RED_MAX_BYTES * 8) / w))
    for (let y = 0; y + h <= EINK_BMP_H; y += 4) {
      for (let x = 0; x + w <= EINK_BMP_W; x += 8) {
        const s = sum(x, y, w, h)
        if (!best || s > best.s) best = { x, y, w, h, s }
      }
    }
  }
  if (!best || best.s < minScore) return null
  return { x: best.x, y: best.y, w: best.w, h: best.h }
}

/**
 * Runtime-agnostic RGBA bitmap -> protocol-valid 384x208 1-bit black (+ optional red plane) hex.
 * Uses Atkinson serpentine error diffusion and matches apps/desktop/src/main/ambient-image.ts.
 */
export function packRgbaToBwr(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  options: BwrPackOptions = {},
): PackedBwr {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    width > EINK_BMP_W ||
    height < 1 ||
    height > EINK_BMP_H ||
    rgba.length !== width * height * 4
  ) {
    throw new Error('图片尺寸无效')
  }
  const left = Math.floor((EINK_BMP_W - width) / 2)
  const top = Math.floor((EINK_BMP_H - height) / 2)
  const luma = new Float32Array(width * height)
  const reds = new Float32Array(EINK_BMP_W * EINK_BMP_H)
  const visible = new Uint8Array(width * height)
  const brightShift = (options.brightness ?? 0) / 100
  const contrastFactor = Math.pow(2, (options.contrast ?? 0) / 35)

  for (let i = 0; i < width * height; i++) {
    const alpha = rgba[i * 4 + 3]! / 255
    const channel = (c: number) => (rgba[i * 4 + c]! / 255) * alpha + (1 - alpha)
    const r = channel(0)
    const g = channel(1)
    const b = channel(2)
    let y = 0.299 * r + 0.587 * g + 0.114 * b
    y = clamp((y - 0.5) * contrastFactor + 0.5 + brightShift)
    if (options.invert) y = 1 - y
    luma[i] = y
    visible[i] = alpha > 0 ? 1 : 0
    if (options.red) {
      reds[(Math.floor(i / width) + top) * EINK_BMP_W + (i % width) + left] = redness(r, g, b)
    }
  }

  const x = options.toneMap === false ? Float32Array.from(luma) : tone(luma, width, height)
  const rect = options.red ? redRectangle(reds, options.toneMap === false ? 20 : 120) : null
  const isRed = (px: number, py: number) => {
    if (!rect) return false
    const ax = px + left
    const ay = py + top
    if (ax < rect.x || ax >= rect.x + rect.w || ay < rect.y || ay >= rect.y + rect.h) return false
    if (options.toneMap === false) return reds[ay * EINK_BMP_W + ax]! > 0.35
    return reds[ay * EINK_BMP_W + ax]! > ((BAYER[(py % 4) * 4 + (px % 4)]! + 0.5) / 16) * 0.9
  }

  const black = new Uint8Array((EINK_BMP_W * EINK_BMP_H) / 8)
  const red = rect ? new Uint8Array((rect.w * rect.h) / 8) : null
  for (let py = 0; py < height; py++) {
    const d = py % 2 === 0 ? 1 : -1
    for (let n = 0; n < width; n++) {
      const px = d === 1 ? n : width - 1 - n
      const i = py * width + px
      let out = 1
      if (!visible[i]) out = 1
      else if (red && rect && isRed(px, py)) {
        out = RED_INK_LUMA
        setBit(red, (py + top - rect.y) * rect.w + px + left - rect.x)
      } else if (x[i]! < 0.5) {
        out = 0
        setBit(black, (py + top) * EINK_BMP_W + px + left)
      }
      if (options.toneMap !== false) {
        const e = (x[i]! - out) / 8
        for (const [dx, dy] of [
          [d, 0],
          [2 * d, 0],
          [-d, 1],
          [0, 1],
          [d, 1],
          [0, 2],
        ] as const) {
          const qx = px + dx
          const qy = py + dy
          if (qx >= 0 && qx < width && qy < height) x[qy * width + qx]! += e
        }
      }
    }
  }

  const hasRed = Boolean(red && red.some((v) => v !== 0))
  return {
    imageHex: bytesToHex(black),
    ...(rect && hasRed && red ? { red: { ...rect, hex: bytesToHex(red) } } : {}),
  }
}
