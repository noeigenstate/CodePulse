import {
  normalizePluginCard,
  type AmbientRedPlane,
  type DeviceLife,
  type LifeConcept,
  type LifeNews,
  type LifePrompt,
  type PluginCard,
} from '@codepulse/shared'
import { DEFAULT_POSTER, type PosterConfig } from './bwr-pack.js'
import { canvasText, templateElements, type FreeElement } from './free-elements.js'

export type VisualCardKind =
  | 'canvas'
  | 'text'
  | 'items'
  | 'concept'
  | 'prompt'
  | 'news'
  | 'poster'
  | 'image'

export interface ChecklistRow {
  title: string
  meta: string
  overdue: boolean
}

export interface VisualCardDraft {
  id: string
  kind: VisualCardKind
  source: string
  text: string
  items: ChecklistRow[]
  concept: Omit<LifeConcept, 'v' | 'kind'>
  prompt: Omit<LifePrompt, 'v' | 'kind'>
  news: Omit<LifeNews, 'v' | 'kind'>
  poster: PosterConfig
  /** The free canvas's elements, bottom to top; `imageHex` and `red` are packed from them. */
  canvas: FreeElement[]
  imageHex: string
  red?: AmbientRedPlane
}

export interface CardTemplateMeta {
  kind: VisualCardKind
  label: string
  hint: string
}

export const CARD_TEMPLATES: CardTemplateMeta[] = [
  { kind: 'canvas', label: '自由画布', hint: '文字、形状、手绘、图片、二维码随意摆放' },
  { kind: 'text', label: '每日一句', hint: '标题 + 正文' },
  { kind: 'items', label: '清单打卡', hint: '最多 6 条，可标红' },
  { kind: 'concept', label: '概念卡片', hint: '词条 + 定义 + 例句' },
  { kind: 'prompt', label: '一分钟提问', hint: '大字主问 + 追问' },
  { kind: 'news', label: '资讯头条', hint: '1–4 条标题与来源' },
  { kind: 'poster', label: '三色海报', hint: '填写固定版式出黑白红图' },
  { kind: 'image', label: '图片转三色', hint: '上传 PNG/JPG 自动抖动' },
]

const defaultConcept = (): Omit<LifeConcept, 'v' | 'kind'> => ({
  subject: '架构',
  position: '第 1 讲',
  term: '幂等性',
  english: 'Idempotency',
  definition: '同一请求执行一次或多次，对系统产生的最终结果完全一致。',
  example: '支付回调按订单号去重，重复推送不会重复扣款。',
  question: '你的重试接口满足幂等吗？',
})

const defaultPrompt = (): Omit<LifePrompt, 'v' | 'kind'> => ({
  tag: '午间自省',
  lead: '花 30 秒想一件事',
  question: ['今天最重要的', '一件事是什么？'],
  follow: '如果只完成它，今天就算值得。',
})

const defaultNews = (): Omit<LifeNews, 'v' | 'kind'> => ({
  headlines: [
    { title: '开源三色墨水屏驱动迎来高速局部刷新', source: '硬件周刊' },
    { title: '本地优先应用成为开发者工具新趋势', source: '工程观察' },
  ],
})

const defaultItems = (): ChecklistRow[] => [
  { title: '复盘本周最关键的一个问题', meta: '10:00', overdue: false },
  { title: '整理插件市场待审核列表', meta: '今天', overdue: true },
  { title: '起身活动喝一杯水', meta: '随时', overdue: false },
]

export function createCardDraft(kind: VisualCardKind, index: number): VisualCardDraft {
  const num = String(index + 1).padStart(3, '0')
  const base: VisualCardDraft = {
    id: `card-${num}`,
    kind,
    source: '每日一词',
    text: 'serendipity：意外发现美好事物的运气。',
    items: defaultItems(),
    concept: defaultConcept(),
    prompt: defaultPrompt(),
    news: defaultNews(),
    poster: { ...DEFAULT_POSTER },
    canvas: [],
    imageHex: '',
  }
  switch (kind) {
    case 'canvas': {
      const canvas = templateElements('poster')
      return { ...base, source: '我的画布', text: canvasText(canvas), canvas }
    }
    case 'text':
      return base
    case 'items':
      return {
        ...base,
        source: '今日打卡',
        text: '今天有 3 件小事',
      }
    case 'concept':
      return {
        ...base,
        source: '每日概念',
        text: '幂等性：同一请求执行一次或多次，对系统产生的最终结果完全一致。',
      }
    case 'prompt':
      return {
        ...base,
        source: '每日一问',
        text: '今天最重要的一件事是什么？',
      }
    case 'news':
      return {
        ...base,
        source: '精选简报',
        text: '开源三色墨水屏驱动迎来高速局部刷新',
      }
    case 'poster':
      return {
        ...base,
        source: '桌边海报',
        text: `${DEFAULT_POSTER.headline}：${DEFAULT_POSTER.body}`,
      }
    case 'image':
      return {
        ...base,
        source: '三色图卡',
        text: '图片卡片',
      }
  }
}

export function protocolCardFromDraft(draft: VisualCardDraft): Record<string, unknown> {
  const id = draft.id.trim() || 'card-001'
  const source = draft.source.trim() || '未命名卡片'
  const fallbackText = (() => {
    if (draft.text.trim()) return draft.text.trim()
    if (draft.kind === 'concept') return `${draft.concept.term}：${draft.concept.definition}`
    if (draft.kind === 'prompt') return draft.prompt.question.filter(Boolean).join('')
    if (draft.kind === 'news') return draft.news.headlines[0]?.title || source
    if (draft.kind === 'poster') return draft.poster.headline || draft.poster.body || source
    if (draft.kind === 'canvas') return canvasText(draft.canvas) || source
    return source
  })()

  const base: Record<string, unknown> = {
    id,
    source,
    text: fallbackText,
  }

  switch (draft.kind) {
    case 'text':
      return base
    case 'items':
      return {
        ...base,
        items: draft.items.slice(0, 6).map((item) => ({
          title: item.title,
          meta: item.meta,
          overdue: Boolean(item.overdue),
        })),
      }
    case 'concept':
      return {
        ...base,
        life: { v: 1, kind: 'concept', ...draft.concept } satisfies LifeConcept,
      }
    case 'prompt': {
      const q0 = draft.prompt.question[0] ?? ''
      const q1 = draft.prompt.question[1]?.trim() ?? ''
      const question: [string] | [string, string] = q1 ? [q0, q1] : [q0]
      return {
        ...base,
        life: {
          v: 1,
          kind: 'prompt',
          tag: draft.prompt.tag,
          lead: draft.prompt.lead,
          question,
          follow: draft.prompt.follow,
        } satisfies LifePrompt,
      }
    }
    case 'news':
      return {
        ...base,
        life: {
          v: 1,
          kind: 'news',
          headlines: draft.news.headlines.slice(0, 4).map((h) => ({
            title: h.title,
            source: h.source,
          })),
        } satisfies LifeNews,
      }
    case 'canvas':
    case 'poster':
    case 'image':
      return {
        ...base,
        ...(draft.imageHex ? { imageHex: draft.imageHex } : {}),
        ...(draft.imageHex && draft.red ? { red: draft.red } : {}),
      }
  }
}

export function previewCardFromDraft(
  draft: VisualCardDraft,
  now = Date.now(),
): {
  preview: PluginCard
  valid: boolean
  reason: string
} {
  const raw = { ...protocolCardFromDraft(draft), expiresAt: now + 3600000 }
  const normalized = normalizePluginCard(raw, now)
  // A bitmap card whose bitmap is missing would otherwise pass as a plain text card.
  const bitmapKind = draft.kind === 'canvas' || draft.kind === 'poster' || draft.kind === 'image'
  if (normalized && (draft.imageHex || !bitmapKind))
    return { preview: normalized, valid: true, reason: '' }

  // Produce a helpful Chinese hint when local validation fails.
  const reason = diagnoseDraft(draft)
  const preview: PluginCard = {
    id: draft.id || 'preview',
    source: draft.source || '未命名',
    text: draft.text || '（待补充正文）',
    expiresAt: now + 3600000,
    ...(draft.kind === 'items' && draft.items.length ? { items: draft.items } : {}),
    ...(draft.kind === 'concept'
      ? { life: { v: 1, kind: 'concept', ...draft.concept } as DeviceLife }
      : {}),
    ...(draft.kind === 'prompt'
      ? {
          life: {
            v: 1,
            kind: 'prompt',
            tag: draft.prompt.tag,
            lead: draft.prompt.lead,
            question: draft.prompt.question[1]
              ? [draft.prompt.question[0], draft.prompt.question[1]]
              : [draft.prompt.question[0]],
            follow: draft.prompt.follow,
          } as DeviceLife,
        }
      : {}),
    ...(draft.kind === 'news'
      ? { life: { v: 1, kind: 'news', headlines: draft.news.headlines } as DeviceLife }
      : {}),
    ...(draft.kind !== 'canvas' && draft.kind !== 'poster' && draft.kind !== 'image'
      ? {}
      : draft.imageHex
        ? { imageHex: draft.imageHex, ...(draft.red ? { red: draft.red } : {}) }
        : {}),
  }
  return { preview, valid: false, reason }
}

function len(s: string): number {
  return Array.from(s).length
}

function diagnoseDraft(draft: VisualCardDraft): string {
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(draft.id.trim())) {
    return '卡片 ID 只能包含字母、数字和 . _ : -（1–64 字符）'
  }
  if (!draft.source.trim() || len(draft.source) > 40) return '标题行不能为空且不超过 40 字'
  if (len(draft.text) > 400) return '正文（或回退文字）不能超过 400 字'
  if (draft.kind === 'items') {
    if (draft.items.length === 0 || draft.items.length > 6) return '清单需要 1–6 行'
    if (draft.items.some((i) => !i.title.trim() || len(i.title) > 80)) {
      return '每条清单标题不能为空且不超过 80 字'
    }
    if (draft.items.some((i) => len(i.meta) > 24)) return '清单右侧备注不能超过 24 字'
  }
  if (draft.kind === 'concept') {
    const c = draft.concept
    if (!c.subject.trim() || len(c.subject) > 6) return '学科标签 1–6 字'
    if (len(c.position) > 9) return '序号/进度不超过 9 字'
    if (!c.term.trim() || len(c.term) > 6) return '核心词条 1–6 字'
    if (len(c.english) > 24) return '英文副标不超过 24 字'
    if (!c.definition.trim() || len(c.definition) > 44) return '定义 1–44 字'
    if (len(c.example) > 44) return '示例不超过 44 字'
    if (len(c.question) > 20) return '思考题不超过 20 字'
  }
  if (draft.kind === 'prompt') {
    const p = draft.prompt
    if (len(p.tag) > 6) return '标签不超过 6 字'
    if (len(p.lead) > 22) return '导语不超过 22 字'
    if (!p.question[0]?.trim() || len(p.question[0]) > 11) return '第一行主提问 1–11 字'
    if (p.question[1] && len(p.question[1]) > 11) return '第二行主提问不超过 11 字'
    if (len(p.follow) > 23) return '追问/提示不超过 23 字'
  }
  if (draft.kind === 'news') {
    if (draft.news.headlines.length < 1 || draft.news.headlines.length > 4) return '头条需要 1–4 条'
    if (draft.news.headlines.some((h) => !h.title.trim() || len(h.title) > 28)) {
      return '每条头条标题 1–28 字'
    }
    if (draft.news.headlines.some((h) => len(h.source) > 8)) return '头条来源不超过 8 字'
  }
  if (draft.kind === 'canvas' && !draft.imageHex) return '画布还在生成位图，请稍候'
  if ((draft.kind === 'image' || draft.kind === 'poster') && !draft.imageHex) {
    return draft.kind === 'image' ? '请先上传一张 PNG / JPEG / WebP 图片' : '请填写海报内容生成位图'
  }
  return '卡片字段超出协议限制，请检查字数或特殊控制字符'
}

/** Try to parse an existing JSON array into visual drafts for round-trip editing. */
export function draftsFromJsonText(jsonText: string): {
  drafts: VisualCardDraft[] | null
  error: string
} {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (e) {
    return { drafts: null, error: `JSON 语法错误：${(e as Error).message}` }
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { drafts: null, error: '卡片 JSON 必须是非空数组' }
  }
  const drafts: VisualCardDraft[] = []
  for (let i = 0; i < parsed.length; i++) {
    const raw = parsed[i]
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { drafts: null, error: `第 ${i + 1} 张卡片不是对象` }
    }
    const c = raw as Record<string, unknown>
    const base = createCardDraft('text', i)
    const id = typeof c.id === 'string' ? c.id : base.id
    const source = typeof c.source === 'string' ? c.source : ''
    const text = typeof c.text === 'string' ? c.text : ''

    if (typeof c.imageHex === 'string' && c.imageHex.length > 0) {
      drafts.push({
        ...base,
        kind: 'image',
        id,
        source,
        text,
        imageHex: c.imageHex,
        red: c.red && typeof c.red === 'object' ? (c.red as AmbientRedPlane) : undefined,
      })
    } else if (Array.isArray(c.items)) {
      drafts.push({
        ...base,
        kind: 'items',
        id,
        source,
        text,
        items: c.items.slice(0, 6).map((item) => {
          const row = (item ?? {}) as Record<string, unknown>
          return {
            title: typeof row.title === 'string' ? row.title : '',
            meta: typeof row.meta === 'string' ? row.meta : '',
            overdue: Boolean(row.overdue),
          }
        }),
      })
    } else if (c.life && typeof c.life === 'object') {
      const life = c.life as Record<string, unknown>
      if (life.kind === 'concept') {
        drafts.push({
          ...base,
          kind: 'concept',
          id,
          source,
          text,
          concept: {
            subject: String(life.subject ?? ''),
            position: String(life.position ?? ''),
            term: String(life.term ?? ''),
            english: String(life.english ?? ''),
            definition: String(life.definition ?? ''),
            example: String(life.example ?? ''),
            question: String(life.question ?? ''),
          },
        })
      } else if (life.kind === 'prompt') {
        const q = Array.isArray(life.question) ? life.question.map(String) : ['']
        drafts.push({
          ...base,
          kind: 'prompt',
          id,
          source,
          text,
          prompt: {
            tag: String(life.tag ?? ''),
            lead: String(life.lead ?? ''),
            question: q[1] ? [q[0] ?? '', q[1]] : [q[0] ?? ''],
            follow: String(life.follow ?? ''),
          },
        })
      } else if (life.kind === 'news' && Array.isArray(life.headlines)) {
        drafts.push({
          ...base,
          kind: 'news',
          id,
          source,
          text,
          news: {
            headlines: life.headlines.slice(0, 4).map((h) => {
              const row = (h ?? {}) as Record<string, unknown>
              return { title: String(row.title ?? ''), source: String(row.source ?? '') }
            }),
          },
        })
      } else {
        return {
          drafts: null,
          error: `第 ${i + 1} 张卡片使用了暂仅支持 JSON 编辑的版式（${String(life.kind ?? 'unknown')}）`,
        }
      }
    } else {
      drafts.push({ ...base, kind: 'text', id, source, text })
    }
  }
  return { drafts, error: '' }
}
