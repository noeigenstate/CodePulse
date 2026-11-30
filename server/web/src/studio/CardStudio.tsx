import { AMBIENT_RED_MAX_BYTES } from '@codepulse/shared'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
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
import {
  CARD_TEMPLATES,
  createCardDraft,
  draftsFromJsonText,
  previewCardFromDraft,
  protocolCardFromDraft,
  type VisualCardDraft,
  type VisualCardKind,
} from './card-templates'
import { FreeCanvas } from './FreeCanvas'
import type { PackedCanvas } from './free-canvas'
import { canvasText } from './free-elements'

const MAX_CARDS = 60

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
  onModeChange,
  rawJson,
  onRawJsonChange,
}: {
  drafts: VisualCardDraft[]
  onDraftsChange: (next: VisualCardDraft[]) => void
  mode: 'visual' | 'json'
  onModeChange: (next: 'visual' | 'json') => void
  rawJson: string
  onRawJsonChange: (next: string) => void
}) {
  const [activeIdx, setActiveIdx] = useState(0)
  const [modeError, setModeError] = useState('')
  const [imageError, setImageError] = useState('')
  const [imgOpts, setImgOpts] = useState<ImageConvertOptions>({
    fit: 'contain',
    red: true,
    invert: false,
    brightness: 0,
    contrast: 0,
  })
  const loadedImages = useRef<Map<string, HTMLImageElement>>(new Map())

  const safeIdx = Math.min(activeIdx, Math.max(0, drafts.length - 1))
  const current = drafts[safeIdx] ?? createCardDraft('text', 0)

  const updateCurrent = (patch: Partial<VisualCardDraft>) => {
    onDraftsChange(drafts.map((d, i) => (i === safeIdx ? { ...d, ...patch } : d)))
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
  const onCanvasPacked = ({ imageHex, red }: PackedCanvas) => {
    if (current.kind !== 'canvas') return
    const text = canvasText(current.canvas) || current.source
    if (
      imageHex !== current.imageHex ||
      text !== current.text ||
      JSON.stringify(red) !== JSON.stringify(current.red)
    )
      updateCurrent({ imageHex, red, text })
  }

  const switchMode = (target: 'visual' | 'json') => {
    if (target === mode) return
    setModeError('')
    if (target === 'json') {
      onRawJsonChange(JSON.stringify(drafts.map(protocolCardFromDraft), null, 2))
      onModeChange('json')
      return
    }
    const { drafts: parsed, error } = draftsFromJsonText(rawJson)
    if (!parsed) {
      setModeError(error)
      return
    }
    onDraftsChange(parsed)
    setActiveIdx(0)
    onModeChange('visual')
  }

  const addCard = (kind: VisualCardKind) => {
    if (drafts.length >= MAX_CARDS) return
    const next = [...drafts, createCardDraft(kind, drafts.length)]
    onDraftsChange(next)
    setActiveIdx(next.length - 1)
    setImageError('')
  }

  const duplicateCurrent = () => {
    if (drafts.length >= MAX_CARDS) return
    const copy: VisualCardDraft = {
      ...structuredClone(current),
      id: `card-${String(drafts.length + 1).padStart(3, '0')}`,
    }
    const next = [...drafts.slice(0, safeIdx + 1), copy, ...drafts.slice(safeIdx + 1)]
    onDraftsChange(next)
    setActiveIdx(safeIdx + 1)
  }

  const removeCurrent = () => {
    if (drafts.length <= 1) return
    const next = drafts.filter((_, i) => i !== safeIdx)
    onDraftsChange(next)
    setActiveIdx(Math.max(0, safeIdx - 1))
  }

  const moveCurrent = (delta: -1 | 1) => {
    const target = safeIdx + delta
    if (target < 0 || target >= drafts.length) return
    const next = [...drafts]
    ;[next[safeIdx], next[target]] = [next[target]!, next[safeIdx]!]
    onDraftsChange(next)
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
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      loadedImages.current.set(current.id, img)
      try {
        const packed = convertImageElementToBwr(img, imgOpts)
        updateCurrent({
          imageHex: packed.imageHex,
          red: packed.red,
          text: current.text.trim() || file.name.replace(/\.[^.]+$/, ''),
        })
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

  const { preview, valid, reason } = previewCardFromDraft(current)
  const redBytes = current.red ? Math.round(current.red.hex.length / 2) : 0

  return (
    <div className="studio-section">
      <div className="studio-section-head">
        <div>
          <span className="meta">{`共 ${drafts.length} 张，最多 ${MAX_CARDS} 张`}</span>
        </div>
        <div className="seg" role="tablist" aria-label="卡片编辑模式">
          <button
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
      </div>
      {modeError && <p className="meta studio-err">{modeError}</p>}

      {mode === 'json' ? (
        <div className="field">
          <label htmlFor="raw-cards-json">卡片数组 JSON（1–60 张）</label>
          <textarea
            id="raw-cards-json"
            className="studio-json"
            value={rawJson}
            onChange={(e) => onRawJsonChange(e.target.value)}
          />
        </div>
      ) : (
        <>
          <div className="studio-cards">
            <div className="studio-deck" aria-label="卡片列表">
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
              <select
                className="studio-add"
                aria-label="添加卡片"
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
            </div>
            <div className="studio-card">
              <div className="studio-card-bar">
                <span className="meta">{`第 ${safeIdx + 1} 张，共 ${drafts.length} 张`}</span>
                <div className="studio-deck-actions">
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

              <div className={current.kind === 'canvas' ? 'studio-grid is-canvas' : 'studio-grid'}>
                <div className="studio-editor">
                  <div className="studio-two">
                    <label className="mini-field">
                      <span>卡片样式</span>
                      <select
                        value={current.kind}
                        onChange={(e) => {
                          const nextKind = e.target.value as VisualCardKind
                          updateCurrent({ kind: nextKind })
                          setImageError('')
                        }}
                      >
                        {CARD_TEMPLATES.map((tpl) => (
                          <option key={tpl.kind} value={tpl.kind}>
                            {`${tpl.label}（${tpl.hint}）`}
                          </option>
                        ))}
                      </select>
                    </label>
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

                  {current.kind === 'canvas' && (
                    <FreeCanvas
                      key={`${safeIdx}:${current.id}`}
                      elements={current.canvas}
                      onChange={(canvas) => updateCurrent({ canvas })}
                      onPacked={onCanvasPacked}
                    />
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
                </div>

                <aside className="studio-preview" aria-label="墨水屏实时预览">
                  <div className="studio-preview-head">
                    <strong>实时墨水屏预览</strong>
                    <State tone={valid ? 'ok' : 'bad'}>{valid ? '符合协议' : '待完善'}</State>
                  </div>
                  <EpdPreview
                    cards={[preview]}
                    error=""
                    label={current.source || current.id}
                    caption={
                      current.imageHex
                        ? `位图 384×208（19,968 hex）${current.red ? ` · 红区 ${redBytes} / ${AMBIENT_RED_MAX_BYTES} B` : ' · 纯黑白快刷'}`
                        : '修改左侧内容将实时同步到此 400×300 墨水屏预览。'
                    }
                  />
                  {!valid && <p className="meta studio-err">{reason}</p>}
                </aside>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
