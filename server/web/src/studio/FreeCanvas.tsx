import { AMBIENT_RED_MAX_BYTES } from '@codepulse/shared'
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import { Button } from '../ui'
import { EINK_BMP_H as H, EINK_BMP_W as W, paintBwrToCanvas } from './bwr-canvas'
import {
  loadPictures,
  packFreeCanvas,
  qrMinSize,
  readPicture,
  textHeight,
  type PackedCanvas,
} from './free-canvas'
import {
  ELEMENT_NAMES,
  FREE_TEMPLATES,
  newElementId,
  templateElements,
  type FreeElement,
  type Ink,
  type Paint,
} from './free-elements'

type Tool = 'select' | 'text' | 'rect' | 'ellipse' | 'line' | 'path' | 'image' | 'qr'
type Handle = 'nw' | 'ne' | 'sw' | 'se'
type Point = { x: number; y: number }
type Drag =
  | { mode: 'move'; id: string; start: Point; x: number; y: number }
  | { mode: 'resize'; id: string; handle: Handle; start: Point; from: FreeElement }
  | { mode: 'create'; id: string; start: Point }
  | { mode: 'draw'; id: string; trail: Point[] }

const TOOLS: { id: Tool; label: string; hint: string; icon: ReactNode }[] = [
  {
    id: 'select',
    label: '选择',
    hint: '点击元素后拖动；拖四角缩放。',
    icon: <path d="M5 3l12 7-5 1.5L10 17z" />,
  },
  {
    id: 'text',
    label: '文字',
    hint: '在画面上点一下，放一段文字。',
    icon: <path d="M4 5h12M10 5v12" />,
  },
  {
    id: 'rect',
    label: '矩形',
    hint: '在画面上拖出一个矩形。',
    icon: <rect x="3.5" y="5" width="13" height="10" rx="1" />,
  },
  {
    id: 'ellipse',
    label: '圆',
    hint: '在画面上拖出一个圆。',
    icon: <ellipse cx="10" cy="10" rx="6.5" ry="5.5" />,
  },
  { id: 'line', label: '线条', hint: '在画面上拖出一条线。', icon: <path d="M4 16L16 4" /> },
  {
    id: 'path',
    label: '画笔',
    hint: '按住在画面上自由画。',
    icon: <path d="M3 17c3 0 3-4 6-4s2 3 5 1 2-7 3-9" />,
  },
  {
    id: 'image',
    label: '图片',
    hint: '选一张画作、照片或 logo，自动转成黑白红三色。',
    icon: (
      <>
        <rect x="3" y="4" width="14" height="12" rx="1.5" />
        <path d="M3 13l4-4 4 4 2-2 4 4" />
      </>
    ),
  },
  {
    id: 'qr',
    label: '二维码',
    hint: '在画面上点一下，放一个指向你网站的二维码。',
    icon: (
      <>
        <rect x="3" y="3" width="5" height="5" />
        <rect x="12" y="3" width="5" height="5" />
        <rect x="3" y="12" width="5" height="5" />
        <path d="M12 12h2v2h-2zM15 15h2v2h-2z" />
      </>
    ),
  },
]

const INK_NAMES: Record<Paint, string> = { none: '无', black: '黑', red: '红', white: '白' }

/** The area an element can be grabbed by; a thin line gets a few pixels of slack. */
function bounds(e: FreeElement) {
  if (e.type !== 'line') return { x: e.x, y: e.y, w: e.w, h: e.h }
  return {
    x: Math.min(e.x, e.x + e.w) - 3,
    y: Math.min(e.y, e.y + e.h) - 3,
    w: Math.abs(e.w) + 6,
    h: Math.abs(e.h) + 6,
  }
}

const layerLabel = (e: FreeElement) =>
  e.type === 'text' ? e.text.split('\n')[0] || ELEMENT_NAMES.text : e.type === 'qr' ? e.url : ''

function InkPicker({
  label,
  value,
  allowNone,
  onPick,
}: {
  label: string
  value: Paint
  allowNone?: boolean
  onPick: (ink: Paint) => void
}) {
  const inks: Paint[] = allowNone ? ['none', 'black', 'red', 'white'] : ['black', 'red', 'white']
  return (
    <div className="mini-field">
      <span>{label}</span>
      <div className="fc-inks" role="group" aria-label={label}>
        {inks.map((ink) => (
          <button
            key={ink}
            type="button"
            className="fc-ink"
            data-ink={ink}
            aria-pressed={ink === value}
            aria-label={INK_NAMES[ink]}
            title={INK_NAMES[ink]}
            onClick={() => onPick(ink)}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * A free-form editor for one bitmap card. The stage shows the packed bitmap itself, so what the
 * author sees is exactly what the panel will draw.
 */
export function FreeCanvas({
  elements,
  onChange,
  onPacked,
}: {
  elements: FreeElement[]
  onChange: (next: FreeElement[]) => void
  onPacked: (packed: PackedCanvas) => void
}) {
  const [tool, setTool] = useState<Tool>('select')
  const [selected, setSelected] = useState<string | null>(null)
  const [snap, setSnap] = useState(true)
  const [packed, setPacked] = useState<PackedCanvas | null>(null)
  const [error, setError] = useState('')
  const [, redraw] = useState(0)
  const canvas = useRef<HTMLCanvasElement>(null)
  const filePicker = useRef<HTMLInputElement>(null)
  const drag = useRef<Drag | null>(null)
  const ink = useRef<Ink>('black')
  const history = useRef<{
    past: FreeElement[][]
    future: FreeElement[][]
    tag: string
    at: number
  }>({ past: [], future: [], tag: '', at: 0 })
  // Pointer moves arrive faster than renders, so edits build on this copy, not on the prop.
  const live = useRef(elements)
  live.current = elements
  const report = useRef(onPacked)
  report.current = onPacked

  useEffect(() => {
    let current = true
    void loadPictures(elements).then(() => {
      if (!current) return
      try {
        const next = packFreeCanvas(elements)
        setPacked(next)
        report.current(next)
      } catch (e) {
        setError((e as Error).message)
      }
    })
    return () => {
      current = false
    }
  }, [elements])

  useEffect(() => {
    if (canvas.current && packed) paintBwrToCanvas(canvas.current, packed.imageHex, packed.red)
  }, [packed])

  const commit = (next: FreeElement[]) => {
    live.current = next
    onChange(next)
  }
  /** Saves an undo step. Edits sharing a tag within a second (typing, a slider) count as one. */
  const checkpoint = (tag = '') => {
    const h = history.current
    const now = Date.now()
    if (tag && tag === h.tag && now - h.at < 1000) {
      h.at = now
      return
    }
    h.past.push(live.current)
    if (h.past.length > 80) h.past.shift()
    h.future = []
    h.tag = tag
    h.at = now
    redraw((n) => n + 1)
  }
  const travel = (from: FreeElement[][], to: FreeElement[][]) => {
    const state = from.pop()
    if (!state) return
    to.push(live.current)
    history.current.tag = ''
    if (!state.some((e) => e.id === selected)) setSelected(null)
    commit(state)
  }
  const undo = () => travel(history.current.past, history.current.future)
  const redo = () => travel(history.current.future, history.current.past)

  const patch = (id: string, change: Partial<FreeElement>) =>
    commit(live.current.map((e) => (e.id === id ? ({ ...e, ...change } as FreeElement) : e)))
  const add = (element: FreeElement) => {
    checkpoint()
    commit([...live.current, element])
    setSelected(element.id)
  }
  const pickTool = (next: Tool) => {
    setTool(next)
    setError('')
    if (next === 'image') filePicker.current?.click()
  }

  const current = elements.find((e) => e.id === selected)
  /** A property edit from the side panel; text boxes grow and shrink with their content. */
  const edit = (change: Partial<FreeElement>, tag: string) => {
    if (!current) return
    checkpoint(`${current.id}:${tag}`)
    const next = { ...current, ...change } as FreeElement
    patch(current.id, next.type === 'text' ? { ...change, h: textHeight(next) } : change)
  }
  const act = (action: 'up' | 'down' | 'copy' | 'delete') => {
    const at = live.current.findIndex((e) => e.id === selected)
    if (at < 0) return
    checkpoint()
    const next = [...live.current]
    const element = next[at]!
    if (action === 'delete') {
      next.splice(at, 1)
      setSelected(null)
    } else if (action === 'copy') {
      const copy = { ...element, id: newElementId(), x: element.x + 8, y: element.y + 8 }
      next.push(copy)
      setSelected(copy.id)
    } else {
      const to = action === 'up' ? at + 1 : at - 1
      if (to < 0 || to >= next.length) return
      ;[next[at], next[to]] = [next[to]!, next[at]!]
    }
    commit(next)
  }

  const grid = (v: number) => (snap ? Math.round(v / 4) * 4 : Math.round(v))
  const pointOf = (ev: PointerEvent): Point => {
    const box = canvas.current!.getBoundingClientRect()
    return {
      x: ((ev.clientX - box.left) / box.width) * W,
      y: ((ev.clientY - box.top) / box.height) * H,
    }
  }

  const onPointerDown = (ev: PointerEvent<HTMLDivElement>) => {
    if (ev.button !== 0) return
    const p = pointOf(ev)
    const handle = (ev.target as HTMLElement).dataset.handle as Handle | undefined
    ev.currentTarget.setPointerCapture(ev.pointerId)
    if (handle && current) {
      checkpoint()
      drag.current = { mode: 'resize', id: current.id, handle, start: p, from: current }
      return
    }
    if (tool === 'select') {
      const hit = [...live.current].reverse().find((e) => {
        const b = bounds(e)
        return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h
      })
      setSelected(hit?.id ?? null)
      if (hit) {
        checkpoint()
        drag.current = { mode: 'move', id: hit.id, start: p, x: hit.x, y: hit.y }
      }
      return
    }
    const id = newElementId()
    const x = grid(p.x)
    const y = grid(p.y)
    const color = ink.current
    if (tool === 'image') {
      filePicker.current?.click()
    } else if (tool === 'text') {
      const element: FreeElement = {
        id,
        type: 'text',
        x,
        y,
        w: 160,
        h: 0,
        text: '在右侧修改文字',
        size: 18,
        bold: false,
        font: 'sans',
        align: 'left',
        color,
      }
      add({ ...element, h: textHeight(element) })
      setTool('select')
    } else if (tool === 'qr') {
      add({ id, type: 'qr', x, y, w: 88, h: 88, url: 'https://example.com', color: 'black' })
      setTool('select')
    } else if (tool === 'path') {
      add({
        id,
        type: 'path',
        x: 0,
        y: 0,
        w: W,
        h: H,
        points: [[p.x / W, p.y / H]],
        color,
        strokeWidth: 3,
      })
      drag.current = { mode: 'draw', id, trail: [p] }
    } else if (tool === 'line') {
      add({ id, type: 'line', x, y, w: 0, h: 0, color, strokeWidth: 2 })
      drag.current = { mode: 'create', id, start: { x, y } }
    } else {
      add({
        id,
        type: tool,
        x,
        y,
        w: 0,
        h: 0,
        fill: color,
        shade: 100,
        stroke: 'none',
        strokeWidth: 0,
      })
      drag.current = { mode: 'create', id, start: { x, y } }
    }
  }

  const onPointerMove = (ev: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d) return
    const p = pointOf(ev)
    if (d.mode === 'move') {
      patch(d.id, { x: grid(d.x + p.x - d.start.x), y: grid(d.y + p.y - d.start.y) })
    } else if (d.mode === 'draw') {
      d.trail.push(p)
      patch(d.id, { points: d.trail.map((q) => [q.x / W, q.y / H]) })
    } else if (d.mode === 'create') {
      const element = live.current.find((e) => e.id === d.id)
      const x = grid(p.x)
      const y = grid(p.y)
      if (element?.type === 'line') patch(d.id, { w: x - d.start.x, h: y - d.start.y })
      else
        patch(d.id, {
          x: Math.min(d.start.x, x),
          y: Math.min(d.start.y, y),
          w: Math.abs(x - d.start.x),
          h: Math.abs(y - d.start.y),
        })
    } else {
      const { from, handle } = d
      const dx = grid(p.x - d.start.x)
      const dy = grid(p.y - d.start.y)
      const west = handle[1] === 'w'
      const north = handle[0] === 'n'
      if (from.type === 'line') {
        patch(d.id, {
          x: west ? from.x + dx : from.x,
          w: west ? from.w - dx : from.w + dx,
          y: north ? from.y + dy : from.y,
          h: north ? from.h - dy : from.h + dy,
        })
        return
      }
      const w = Math.max(8, west ? from.w - dx : from.w + dx)
      let h = Math.max(8, north ? from.h - dy : from.h + dy)
      // Pictures and QR codes keep their proportions; text takes the height its lines need.
      if (from.type === 'image') h = Math.max(1, Math.round((w * from.h) / from.w))
      if (from.type === 'qr') h = w
      if (from.type === 'text') h = textHeight({ ...from, w })
      patch(d.id, {
        x: west ? from.x + from.w - w : from.x,
        y: north && from.type !== 'text' ? from.y + from.h - h : from.y,
        w,
        h,
      })
    }
  }

  const onPointerUp = () => {
    const d = drag.current
    drag.current = null
    if (!d) return
    const element = live.current.find((e) => e.id === d.id)
    if (d.mode === 'create' && element) {
      // A plain click, with no drag, still leaves a shape of a useful size.
      if (Math.abs(element.w) < 4 && Math.abs(element.h) < 4)
        patch(d.id, element.type === 'line' ? { w: 80, h: 0 } : { w: 96, h: 64 })
      setTool('select')
    }
    if (d.mode === 'draw') {
      const xs = d.trail.map((q) => q.x)
      const ys = d.trail.map((q) => q.y)
      const x = Math.min(...xs)
      const y = Math.min(...ys)
      const w = Math.max(4, Math.max(...xs) - x)
      const h = Math.max(4, Math.max(...ys) - y)
      patch(d.id, { x, y, w, h, points: d.trail.map((q) => [(q.x - x) / w, (q.y - y) / h]) })
    }
  }

  const onKeyDown = (ev: KeyboardEvent<HTMLDivElement>) => {
    const mod = ev.ctrlKey || ev.metaKey
    const key = ev.key.toLowerCase()
    if (mod && key === 'z') {
      ev.preventDefault()
      if (ev.shiftKey) redo()
      else undo()
    } else if (mod && key === 'y') {
      ev.preventDefault()
      redo()
    } else if (!current) {
      return
    } else if (key === 'delete' || key === 'backspace') {
      ev.preventDefault()
      act('delete')
    } else if (mod && key === 'd') {
      ev.preventDefault()
      act('copy')
    } else if (key.startsWith('arrow')) {
      ev.preventDefault()
      const step = ev.shiftKey ? 8 : 1
      checkpoint(`${current.id}:nudge`)
      patch(current.id, {
        x: current.x + (key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0),
        y: current.y + (key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0),
      })
    }
  }

  const onPickFile = async (ev: ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0]
    ev.target.value = ''
    setTool('select')
    if (!file) return
    if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
      setError('仅支持 PNG、JPEG 或 WebP 图片')
      return
    }
    try {
      const picture = await readPicture(file)
      const scale = Math.min(1, W / picture.width, H / picture.height)
      const w = Math.round(picture.width * scale)
      const h = Math.round(picture.height * scale)
      add({
        id: newElementId(),
        type: 'image',
        x: Math.round((W - w) / 2),
        y: Math.round((H - h) / 2),
        w,
        h,
        src: picture.src,
        mode: 'dither',
        brightness: 0,
        keepRed: true,
      })
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }

  const number = (
    label: string,
    key: 'x' | 'y' | 'w' | 'h' | 'size' | 'strokeWidth',
    min: number,
    max: number,
  ) => (
    <label className="mini-field">
      <span>{label}</span>
      <input
        type="number"
        min={min}
        max={max}
        value={Math.round((current as unknown as Record<string, number>)[key] ?? 0)}
        onChange={(e) => {
          const value = Math.min(max, Math.max(min, Number(e.target.value) || 0))
          edit({ [key]: value } as Partial<FreeElement>, key)
        }}
      />
    </label>
  )

  const box = current && tool === 'select' ? bounds(current) : null
  const redBytes = packed?.red ? packed.red.hex.length / 2 : 0
  const qrTooSmall =
    current?.type === 'qr' && Math.min(current.w, current.h) < qrMinSize(current.url)
  const qrTooLong = current?.type === 'qr' && qrMinSize(current.url) === 0

  return (
    <div className="fc">
      <div className="fc-bar">
        <span className="meta">{TOOLS.find((t) => t.id === tool)?.hint}</span>
        <div className="fc-bar-actions">
          <select
            className="control"
            aria-label="从模板开始"
            value=""
            onChange={(e) => {
              if (!e.target.value) return
              checkpoint()
              setSelected(null)
              commit(templateElements(e.target.value))
            }}
          >
            <option value="">从模板开始…</option>
            {FREE_TEMPLATES.map((t) => (
              <option key={t.key} value={t.key}>
                {t.label}
              </option>
            ))}
          </select>
          <Button
            compact
            disabled={!history.current.past.length}
            onClick={undo}
            title="撤销 Ctrl+Z"
          >
            撤销
          </Button>
          <Button
            compact
            disabled={!history.current.future.length}
            onClick={redo}
            title="重做 Ctrl+Y"
          >
            重做
          </Button>
        </div>
      </div>

      <div className="fc-work">
        <div className="fc-tools" role="toolbar" aria-label="画布工具">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className="fc-tool"
              aria-pressed={tool === t.id}
              aria-label={t.label}
              title={t.label}
              onClick={() => pickTool(t.id)}
            >
              <svg viewBox="0 0 20 20" aria-hidden="true">
                {t.icon}
              </svg>
            </button>
          ))}
        </div>

        <div className="fc-stage-col">
          <div className="fc-stage" tabIndex={0} aria-label="画布，384×208" onKeyDown={onKeyDown}>
            <div
              className={snap ? 'fc-sheet has-grid' : 'fc-sheet'}
              data-tool={tool}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <canvas ref={canvas} width={W} height={H} />
              {packed?.red && packed.lostRed > 0 && (
                <div
                  className="fc-red-area"
                  style={{
                    left: `${(packed.red.x / W) * 100}%`,
                    top: `${(packed.red.y / H) * 100}%`,
                    width: `${(packed.red.w / W) * 100}%`,
                    height: `${(packed.red.h / H) * 100}%`,
                  }}
                />
              )}
              {box && (
                <div
                  className="fc-selection"
                  style={{
                    left: `${(box.x / W) * 100}%`,
                    top: `${(box.y / H) * 100}%`,
                    width: `${(box.w / W) * 100}%`,
                    height: `${(box.h / H) * 100}%`,
                  }}
                >
                  {(['nw', 'ne', 'sw', 'se'] as const).map((h) => (
                    <i key={h} data-handle={h} />
                  ))}
                </div>
              )}
            </div>
          </div>
          <div className="fc-status meta">
            <span>{`384×208 · ${elements.length} 个元素`}</span>
            <span>{`红色 ${redBytes} / ${AMBIENT_RED_MAX_BYTES} B`}</span>
            <label className="studio-check">
              <input type="checkbox" checked={snap} onChange={(e) => setSnap(e.target.checked)} />
              <span>网格与吸附</span>
            </label>
            <span>Delete 删除 · Ctrl+D 复制 · 方向键微调</span>
          </div>
          {packed && packed.lostRed > 0 && (
            <p className="meta studio-err">
              墨水屏的红色只能集中在一块区域里（虚线框，约占画面三成）。框外的红色已显示成黑色，把红色元素挪近一些即可。
            </p>
          )}
          {error && <p className="meta studio-err">{error}</p>}
        </div>

        <aside className="fc-side">
          <div className="fc-box">
            {!current ? (
              <p className="meta">
                用左边的工具在画面上添加文字、形状、手绘、图片或二维码。选中一个元素后，这里可以改它的颜色、大小和内容。
              </p>
            ) : (
              <>
                <strong>{ELEMENT_NAMES[current.type]}</strong>
                {current.type === 'text' && (
                  <>
                    <label className="mini-field">
                      <span>内容</span>
                      <textarea
                        value={current.text}
                        maxLength={400}
                        onChange={(e) => edit({ text: e.target.value }, 'text')}
                      />
                    </label>
                    <div className="studio-two">
                      {number('字号', 'size', 8, 160)}
                      <label className="mini-field">
                        <span>字体</span>
                        <select
                          value={current.font}
                          onChange={(e) => edit({ font: e.target.value as 'sans' }, 'font')}
                        >
                          <option value="sans">黑体</option>
                          <option value="serif">宋体</option>
                          <option value="mono">等宽</option>
                        </select>
                      </label>
                    </div>
                    <div className="studio-two">
                      <label className="mini-field">
                        <span>对齐</span>
                        <select
                          value={current.align}
                          onChange={(e) => edit({ align: e.target.value as 'left' }, 'align')}
                        >
                          <option value="left">左</option>
                          <option value="center">居中</option>
                          <option value="right">右</option>
                        </select>
                      </label>
                      <label className="mini-field">
                        <span>粗细</span>
                        <select
                          value={current.bold ? 'bold' : 'regular'}
                          onChange={(e) => edit({ bold: e.target.value === 'bold' }, 'bold')}
                        >
                          <option value="regular">常规</option>
                          <option value="bold">加粗</option>
                        </select>
                      </label>
                    </div>
                  </>
                )}
                {(current.type === 'text' || current.type === 'qr') && (
                  <InkPicker
                    label="颜色"
                    value={current.color}
                    onPick={(c) => {
                      if (current.type === 'text') ink.current = c as Ink
                      edit({ color: c as Ink }, 'color')
                    }}
                  />
                )}
                {(current.type === 'rect' || current.type === 'ellipse') && (
                  <>
                    <InkPicker
                      label="填充"
                      value={current.fill}
                      allowNone
                      onPick={(c) => {
                        if (c !== 'none') ink.current = c
                        edit({ fill: c }, 'fill')
                      }}
                    />
                    <label className="mini-field">
                      <span>填充浓度（点阵灰度）</span>
                      <select
                        value={current.shade}
                        onChange={(e) => edit({ shade: Number(e.target.value) }, 'shade')}
                      >
                        <option value={100}>实心</option>
                        <option value={75}>75%</option>
                        <option value={50}>50%</option>
                        <option value={25}>25%</option>
                      </select>
                    </label>
                    <InkPicker
                      label="描边"
                      value={current.stroke}
                      allowNone
                      onPick={(c) =>
                        edit(
                          { stroke: c, strokeWidth: c === 'none' ? 0 : current.strokeWidth || 2 },
                          'stroke',
                        )
                      }
                    />
                  </>
                )}
                {(current.type === 'line' || current.type === 'path') && (
                  <InkPicker
                    label="颜色"
                    value={current.color}
                    onPick={(c) => {
                      ink.current = c as Ink
                      edit({ color: c as Ink }, 'color')
                    }}
                  />
                )}
                {current.type !== 'text' &&
                  current.type !== 'image' &&
                  current.type !== 'qr' &&
                  number('线宽', 'strokeWidth', 0, 24)}
                {current.type === 'image' && (
                  <>
                    <label className="mini-field">
                      <span>转换方式</span>
                      <select
                        value={current.mode}
                        onChange={(e) => edit({ mode: e.target.value as 'dither' }, 'mode')}
                      >
                        <option value="dither">点阵（照片、画作）</option>
                        <option value="line">黑白分明（logo、线稿）</option>
                      </select>
                    </label>
                    <label className="mini-field">
                      <span>{`亮度（${current.brightness}）`}</span>
                      <input
                        type="range"
                        min={-40}
                        max={40}
                        step={2}
                        value={current.brightness}
                        onChange={(e) => edit({ brightness: Number(e.target.value) }, 'brightness')}
                      />
                    </label>
                    <label className="studio-check">
                      <input
                        type="checkbox"
                        checked={current.keepRed}
                        onChange={(e) => edit({ keepRed: e.target.checked }, 'keepRed')}
                      />
                      <span>保留图里的红色</span>
                    </label>
                  </>
                )}
                {current.type === 'qr' && (
                  <label className="mini-field">
                    <span>网址或文字</span>
                    <input
                      value={current.url}
                      maxLength={300}
                      onChange={(e) => edit({ url: e.target.value }, 'url')}
                    />
                    {qrTooLong && (
                      <span className="meta studio-err">内容太长，生成不了二维码。</span>
                    )}
                    {qrTooSmall && !qrTooLong && (
                      <span className="meta studio-err">
                        二维码太小，可能扫不出来，请拉大一些。
                      </span>
                    )}
                  </label>
                )}
                <div className="fc-four">
                  {number('X', 'x', -W, W)}
                  {number('Y', 'y', -H, H)}
                  {number('宽', 'w', current.type === 'line' ? -W : 1, W * 2)}
                  {current.type !== 'text' &&
                    number('高', 'h', current.type === 'line' ? -H : 1, H * 2)}
                </div>
                <div className="fc-actions">
                  <Button compact onClick={() => act('up')}>
                    上移一层
                  </Button>
                  <Button compact onClick={() => act('down')}>
                    下移一层
                  </Button>
                  <Button compact onClick={() => act('copy')}>
                    复制
                  </Button>
                  <Button compact onClick={() => act('delete')}>
                    删除
                  </Button>
                </div>
              </>
            )}
          </div>
          <div className="fc-box">
            <strong>图层</strong>
            {elements.length === 0 ? (
              <p className="meta">还没有元素。</p>
            ) : (
              <div className="fc-layers">
                {[...elements].reverse().map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    className="fc-layer"
                    aria-pressed={e.id === selected}
                    onClick={() => {
                      setTool('select')
                      setSelected(e.id)
                    }}
                  >
                    <span>{ELEMENT_NAMES[e.type]}</span>
                    <span className="meta">{layerLabel(e)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </aside>
      </div>
      <input
        ref={filePicker}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        hidden
        onChange={onPickFile}
      />
    </div>
  )
}
