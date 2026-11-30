import qrcode from 'qrcode-generator'
import { EINK_BMP_H as H, EINK_BMP_W as W, packRgbaToBwr, type PackedBwr } from './bwr-pack'
import type { FontFace, FreeElement, ImageElement, Ink, TextElement } from './free-elements'

// Elements are drawn in pure inks, so the packer's plain threshold keeps their edges crisp.
const INK: Record<Ink, string> = { black: '#000000', white: '#ffffff', red: '#ff0000' }
const FONT: Record<FontFace, string> = {
  sans: '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", Inter, system-ui, sans-serif',
  serif: '"Songti SC", "Noto Serif CJK SC", SimSun, Georgia, serif',
  mono: 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace',
}
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5]
const LINE_HEIGHT = 1.25

function canvasOf(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('浏览器不支持 Canvas 渲染')
  return [canvas, ctx]
}

const textFont = (e: TextElement) => `${e.bold ? 700 : 400} ${e.size}px ${FONT[e.font]}`

function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.replace(/\r/g, '').split('\n')) {
    let line = ''
    for (const ch of Array.from(paragraph)) {
      if (line && ctx.measureText(line + ch).width > maxWidth) {
        lines.push(line)
        line = ch
      } else line += ch
    }
    lines.push(line)
  }
  return lines
}

let measurer: CanvasRenderingContext2D | undefined
/** The height a text element needs for its wrapped lines, so its box follows its content. */
export function textHeight(e: TextElement): number {
  measurer ??= canvasOf(1, 1)[1]
  measurer.font = textFont(e)
  return Math.ceil(wrapLines(measurer, e.text, Math.max(8, e.w)).length * e.size * LINE_HEIGHT)
}

const patterns = new Map<string, CanvasPattern | null>()
/** A fill at less than 100% keeps that share of pixels in an ordered dot pattern. */
function fillStyle(ctx: CanvasRenderingContext2D, ink: Ink, shade: number): string | CanvasPattern {
  if (shade >= 100) return INK[ink]
  const key = `${ink}${shade}`
  if (!patterns.has(key)) {
    const [tile, tileCtx] = canvasOf(4, 4)
    tileCtx.fillStyle = INK[ink]
    BAYER.forEach((v, i) => {
      if ((v + 0.5) / 16 < shade / 100) tileCtx.fillRect(i % 4, i >> 2, 1, 1)
    })
    patterns.set(key, ctx.createPattern(tile, 'repeat'))
  }
  return patterns.get(key) ?? INK[ink]
}

const pictures = new Map<string, HTMLImageElement>()
/** Resolves once every picture on the canvas is decoded; a broken one is skipped when drawing. */
export function loadPictures(elements: FreeElement[]): Promise<void> {
  const waits: Promise<void>[] = []
  for (const e of elements) {
    if (e.type !== 'image' || pictures.has(e.src)) continue
    const img = new Image()
    pictures.set(e.src, img)
    waits.push(
      new Promise((done) => {
        img.onload = img.onerror = () => done()
        img.src = e.src
      }),
    )
  }
  return Promise.all(waits).then(() => undefined)
}

const converted = new Map<string, HTMLCanvasElement>()
/** Turns a picture into pure black, white and red pixels at the size it is drawn. */
function convertPicture(img: HTMLImageElement, e: ImageElement): HTMLCanvasElement {
  const w = Math.min(W * 2, Math.max(1, Math.round(Math.abs(e.w))))
  const h = Math.min(H * 2, Math.max(1, Math.round(Math.abs(e.h))))
  const key = `${e.src.length}:${e.src.slice(-32)}:${w}x${h}:${e.mode}:${e.brightness}:${e.keepRed}`
  const cached = converted.get(key)
  if (cached) return cached
  const [canvas, ctx] = canvasOf(w, h)
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, w, h)
  const data = ctx.getImageData(0, 0, w, h)
  const px = data.data
  const luma = new Float32Array(w * h)
  const red = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4]! / 255
    const g = px[i * 4 + 1]! / 255
    const b = px[i * 4 + 2]! / 255
    // Transparent pixels count as paper, so they add nothing to the diffusion around them.
    luma[i] = px[i * 4 + 3]! < 128 ? 1 : 0.299 * r + 0.587 * g + 0.114 * b + e.brightness / 100
    red[i] = e.keepRed && r > 0.45 && r - Math.max(g, b) > 0.25 ? 1 : 0
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x
      const dark = luma[i]! < 0.5
      if (e.mode === 'dither' && !red[i]) {
        // Atkinson diffusion: pass on three quarters of the error, which keeps highlights clean.
        const error = (luma[i]! - (dark ? 0 : 1)) / 8
        for (const [dx, dy] of [
          [1, 0],
          [2, 0],
          [-1, 1],
          [0, 1],
          [1, 1],
          [0, 2],
        ] as const) {
          const qx = x + dx
          const qy = y + dy
          if (qx >= 0 && qx < w && qy < h) luma[qy * w + qx]! += error
        }
      }
      px[i * 4] = red[i] || !dark ? 255 : 0
      px[i * 4 + 1] = px[i * 4 + 2] = red[i] || dark ? 0 : 255
      // Fully transparent pixels stay transparent, so a logo can sit on top of other elements.
      px[i * 4 + 3] = px[i * 4 + 3]! < 128 ? 0 : 255
    }
  }
  ctx.putImageData(data, 0, 0)
  if (converted.size > 32) converted.clear()
  converted.set(key, canvas)
  return canvas
}

function drawQr(ctx: CanvasRenderingContext2D, e: Extract<FreeElement, { type: 'qr' }>): void {
  const size = Math.min(e.w, e.h)
  let code: ReturnType<typeof qrcode> | undefined
  try {
    code = qrcode(0, 'M')
    code.addData(e.url.trim() || ' ')
    code.make()
  } catch {
    code = undefined // the text is too long for a QR code
  }
  ctx.fillStyle = INK.white
  ctx.fillRect(e.x, e.y, size, size)
  if (!code) return
  const count = code.getModuleCount()
  // One module of quiet zone on each side; whole-pixel modules keep the code scannable.
  const cell = Math.max(1, Math.floor(size / (count + 2)))
  const offset = Math.floor((size - cell * count) / 2)
  ctx.fillStyle = INK[e.color]
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; col++) {
      if (code.isDark(row, col))
        ctx.fillRect(e.x + offset + col * cell, e.y + offset + row * cell, cell, cell)
    }
  }
}

/** The smallest size at which a QR code for this text still has one pixel per module. */
export function qrMinSize(url: string): number {
  try {
    const code = qrcode(0, 'M')
    code.addData(url.trim() || ' ')
    code.make()
    return code.getModuleCount() + 2
  } catch {
    return 0
  }
}

function drawElement(ctx: CanvasRenderingContext2D, e: FreeElement): void {
  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  if (e.type === 'rect' || e.type === 'ellipse') {
    const stroke = e.stroke !== 'none' && e.strokeWidth > 0 ? e.strokeWidth : 0
    ctx.beginPath()
    if (e.type === 'rect') ctx.rect(e.x + stroke / 2, e.y + stroke / 2, e.w - stroke, e.h - stroke)
    else
      ctx.ellipse(
        e.x + e.w / 2,
        e.y + e.h / 2,
        Math.max(0.5, (e.w - stroke) / 2),
        Math.max(0.5, (e.h - stroke) / 2),
        0,
        0,
        Math.PI * 2,
      )
    if (e.fill !== 'none') {
      ctx.fillStyle = fillStyle(ctx, e.fill, e.shade)
      ctx.fill()
    }
    if (stroke && e.stroke !== 'none') {
      ctx.strokeStyle = INK[e.stroke]
      ctx.lineWidth = stroke
      ctx.stroke()
    }
  } else if (e.type === 'line' || e.type === 'path') {
    ctx.strokeStyle = INK[e.color]
    ctx.lineWidth = Math.max(1, e.strokeWidth)
    ctx.beginPath()
    if (e.type === 'line') {
      ctx.moveTo(e.x, e.y)
      ctx.lineTo(e.x + e.w, e.y + e.h)
    } else {
      e.points.forEach(([px, py], i) => {
        const x = e.x + px * e.w
        const y = e.y + py * e.h
        if (i) ctx.lineTo(x, y)
        else ctx.moveTo(x, y)
      })
    }
    ctx.stroke()
  } else if (e.type === 'text') {
    ctx.fillStyle = INK[e.color]
    ctx.font = textFont(e)
    ctx.textBaseline = 'top'
    ctx.textAlign = e.align
    const anchor = e.align === 'center' ? e.x + e.w / 2 : e.align === 'right' ? e.x + e.w : e.x
    wrapLines(ctx, e.text, Math.max(8, e.w)).forEach((line, i) =>
      ctx.fillText(line, anchor, e.y + Math.round(i * e.size * LINE_HEIGHT)),
    )
  } else if (e.type === 'qr') {
    drawQr(ctx, e)
  } else if (e.type === 'image') {
    const img = pictures.get(e.src)
    if (img?.naturalWidth) {
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(convertPicture(img, e), Math.round(e.x), Math.round(e.y))
    }
  }
  ctx.restore()
}

export interface PackedCanvas extends PackedBwr {
  /** Red pixels the panel cannot show: its red layer is one rectangle of limited size. */
  lostRed: number
}

/**
 * Draws the elements bottom to top and packs the result into the card's bitmap.
 * Call `loadPictures` first, or pictures that are still decoding are left out.
 */
export function packFreeCanvas(elements: FreeElement[]): PackedCanvas {
  const [, ctx] = canvasOf(W, H)
  ctx.fillStyle = INK.white
  ctx.fillRect(0, 0, W, H)
  for (const e of elements) drawElement(ctx, e)
  const { data } = ctx.getImageData(0, 0, W, H)
  const packed = packRgbaToBwr(data, W, H, { red: true, toneMap: false })
  let lostRed = 0
  const area = packed.red
  for (let i = 0; i < W * H; i++) {
    if (data[i * 4]! < 200 || data[i * 4 + 1]! > 60 || data[i * 4 + 2]! > 60) continue
    const x = i % W
    const y = Math.floor(i / W)
    if (!area || x < area.x || x >= area.x + area.w || y < area.y || y >= area.y + area.h) lostRed++
  }
  return { ...packed, lostRed }
}

/** Shrinks an uploaded picture so the draft stays small, and returns it as a data URL. */
export function readPicture(file: File): Promise<{ src: string; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      const scale = Math.min(1, (W * 2) / img.naturalWidth, (H * 2) / img.naturalHeight)
      const width = Math.max(1, Math.round(img.naturalWidth * scale))
      const height = Math.max(1, Math.round(img.naturalHeight * scale))
      const [canvas, ctx] = canvasOf(width, height)
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(img, 0, 0, width, height)
      resolve({ src: canvas.toDataURL('image/png'), width, height })
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('无法解码该图片，请换一张 PNG / JPEG / WebP'))
    }
    img.src = url
  })
}
