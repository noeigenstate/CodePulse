import type { AmbientRedPlane } from '@codepulse/shared'
import {
  EINK_BMP_H,
  EINK_BMP_W,
  packRgbaToBwr,
  type ImageConvertOptions,
  type PackedBwr,
  type PosterConfig,
} from './bwr-pack'

export {
  DEFAULT_POSTER,
  EINK_BMP_H,
  EINK_BMP_W,
  packRgbaToBwr,
  type BwrPackOptions,
  type ImageConvertOptions,
  type PackedBwr,
  type PosterAccent,
  type PosterAlign,
  type PosterConfig,
  type PosterFrame,
} from './bwr-pack'

export function convertImageElementToBwr(
  img: HTMLImageElement,
  options: ImageConvertOptions = {},
): PackedBwr {
  const canvas = document.createElement('canvas')
  canvas.width = EINK_BMP_W
  canvas.height = EINK_BMP_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器不支持 Canvas 渲染')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, EINK_BMP_W, EINK_BMP_H)

  const iw = img.naturalWidth || img.width
  const ih = img.naturalHeight || img.height
  if (!iw || !ih) throw new Error('图片尺寸无效')

  const fit = options.fit ?? 'contain'
  const scale =
    fit === 'cover'
      ? Math.max(EINK_BMP_W / iw, EINK_BMP_H / ih)
      : Math.min(EINK_BMP_W / iw, EINK_BMP_H / ih)
  const dw = Math.round(iw * scale)
  const dh = Math.round(ih * scale)
  const dx = Math.round((EINK_BMP_W - dw) / 2)
  const dy = Math.round((EINK_BMP_H - dh) / 2)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, dx, dy, dw, dh)

  const imageData = ctx.getImageData(0, 0, EINK_BMP_W, EINK_BMP_H)
  return packRgbaToBwr(imageData.data, EINK_BMP_W, EINK_BMP_H, {
    ...options,
    toneMap: true,
  })
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const paragraphs = text.replace(/\r/g, '').split('\n')
  const lines: string[] = []
  for (const para of paragraphs) {
    if (!para) {
      if (lines.length < maxLines) lines.push('')
      continue
    }
    let current = ''
    for (const ch of Array.from(para)) {
      const next = current + ch
      if (ctx.measureText(next).width > maxWidth && current) {
        lines.push(current)
        current = ch
        if (lines.length >= maxLines) return lines
      } else {
        current = next
      }
    }
    if (current && lines.length < maxLines) lines.push(current)
    if (lines.length >= maxLines) return lines
  }
  return lines
}

/**
 * Renders a visual three-color e-ink poster on an offscreen 384x208 canvas and packs it into
 * crisp protocol-valid BWR hex (`imageHex` + optional `red`).
 */
export function renderPosterToBwr(poster: PosterConfig): PackedBwr {
  const canvas = document.createElement('canvas')
  canvas.width = EINK_BMP_W
  canvas.height = EINK_BMP_H
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器不支持 Canvas 渲染')

  const ink = '#111111'
  const red = poster.accent === 'red' ? '#dc1e1e' : ink
  const sans =
    '"PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", Inter, system-ui, -apple-system, sans-serif'
  const mono = 'ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace'

  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, EINK_BMP_W, EINK_BMP_H)

  if (poster.frame === 'grid') {
    ctx.strokeStyle = '#000000'
    ctx.lineWidth = 1
    ctx.fillStyle = ink
    for (let y = 16; y < EINK_BMP_H - 12; y += 16) {
      for (let x = 16; x < EINK_BMP_W - 12; x += 16) {
        ctx.fillRect(x, y, 1, 1)
      }
    }
    ctx.strokeRect(6.5, 6.5, EINK_BMP_W - 13, EINK_BMP_H - 13)
  } else if (poster.frame === 'editorial') {
    ctx.strokeStyle = ink
    ctx.lineWidth = 2
    ctx.strokeRect(5, 5, EINK_BMP_W - 10, EINK_BMP_H - 10)
    ctx.lineWidth = 1
    ctx.strokeRect(9.5, 9.5, EINK_BMP_W - 19, EINK_BMP_H - 19)
  } else if (poster.frame === 'ticket') {
    ctx.strokeStyle = ink
    ctx.lineWidth = 2
    ctx.strokeRect(8, 8, EINK_BMP_W - 16, EINK_BMP_H - 16)
    ctx.fillStyle = '#ffffff'
    ctx.beginPath()
    ctx.arc(8, EINK_BMP_H / 2, 8, 0, Math.PI * 2)
    ctx.arc(EINK_BMP_W - 8, EINK_BMP_H / 2, 8, 0, Math.PI * 2)
    ctx.fill()
    ctx.strokeStyle = ink
    ctx.lineWidth = 2
    ctx.beginPath()
    ctx.arc(8, EINK_BMP_H / 2, 8, -Math.PI / 2, Math.PI / 2)
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(EINK_BMP_W - 8, EINK_BMP_H / 2, 8, Math.PI / 2, (Math.PI * 3) / 2)
    ctx.stroke()
  }

  const padX = poster.frame === 'clean' ? 12 : 24
  const contentW = EINK_BMP_W - padX * 2
  const isCenter = poster.align === 'center'
  const anchorX = isCenter ? EINK_BMP_W / 2 : padX
  ctx.textBaseline = 'top'

  let cursorY = poster.frame === 'clean' ? 10 : 20

  const kicker = poster.kicker.trim()
  if (kicker) {
    ctx.font = `700 12px ${mono}`
    const kw = Math.min(contentW, Math.ceil(ctx.measureText(kicker).width) + 14)
    const kx = isCenter ? Math.round((EINK_BMP_W - kw) / 2) : padX
    ctx.fillStyle = red
    ctx.fillRect(kx, cursorY, kw, 20)
    ctx.fillStyle = '#ffffff'
    ctx.textAlign = 'center'
    ctx.fillText(kicker, kx + kw / 2, cursorY + 4, kw - 8)
    cursorY += 28
  }

  const headline = poster.headline.trim()
  if (headline) {
    const headlineSize =
      Array.from(headline).length <= 8 ? 32 : Array.from(headline).length <= 14 ? 26 : 21
    ctx.font = `700 ${headlineSize}px ${sans}`
    ctx.fillStyle = ink
    ctx.textAlign = isCenter ? 'center' : 'left'
    const lines = wrapTextLines(ctx, headline, contentW, 2)
    for (const line of lines) {
      ctx.fillText(line, anchorX, cursorY)
      cursorY += headlineSize + 6
    }
    ctx.fillStyle = red
    const barW = isCenter ? 64 : 48
    ctx.fillRect(isCenter ? Math.round((EINK_BMP_W - barW) / 2) : padX, cursorY + 2, barW, 3)
    cursorY += 12
  }

  const body = poster.body.trim()
  const hasFooter = Boolean(poster.footerLeft.trim() || poster.footerRight.trim())
  const bottomLimit = hasFooter ? EINK_BMP_H - 36 : EINK_BMP_H - 16
  if (body && cursorY < bottomLimit - 14) {
    ctx.font = `500 15px ${sans}`
    ctx.fillStyle = ink
    ctx.textAlign = isCenter ? 'center' : 'left'
    const maxBodyLines = Math.max(1, Math.floor((bottomLimit - cursorY) / 21))
    const bodyLines = wrapTextLines(ctx, body, contentW, maxBodyLines)
    for (const line of bodyLines) {
      ctx.fillText(line, anchorX, cursorY)
      cursorY += 21
    }
  }

  if (hasFooter) {
    const fy = EINK_BMP_H - (poster.frame === 'clean' ? 22 : 28)
    ctx.strokeStyle = ink
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(padX, fy - 6)
    ctx.lineTo(EINK_BMP_W - padX, fy - 6)
    ctx.stroke()

    ctx.font = `600 11px ${mono}`
    ctx.fillStyle = ink
    if (poster.footerLeft.trim()) {
      ctx.textAlign = 'left'
      ctx.fillText(poster.footerLeft.trim(), padX, fy, contentW * 0.65)
    }
    if (poster.footerRight.trim()) {
      ctx.textAlign = 'right'
      ctx.fillStyle = red
      ctx.fillText(poster.footerRight.trim(), EINK_BMP_W - padX, fy, contentW * 0.35)
    }
  }

  const imageData = ctx.getImageData(0, 0, EINK_BMP_W, EINK_BMP_H)
  return packRgbaToBwr(imageData.data, EINK_BMP_W, EINK_BMP_H, {
    red: poster.accent === 'red',
    toneMap: false,
  })
}

/** Paint protocol BWR planes onto a 384x208 canvas in authentic e-ink tones. */
export function paintBwrToCanvas(
  canvas: HTMLCanvasElement,
  imageHex: string,
  red?: AmbientRedPlane,
): void {
  canvas.width = EINK_BMP_W
  canvas.height = EINK_BMP_H
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const out = ctx.createImageData(EINK_BMP_W, EINK_BMP_H)
  const px = out.data
  for (let i = 0; i < EINK_BMP_W * EINK_BMP_H; i++) {
    px[i * 4] = 244
    px[i * 4 + 1] = 242
    px[i * 4 + 2] = 236
    px[i * 4 + 3] = 255
  }

  const paintPlane = (
    hex: string,
    ox: number,
    oy: number,
    w: number,
    h: number,
    rgb: [number, number, number],
  ) => {
    const totalBits = w * h
    for (let byteIdx = 0; byteIdx * 2 + 1 < hex.length && byteIdx * 8 < totalBits; byteIdx++) {
      const byte = parseInt(hex.slice(byteIdx * 2, byteIdx * 2 + 2), 16)
      if (!byte) continue
      for (let bit = 0; bit < 8; bit++) {
        if ((byte & (128 >> bit)) === 0) continue
        const idx = byteIdx * 8 + bit
        if (idx >= totalBits) break
        const x = ox + (idx % w)
        const y = oy + Math.floor(idx / w)
        if (x < 0 || x >= EINK_BMP_W || y < 0 || y >= EINK_BMP_H) continue
        const p = (y * EINK_BMP_W + x) * 4
        px[p] = rgb[0]
        px[p + 1] = rgb[1]
        px[p + 2] = rgb[2]
      }
    }
  }

  paintPlane(imageHex, 0, 0, EINK_BMP_W, EINK_BMP_H, [27, 27, 27])
  if (red) {
    paintPlane(red.hex, red.x, red.y, red.w, red.h, [192, 57, 43])
  }
  ctx.putImageData(out, 0, 0)
}
