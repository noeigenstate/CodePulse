import { AMBIENT_RED_MAX_BYTES } from '@codepulse/shared'
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { EpdPreview } from '../EpdPreview'
import { Button, State } from '../ui'
import {
  convertImageElementToBwr,
  renderPosterToBwr,
  type ImageConvertOptions,
  type PosterAccent,
  type PosterAlign,
  type PosterFrame,
} from './bwr-canvas'
import { cardKindLabel, switchCardMode, type CardModeLoss, type CardModeState } from './card-mode'
import {
  CARD_TEMPLATES,
  createCardDraft,
  previewCardFromDraft,
  type VisualCardDraft,
  type VisualCardKind,
} from './card-templates'
import { FreeCanvas } from './FreeCanvas'
import type { PackedCanvas } from './free-canvas'
import { canvasText } from './free-elements'

const MAX_CARDS = 60
/** The preview's natural size, and how far it may grow on a wide page. */
const EPD_W = 400
const EPD_H = 300
const MAX_SCREEN_ZOOM = 2.2
/** A short window never shrinks the preview below the panel's real size; the page scrolls instead.
    Only a column narrower than 400 scales it down, to its width. */
const MIN_SCREEN_ZOOM = 1
/** Room left between the preview screen's bottom edge and the sticky bottom bar. */
const SCREEN_BAR_GAP = 8
/** The card list's padding, which holds the focus ring (`.studio-deck-list` in styles.css). */
const DECK_RING = 3

function CountLabel({ label, value, max }: { label: string; value: string; max: number }) {
  const count = Array.from(value).length
  return (
    <span className="count-label">
      <span>{label}</span>
      <span className={count > max ? 'meta studio-err' : 'meta'}>{`${count} / ${max}`}</span>
    </span>
  )
}

export function CardStudio({
  drafts,
  onDraftsChange,
  mode,
  onModeSwitch,
  rawJson,
  onRawJsonChange,
  modeSlot,
}: {
  drafts: VisualCardDraft[]
  onDraftsChange: (next: VisualCardDraft[]) => void
  mode: 'visual' | 'json'
  /** Applies a switch between the form and raw JSON as one change. */
  onModeSwitch: (change: Partial<CardModeState>) => void
  rawJson: string
  onRawJsonChange: (next: string) => void
  /** Where the 可视化/JSON switch goes: the page's section title row, to save a row. */
  modeSlot?: HTMLElement | null
}) {
  const [activeIdx, setActiveIdx] = useState(0)
  const [canvasOpen, setCanvasOpen] = useState(false)
  const [lostRed, setLostRed] = useState(false)
  const [screenZoom, setScreenZoom] = useState(1)
  const screen = useRef<HTMLDivElement>(null)
  const [modeError, setModeError] = useState('')
  /** Edited cards that would lose their editor state; the switch waits for the user's answer. */
  const [pendingLoss, setPendingLoss] = useState<CardModeLoss[] | null>(null)
  const lossBox = useRef<HTMLDivElement>(null)
  const jsonBox = useRef<HTMLTextAreaElement>(null)
  const visualTab = useRef<HTMLButtonElement>(null)
  const [imageError, setImageError] = useState('')
  const [imgOpts, setImgOpts] = useState<ImageConvertOptions>({
    fit: 'contain',
    red: true,
    invert: false,
    brightness: 0,
    contrast: 0,
  })
  const loadedImages = useRef<Map<string, HTMLImageElement>>(new Map())
  const imageLoadSeq = useRef<Map<string, number>>(new Map())
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const onDraftsChangeRef = useRef(onDraftsChange)
  onDraftsChangeRef.current = onDraftsChange
  const imgOptsRef = useRef(imgOpts)
  imgOptsRef.current = imgOpts
  const deckList = useRef<HTMLDivElement>(null)
  /** Set when an arranging button is about to turn disabled under the keyboard's focus. */
  const focusRow = useRef(false)

  const safeIdx = Math.min(activeIdx, Math.max(0, drafts.length - 1))

  // The selected card stays in view inside the list (added, copied, moved, picked). Only the list
  // scrolls: scrollIntoView would also move the page. A button that just turned disabled hands
  // the focus to the selected card's row, so it does not fall to <body>.
  useEffect(() => {
    const list = deckList.current
    const row = list?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!list || !row) return
    const box = list.getBoundingClientRect()
    const r = row.getBoundingClientRect()
    // The list's 3px padding is the focus ring's room; keep it in view with the row.
    const top = box.top + list.clientTop + DECK_RING
    const bottom = box.top + list.clientTop + list.clientHeight - DECK_RING
    const left = box.left + list.clientLeft + DECK_RING
    const right = box.left + list.clientLeft + list.clientWidth - DECK_RING
    if (r.top < top) list.scrollTop -= top - r.top
    else if (r.bottom > bottom) list.scrollTop += r.bottom - bottom
    if (r.left < left) list.scrollLeft -= left - r.left
    else if (r.right > right) list.scrollLeft += r.right - right
    if (focusRow.current) {
      focusRow.current = false
      row.focus({ preventScroll: true })
    }
  }, [safeIdx, drafts.length, mode])
  /** Called before an action that leaves its own button (or the add box) disabled. */
  const keepFocus = (willDisable: boolean) => {
    if (willDisable && deckList.current?.parentElement?.contains(document.activeElement))
      focusRow.current = true
  }
  const current = drafts[safeIdx] ?? createCardDraft('text', 0)

  const emitDrafts = (next: VisualCardDraft[]) => {
    draftsRef.current = next
    onDraftsChangeRef.current(next)
  }

  const updateCurrent = (patch: Partial<VisualCardDraft>) => {
    const targetId = current.id
    emitDrafts(
      draftsRef.current.map((d, i) =>
        d.id === targetId || (targetId === '' && i === safeIdx) ? { ...d, ...patch } : d,
      ),
    )
  }

  // Keep poster bitmaps freshly rendered whenever poster fields change.
  const posterKey = current.kind === 'poster' ? JSON.stringify(current.poster) : ''
  useEffect(() => {
    if (current.kind !== 'poster') return
    try {
      const packed = renderPosterToBwr(current.poster)
      if (
        packed.imageHex !== current.imageHex ||
        JSON.stringify(packed.red) !== JSON.stringify(current.red)
      ) {
        updateCurrent({
          imageHex: packed.imageHex,
          red: packed.red,
          text:
            current.poster.headline.trim() && current.poster.body.trim()
              ? `${current.poster.headline.trim()}：${current.poster.body.trim()}`
              : current.poster.headline.trim() || current.poster.body.trim() || current.source,
        })
      }
    } catch {
      // Canvas unavailable in headless environments; ignore.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.kind, posterKey, safeIdx])

  // The canvas packs its own bitmap; only a real change is written back, or this would loop.
  const onCanvasPacked = ({ imageHex, red, lostRed: lost }: PackedCanvas) => {
    if (current.kind !== 'canvas') return
    setLostRed(lost > 0)
    const text = canvasText(current.canvas) || current.source
    if (
      imageHex !== current.imageHex ||
      text !== current.text ||
      JSON.stringify(red) !== JSON.stringify(current.red)
    )
      updateCurrent({ imageHex, red, text })
  }

  const switchMode = (target: 'visual' | 'json', acceptLoss = false) => {
    const { change, error, losses } = switchCardMode(
      { cards: drafts, cardMode: mode, rawCardsJson: rawJson },
      target,
      { acceptLoss },
    )
    setModeError(error)
    setPendingLoss(losses ?? null)
    if (!change) return
    // One update, so the JSON text (or the parsed cards) and the mode land together.
    onModeSwitch(change)
    if (target === 'visual') setActiveIdx(0)
  }

  // The question takes the focus, on its safe answer; answering returns it where it makes sense.
  useEffect(() => {
    if (pendingLoss) lossBox.current?.querySelector<HTMLButtonElement>('[data-safe]')?.focus()
  }, [pendingLoss])
  const keepJson = () => {
    setPendingLoss(null)
    jsonBox.current?.focus()
  }
  const acceptLoss = () => {
    switchMode('visual', true)
    visualTab.current?.focus()
  }

  const addCard = (kind: VisualCardKind) => {
    const latest = draftsRef.current
    if (latest.length >= MAX_CARDS) return
    const next = [...latest, createCardDraft(kind, latest.length)]
    keepFocus(next.length >= MAX_CARDS)
    emitDrafts(next)
    setActiveIdx(next.length - 1)
    setImageError('')
  }

  const duplicateCurrent = () => {
    const latest = draftsRef.current
    if (latest.length >= MAX_CARDS) return
    const idx = Math.min(activeIdx, Math.max(0, latest.length - 1))
    const base = latest[idx] ?? current
    const copy: VisualCardDraft = {
      ...structuredClone(base),
      id: `card-${String(latest.length + 1).padStart(3, '0')}`,
    }
    const next = [...latest.slice(0, idx + 1), copy, ...latest.slice(idx + 1)]
    keepFocus(next.length >= MAX_CARDS)
    emitDrafts(next)
    setActiveIdx(idx + 1)
  }

  const removeCurrent = () => {
    const latest = draftsRef.current
    if (latest.length <= 1) return
    const idx = Math.min(activeIdx, Math.max(0, latest.length - 1))
    const next = latest.filter((_, i) => i !== idx)
    keepFocus(next.length <= 1)
    emitDrafts(next)
    setActiveIdx(Math.max(0, idx - 1))
  }

  const moveCurrent = (delta: -1 | 1) => {
    const latest = draftsRef.current
    const idx = Math.min(activeIdx, Math.max(0, latest.length - 1))
    const target = idx + delta
    if (target < 0 || target >= latest.length) return
    const next = [...latest]
    ;[next[idx], next[target]] = [next[target]!, next[idx]!]
    keepFocus(target === 0 || target === next.length - 1)
    emitDrafts(next)
    setActiveIdx(target)
  }

  const reconvertLoadedImage = (nextOpts: ImageConvertOptions) => {
    setImgOpts(nextOpts)
    const img = loadedImages.current.get(current.id)
    if (!img) return
    try {
      const packed = convertImageElementToBwr(img, nextOpts)
      updateCurrent({ imageHex: packed.imageHex, red: packed.red })
      setImageError('')
    } catch (e) {
      setImageError((e as Error).message)
    }
  }

  const onPickImage = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
      setImageError('仅支持 PNG、JPEG 或 WebP 图片')
      return
    }
    const targetId = current.id
    const seq = (imageLoadSeq.current.get(targetId) ?? 0) + 1
    imageLoadSeq.current.set(targetId, seq)
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      if (imageLoadSeq.current.get(targetId) !== seq) return
      const latest = draftsRef.current
      const targetDraft = latest.find((d) => d.id === targetId)
      if (!targetDraft) return
      loadedImages.current.set(targetId, img)
      try {
        const packed = convertImageElementToBwr(img, imgOptsRef.current)
        emitDrafts(
          latest.map((d) =>
            d.id === targetId
              ? {
                  ...d,
                  imageHex: packed.imageHex,
                  red: packed.red,
                  text: d.text.trim() || file.name.replace(/\.[^.]+$/, ''),
                }
              : d,
          ),
        )
        setImageError('')
      } catch (err) {
        setImageError((err as Error).message)
      }
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      setImageError('无法解码该图片，请换一张 PNG / JPEG / WebP')
    }
    img.src = url
  }

  // The 400×300 preview is laid out at its real size and zoomed to fill its column. It grows only
  // while the screen stays above the sticky bottom bar, and never shrinks below 1× for the window's
  // height (「编辑画布」sits in its title row, so nothing below the screen needs the first view).
  useEffect(() => {
    const el = screen.current
    if (!el) return
    const fit = () => {
      if (!el.clientWidth) return
      const byWidth = el.clientWidth / EPD_W
      // Measured with the page scrolled to the top, whatever the current scroll is.
      const top = el.getBoundingClientRect().top + window.scrollY
      const bar = el.closest('.store')?.querySelector<HTMLElement>('.dev-bar')?.offsetHeight ?? 0
      // Only the screen itself has to clear the bar; the summary under it may fall below the fold.
      const byHeight = (window.innerHeight - top - bar - SCREEN_BAR_GAP) / EPD_H
      const next =
        // Rounded down, so a narrow column is never overflowed by a pixel.
        Math.floor(Math.min(MAX_SCREEN_ZOOM, byWidth, Math.max(MIN_SCREEN_ZOOM, byHeight)) * 100) /
        100
      setScreenZoom((z) => (Math.abs(z - next) < 0.01 ? z : next))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    // Content above the preview (a notice, an error) moves it down; the window sets the room.
    const page = el.closest('.store')
    if (page) observer.observe(page)
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', fit)
    }
  }, [mode])

  const { preview, valid, reason } = previewCardFromDraft(current)
  const redBytes = current.red ? Math.round(current.red.hex.length / 2) : 0
  const isCanvas = current.kind === 'canvas'
  const openCanvas = () => setCanvasOpen(true)
  const caption = current.imageHex
    ? `位图 384×208${current.red ? ` · 红区 ${redBytes.toLocaleString()} / ${AMBIENT_RED_MAX_BYTES.toLocaleString()} B` : ' · 纯黑白快刷'}`
    : '修改卡片内容会实时同步到这块 400×300 墨水屏预览。'

  const modeTabs = (
    <div className="seg" role="tablist" aria-label="卡片编辑模式">
      <button
        ref={visualTab}
        type="button"
        role="tab"
        aria-selected={mode === 'visual'}
        onClick={() => switchMode('visual')}
      >
        可视化
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={mode === 'json'}
        onClick={() => switchMode('json')}
      >
        JSON
      </button>
    </div>
  )

  return (
    <div className="studio-section">
      {modeSlot ? (
        createPortal(modeTabs, modeSlot)
      ) : (
        <div className="studio-section-head">{modeTabs}</div>
      )}
      {modeError && <p className="meta studio-err">{modeError}</p>}
      {pendingLoss && (
        <div
          ref={lossBox}
          className="studio-loss"
          role="alertdialog"
          aria-labelledby="studio-loss-title"
          aria-describedby="studio-loss-list"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            e.preventDefault()
            keepJson()
          }}
        >
          <strong id="studio-loss-title">切回可视化会丢掉这些卡片的编辑内容</strong>
          <ul id="studio-loss-list">
            {pendingLoss.map((loss) => (
              <li key={loss.index}>
                {`第 ${loss.index + 1} 张「${loss.label}」在 JSON 里改过，会按 JSON 变成「${cardKindLabel(loss.to)}」卡，`}
                {loss.from === 'canvas'
                  ? '画布图层不能再编辑。'
                  : loss.from === 'poster'
                    ? '海报的版式和文字不能再编辑。'
                    : '图片和它的转换设置会丢掉。'}
              </li>
            ))}
          </ul>
          <p className="meta">没改过的卡片保持原样。</p>
          <div className="studio-loss-actions">
            <Button compact primary data-safe onClick={keepJson}>
              留在 JSON 继续改
            </Button>
            <Button compact onClick={acceptLoss}>
              仍然切回可视化
            </Button>
          </div>
        </div>
      )}

      {mode === 'json' ? (
        <div className="field">
          <label htmlFor="raw-cards-json">卡片数组 JSON（1–60 张）</label>
          <textarea
            ref={jsonBox}
            id="raw-cards-json"
            className="studio-json"
            value={rawJson}
            onChange={(e) => {
              // The question was about the text as it was; an edit makes it stale.
              setPendingLoss(null)
              onRawJsonChange(e.target.value)
            }}
          />
        </div>
      ) : (
        <>
          <div className="studio-cards">
            <div className="studio-deck">
              <div ref={deckList} className="studio-deck-list" role="group" aria-label="卡片列表">
                {drafts.map((d, i) => (
                  <button
                    key={`${d.id}-${i}`}
                    type="button"
                    className="studio-card-row"
                    aria-pressed={i === safeIdx}
                    onClick={() => {
                      setActiveIdx(i)
                      setImageError('')
                    }}
                  >
                    <span className="meta num">{i + 1}</span>
                    <span>{d.source.trim() || d.id}</span>
                  </button>
                ))}
              </div>
              {/* Which card is being edited; beside the list when it runs sideways. */}
              <span className="meta num studio-deck-count">
                {`第 ${safeIdx + 1} 张 / 共 ${drafts.length} 张`}
              </span>
              {/* What can be added, and done to the selected card, under the list. */}
              <div className="studio-deck-tools">
                <select
                  className="studio-add"
                  aria-label={`添加卡片（共 ${drafts.length} 张，最多 ${MAX_CARDS} 张）`}
                  value=""
                  disabled={drafts.length >= MAX_CARDS}
                  onChange={(e) => {
                    if (e.target.value) addCard(e.target.value as VisualCardKind)
                  }}
                >
                  <option value="">+ 添加卡片…</option>
                  {CARD_TEMPLATES.map((tpl) => (
                    <option key={tpl.kind} value={tpl.kind}>
                      {`${tpl.label}：${tpl.hint}`}
                    </option>
                  ))}
                </select>
                <div
                  className="studio-deck-actions"
                  role="group"
                  aria-label={`第 ${safeIdx + 1} 张卡片，共 ${drafts.length} 张`}
                >
                  <Button compact disabled={safeIdx <= 0} onClick={() => moveCurrent(-1)}>
                    上移
                  </Button>
                  <Button
                    compact
                    disabled={safeIdx >= drafts.length - 1}
                    onClick={() => moveCurrent(1)}
                  >
                    下移
                  </Button>
                  <Button compact disabled={drafts.length >= MAX_CARDS} onClick={duplicateCurrent}>
                    复制
                  </Button>
                  <Button compact disabled={drafts.length <= 1} onClick={removeCurrent}>
                    删除
                  </Button>
                </div>
              </div>
            </div>
            <div className="studio-card">
              {/* The preview leads; on a narrow page it always sits above the form. */}
              <div className="studio-workspace">
                <section className="studio-preview" aria-label="墨水屏实时预览">
                  <div className="studio-preview-head">
                    <div className="studio-preview-title">
                      <strong>实时墨水屏预览</strong>
                      {isCanvas && (
                        <span className="meta studio-preview-hint">点击画面打开编辑器</span>
                      )}
                    </div>
                    <div className="studio-preview-state">
                      <State tone={valid ? 'ok' : 'bad'}>{valid ? '符合协议' : '待完善'}</State>
                      {isCanvas && (
                        <Button primary compact className="studio-edit-btn" onClick={openCanvas}>
                          <svg viewBox="0 0 20 20" aria-hidden="true">
                            <path d="M13.5 3.5l3 3L7 16H4v-3l9.5-9.5z" />
                          </svg>
                          编辑画布
                        </Button>
                      )}
                    </div>
                  </div>
                  <div
                    ref={screen}
                    className={isCanvas ? 'studio-screen is-clickable' : 'studio-screen'}
                    style={{ '--epd-zoom': screenZoom } as CSSProperties}
                    {...(isCanvas
                      ? {
                          role: 'button',
                          tabIndex: 0,
                          'aria-label': '打开自由画布编辑器',
                          title: '打开自由画布编辑器',
                          onClick: openCanvas,
                          onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
                            if (e.key !== 'Enter' && e.key !== ' ') return
                            e.preventDefault()
                            openCanvas()
                          },
                        }
                      : {})}
                  >
                    <EpdPreview
                      cards={[preview]}
                      error=""
                      label={current.source || current.id}
                      caption=""
                    />
                  </div>
                  {!valid && <p className="meta studio-err">{reason}</p>}
                  <div className="studio-preview-foot">
                    {isCanvas ? (
                      <div className="studio-summary meta">
                        <span>{`${current.canvas.length} 个元素`}</span>
                        <span className="studio-summary-dot" aria-hidden="true">
                          ·
                        </span>
                        <span className={lostRed ? 'studio-err' : undefined}>
                          {`红色 ${redBytes.toLocaleString()} / ${AMBIENT_RED_MAX_BYTES.toLocaleString()} B${lostRed ? '，部分转黑' : ''}`}
                        </span>
                        <span className="studio-summary-dot studio-hide-xs" aria-hidden="true">
                          ·
                        </span>
                        <span className="studio-hide-xs">
                          {current.red ? '位图 384×208 · 三色' : '位图 384×208 · 纯黑白'}
                        </span>
                      </div>
                    ) : (
                      <span className="studio-summary meta">{caption}</span>
                    )}
                  </div>
                </section>

                <aside className="studio-form-col" aria-label="卡片属性与内容">
                  <div className="studio-two">
                    <label className="mini-field">
                      <span>卡片样式</span>
                      <select
                        value={current.kind}
                        aria-describedby="studio-kind-hint"
                        onChange={(e) => {
                          const nextKind = e.target.value as VisualCardKind
                          updateCurrent({ kind: nextKind })
                          setImageError('')
                        }}
                      >
                        {CARD_TEMPLATES.map((tpl) => (
                          <option key={tpl.kind} value={tpl.kind} title={tpl.hint}>
                            {tpl.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    {/* The closed box only has room for the name; what the style holds is spelt out
                        across the whole column (under the style box when the pair stacks). */}
                    <span id="studio-kind-hint" className="meta studio-kind-hint">
                      {CARD_TEMPLATES.find((tpl) => tpl.kind === current.kind)?.hint}
                    </span>
                    <label className="mini-field">
                      <span title="内容变动时建议换一个新 ID">卡片 ID</span>
                      <input
                        value={current.id}
                        maxLength={64}
                        onChange={(e) => updateCurrent({ id: e.target.value })}
                        placeholder="card-001"
                      />
                    </label>
                  </div>

                  <label className="mini-field">
                    <CountLabel label="顶部标题行（source）" value={current.source} max={40} />
                    <input
                      value={current.source}
                      maxLength={40}
                      onChange={(e) => updateCurrent({ source: e.target.value })}
                      placeholder="例如：每日一词 / 架构笔记 / 桌边海报"
                    />
                  </label>

                  <div className="studio-form-sep" aria-hidden="true" />

                  {isCanvas && (
                    <div className="studio-canvas-note">
                      <strong>自由画布内容</strong>
                      <p>
                        画面以 384×208
                        三色位图输出。点击墨水屏预览或「编辑画布」打开编辑器，自由排版文字、形状、手绘、图片与二维码。
                      </p>
                    </div>
                  )}

                  {current.kind === 'text' && (
                    <label className="mini-field">
                      <CountLabel label="卡片正文（text）" value={current.text} max={400} />
                      <textarea
                        value={current.text}
                        maxLength={400}
                        onChange={(e) => updateCurrent({ text: e.target.value })}
                        placeholder="写一句适合摆在桌边墨水屏上的简短文字…"
                      />
                    </label>
                  )}

                  {current.kind === 'items' && (
                    <div className="studio-subpanel">
                      <div className="studio-section-head">
                        <span className="meta">{`清单项（${current.items.length} / 6）`}</span>
                        <Button
                          compact
                          disabled={current.items.length >= 6}
                          onClick={() =>
                            updateCurrent({
                              items: [...current.items, { title: '', meta: '', overdue: false }],
                            })
                          }
                        >
                          + 添加一行
                        </Button>
                      </div>
                      {current.items.map((item, idx) => (
                        <div key={idx} className="item-row">
                          <input
                            value={item.title}
                            maxLength={80}
                            placeholder={`第 ${idx + 1} 条内容`}
                            onChange={(e) =>
                              updateCurrent({
                                items: current.items.map((r, j) =>
                                  j === idx ? { ...r, title: e.target.value } : r,
                                ),
                              })
                            }
                          />
                          <input
                            className="item-meta"
                            value={item.meta}
                            maxLength={24}
                            placeholder="右侧备注"
                            onChange={(e) =>
                              updateCurrent({
                                items: current.items.map((r, j) =>
                                  j === idx ? { ...r, meta: e.target.value } : r,
                                ),
                              })
                            }
                          />
                          <label className="studio-check">
                            <input
                              type="checkbox"
                              checked={item.overdue}
                              onChange={(e) =>
                                updateCurrent({
                                  items: current.items.map((r, j) =>
                                    j === idx ? { ...r, overdue: e.target.checked } : r,
                                  ),
                                })
                              }
                            />
                            <span>标红</span>
                          </label>
                          <Button
                            compact
                            disabled={current.items.length <= 1}
                            onClick={() =>
                              updateCurrent({ items: current.items.filter((_, j) => j !== idx) })
                            }
                          >
                            删
                          </Button>
                        </div>
                      ))}
                      <label className="mini-field">
                        <CountLabel label="旧固件回退文字（text）" value={current.text} max={400} />
                        <input
                          value={current.text}
                          maxLength={400}
                          onChange={(e) => updateCurrent({ text: e.target.value })}
                        />
                      </label>
                    </div>
                  )}

                  {current.kind === 'concept' && (
                    <div className="studio-subpanel">
                      <div className="studio-two">
                        <label className="mini-field">
                          <CountLabel
                            label="学科（1–6 字）"
                            value={current.concept.subject}
                            max={6}
                          />
                          <input
                            value={current.concept.subject}
                            maxLength={6}
                            onChange={(e) =>
                              updateCurrent({
                                concept: { ...current.concept, subject: e.target.value },
                              })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <CountLabel
                            label="序号（最多 9 字）"
                            value={current.concept.position}
                            max={9}
                          />
                          <input
                            value={current.concept.position}
                            maxLength={9}
                            onChange={(e) =>
                              updateCurrent({
                                concept: { ...current.concept, position: e.target.value },
                              })
                            }
                          />
                        </label>
                      </div>
                      <div className="studio-two">
                        <label className="mini-field">
                          <CountLabel
                            label="核心词条（1–6 字）"
                            value={current.concept.term}
                            max={6}
                          />
                          <input
                            value={current.concept.term}
                            maxLength={6}
                            onChange={(e) =>
                              updateCurrent({
                                concept: { ...current.concept, term: e.target.value },
                              })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <CountLabel
                            label="英文副标（最多 24 字）"
                            value={current.concept.english}
                            max={24}
                          />
                          <input
                            value={current.concept.english}
                            maxLength={24}
                            onChange={(e) =>
                              updateCurrent({
                                concept: { ...current.concept, english: e.target.value },
                              })
                            }
                          />
                        </label>
                      </div>
                      <label className="mini-field">
                        <CountLabel
                          label="定义（1–44 字）"
                          value={current.concept.definition}
                          max={44}
                        />
                        <input
                          value={current.concept.definition}
                          maxLength={44}
                          onChange={(e) =>
                            updateCurrent({
                              concept: { ...current.concept, definition: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label className="mini-field">
                        <CountLabel
                          label="示例（最多 44 字）"
                          value={current.concept.example}
                          max={44}
                        />
                        <input
                          value={current.concept.example}
                          maxLength={44}
                          onChange={(e) =>
                            updateCurrent({
                              concept: { ...current.concept, example: e.target.value },
                            })
                          }
                        />
                      </label>
                      <label className="mini-field">
                        <CountLabel
                          label="红字思考题（最多 20 字）"
                          value={current.concept.question}
                          max={20}
                        />
                        <input
                          value={current.concept.question}
                          maxLength={20}
                          onChange={(e) =>
                            updateCurrent({
                              concept: { ...current.concept, question: e.target.value },
                            })
                          }
                        />
                      </label>
                    </div>
                  )}

                  {current.kind === 'prompt' && (
                    <div className="studio-subpanel">
                      <div className="studio-two">
                        <label className="mini-field">
                          <CountLabel
                            label="右上角标签（最多 6 字）"
                            value={current.prompt.tag}
                            max={6}
                          />
                          <input
                            value={current.prompt.tag}
                            maxLength={6}
                            onChange={(e) =>
                              updateCurrent({ prompt: { ...current.prompt, tag: e.target.value } })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <CountLabel
                            label="导语（最多 22 字）"
                            value={current.prompt.lead}
                            max={22}
                          />
                          <input
                            value={current.prompt.lead}
                            maxLength={22}
                            onChange={(e) =>
                              updateCurrent({ prompt: { ...current.prompt, lead: e.target.value } })
                            }
                          />
                        </label>
                      </div>
                      <div className="studio-two">
                        <label className="mini-field">
                          <CountLabel
                            label="大字主提问第 1 行（1–11 字）"
                            value={current.prompt.question[0] ?? ''}
                            max={11}
                          />
                          <input
                            value={current.prompt.question[0] ?? ''}
                            maxLength={11}
                            onChange={(e) => {
                              const second = current.prompt.question[1]
                              updateCurrent({
                                prompt: {
                                  ...current.prompt,
                                  question:
                                    second !== undefined
                                      ? [e.target.value, second]
                                      : [e.target.value],
                                },
                              })
                            }}
                          />
                        </label>
                        <label className="mini-field">
                          <CountLabel
                            label="大字主提问第 2 行（选填，最多 11 字）"
                            value={current.prompt.question[1] ?? ''}
                            max={11}
                          />
                          <input
                            value={current.prompt.question[1] ?? ''}
                            maxLength={11}
                            onChange={(e) => {
                              const v = e.target.value
                              updateCurrent({
                                prompt: {
                                  ...current.prompt,
                                  question: v
                                    ? [current.prompt.question[0], v]
                                    : [current.prompt.question[0]],
                                },
                              })
                            }}
                          />
                        </label>
                      </div>
                      <label className="mini-field">
                        <CountLabel
                          label="底部追问（最多 23 字）"
                          value={current.prompt.follow}
                          max={23}
                        />
                        <input
                          value={current.prompt.follow}
                          maxLength={23}
                          onChange={(e) =>
                            updateCurrent({ prompt: { ...current.prompt, follow: e.target.value } })
                          }
                        />
                      </label>
                    </div>
                  )}

                  {current.kind === 'news' && (
                    <div className="studio-subpanel">
                      <div className="studio-section-head">
                        <span className="meta">{`资讯头条（${current.news.headlines.length} / 4）`}</span>
                        <Button
                          compact
                          disabled={current.news.headlines.length >= 4}
                          onClick={() =>
                            updateCurrent({
                              news: {
                                headlines: [...current.news.headlines, { title: '', source: '' }],
                              },
                            })
                          }
                        >
                          + 添加头条
                        </Button>
                      </div>
                      {current.news.headlines.map((h, idx) => (
                        <div key={idx} className="item-row">
                          <input
                            value={h.title}
                            maxLength={28}
                            placeholder={`头条 ${idx + 1}（最多 28 字）`}
                            onChange={(e) =>
                              updateCurrent({
                                news: {
                                  headlines: current.news.headlines.map((row, j) =>
                                    j === idx ? { ...row, title: e.target.value } : row,
                                  ),
                                },
                              })
                            }
                          />
                          <input
                            className="item-meta"
                            value={h.source}
                            maxLength={8}
                            placeholder="来源(≤8字)"
                            onChange={(e) =>
                              updateCurrent({
                                news: {
                                  headlines: current.news.headlines.map((row, j) =>
                                    j === idx ? { ...row, source: e.target.value } : row,
                                  ),
                                },
                              })
                            }
                          />
                          <Button
                            compact
                            disabled={current.news.headlines.length <= 1}
                            onClick={() =>
                              updateCurrent({
                                news: {
                                  headlines: current.news.headlines.filter((_, j) => j !== idx),
                                },
                              })
                            }
                          >
                            删
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                  {current.kind === 'poster' && (
                    <div className="studio-subpanel">
                      <div className="studio-three">
                        <label className="mini-field">
                          <span>版式边框</span>
                          <select
                            value={current.poster.frame}
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, frame: e.target.value as PosterFrame },
                              })
                            }
                          >
                            <option value="editorial">杂志双线</option>
                            <option value="ticket">复古票据</option>
                            <option value="grid">点阵方格</option>
                            <option value="clean">极简留白</option>
                          </select>
                        </label>
                        <label className="mini-field">
                          <span>强调色</span>
                          <select
                            value={current.poster.accent}
                            onChange={(e) =>
                              updateCurrent({
                                poster: {
                                  ...current.poster,
                                  accent: e.target.value as PosterAccent,
                                },
                              })
                            }
                          >
                            <option value="red">黑白红三色</option>
                            <option value="black">纯黑白（快刷）</option>
                          </select>
                        </label>
                        <label className="mini-field">
                          <span>对齐</span>
                          <select
                            value={current.poster.align}
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, align: e.target.value as PosterAlign },
                              })
                            }
                          >
                            <option value="left">左对齐</option>
                            <option value="center">居中</option>
                          </select>
                        </label>
                      </div>
                      <div className="studio-two">
                        <label className="mini-field">
                          <span>角标徽章</span>
                          <input
                            value={current.poster.kicker}
                            maxLength={24}
                            placeholder="TODAY · FOCUS"
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, kicker: e.target.value },
                              })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <span>主标题</span>
                          <input
                            value={current.poster.headline}
                            maxLength={28}
                            placeholder="少即是多"
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, headline: e.target.value },
                              })
                            }
                          />
                        </label>
                      </div>
                      <label className="mini-field">
                        <span>海报正文</span>
                        <textarea
                          value={current.poster.body}
                          maxLength={140}
                          onChange={(e) =>
                            updateCurrent({ poster: { ...current.poster, body: e.target.value } })
                          }
                        />
                      </label>
                      <div className="studio-two">
                        <label className="mini-field">
                          <span>左下落款</span>
                          <input
                            value={current.poster.footerLeft}
                            maxLength={28}
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, footerLeft: e.target.value },
                              })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <span>右下印章</span>
                          <input
                            value={current.poster.footerRight}
                            maxLength={16}
                            onChange={(e) =>
                              updateCurrent({
                                poster: { ...current.poster, footerRight: e.target.value },
                              })
                            }
                          />
                        </label>
                      </div>
                    </div>
                  )}

                  {current.kind === 'image' && (
                    <div className="studio-subpanel">
                      <div className="studio-upload-bar">
                        <label className="btn compact">
                          选择图片（PNG / JPG / WebP）
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp"
                            hidden
                            onChange={onPickImage}
                          />
                        </label>
                        <span className="meta">自动缩放至 384×208 并执行 Atkinson 误差扩散</span>
                      </div>
                      {imageError && <p className="meta studio-err">{imageError}</p>}
                      <div className="studio-two">
                        <label className="mini-field">
                          <span>画面适配</span>
                          <select
                            value={imgOpts.fit ?? 'contain'}
                            onChange={(e) =>
                              reconvertLoadedImage({
                                ...imgOpts,
                                fit: e.target.value as 'contain' | 'cover',
                              })
                            }
                          >
                            <option value="contain">完整包含（白底留边）</option>
                            <option value="cover">裁切铺满（无留边）</option>
                          </select>
                        </label>
                        <div className="studio-checks">
                          <label className="studio-check">
                            <input
                              type="checkbox"
                              checked={Boolean(imgOpts.red)}
                              onChange={(e) =>
                                reconvertLoadedImage({ ...imgOpts, red: e.target.checked })
                              }
                            />
                            <span>提取三色红墨</span>
                          </label>
                          <label className="studio-check">
                            <input
                              type="checkbox"
                              checked={Boolean(imgOpts.invert)}
                              onChange={(e) =>
                                reconvertLoadedImage({ ...imgOpts, invert: e.target.checked })
                              }
                            />
                            <span>反色</span>
                          </label>
                        </div>
                      </div>
                      <div className="studio-two">
                        <label className="mini-field">
                          <span>{`亮度（${imgOpts.brightness ?? 0}）`}</span>
                          <input
                            type="range"
                            min={-40}
                            max={40}
                            step={2}
                            value={imgOpts.brightness ?? 0}
                            onChange={(e) =>
                              reconvertLoadedImage({
                                ...imgOpts,
                                brightness: Number(e.target.value),
                              })
                            }
                          />
                        </label>
                        <label className="mini-field">
                          <span>{`对比度（${imgOpts.contrast ?? 0}）`}</span>
                          <input
                            type="range"
                            min={-40}
                            max={40}
                            step={2}
                            value={imgOpts.contrast ?? 0}
                            onChange={(e) =>
                              reconvertLoadedImage({ ...imgOpts, contrast: Number(e.target.value) })
                            }
                          />
                        </label>
                      </div>
                      <label className="mini-field">
                        <CountLabel label="旧固件回退描述（text）" value={current.text} max={400} />
                        <input
                          value={current.text}
                          maxLength={400}
                          onChange={(e) => updateCurrent({ text: e.target.value })}
                        />
                      </label>
                    </div>
                  )}
                </aside>
              </div>
            </div>
          </div>
          {isCanvas && (
            <FreeCanvas
              key={`${safeIdx}:${current.id}`}
              elements={current.canvas}
              onChange={(canvas) => updateCurrent({ canvas })}
              onPacked={onCanvasPacked}
              open={canvasOpen}
              onClose={() => setCanvasOpen(false)}
              cardLabel={[current.source.trim(), current.id].filter(Boolean).join(' · ')}
            />
          )}
        </>
      )}
    </div>
  )
}
