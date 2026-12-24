import { AMBIENT_RED_MAX_BYTES, type PluginCard } from '@codepulse/shared'
import {
  CARD_TEMPLATES,
  draftsFromJsonText,
  protocolCardFromDraft,
  type VisualCardDraft,
  type VisualCardKind,
} from './card-templates'

/** The part of a plugin's unsubmitted work that the card editor's two modes share. */
export interface CardModeState {
  cards: VisualCardDraft[]
  cardMode: 'visual' | 'json'
  rawCardsJson: string
}

/** A card edited in JSON whose editor-only state (canvas layers, poster fields, image) goes. */
export interface CardModeLoss {
  /** Position of the card in the JSON. */
  index: number
  /** The card as it was in the form. */
  label: string
  from: VisualCardKind
  to: VisualCardKind
}

/** The JSON only carries the bitmap of these kinds; what made the bitmap lives in the draft. */
const EDITOR_ONLY: Partial<Record<VisualCardKind, true>> = { canvas: true, poster: true }

export const cardKindLabel = (kind: VisualCardKind) =>
  CARD_TEMPLATES.find((tpl) => tpl.kind === kind)?.label ?? kind

/** Same card whatever the key order or spacing of the JSON text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : v,
  )
}

/**
 * Cards parsed from JSON, matched back to the form's drafts. A card whose JSON is exactly what the
 * draft produced keeps that draft (its kind, canvas layers, poster and image state); only an edited
 * card is rebuilt from its JSON, and it is reported when that drops what only the editor knew.
 */
export function mergeJsonDrafts(
  previous: VisualCardDraft[],
  parsed: unknown[],
  inferred: VisualCardDraft[],
): { drafts: VisualCardDraft[]; losses: CardModeLoss[] } {
  const keys = previous.map((d) => canonical(protocolCardFromDraft(d)))
  const used = new Set<number>()
  const kept: (VisualCardDraft | undefined)[] = parsed.map(() => undefined)
  const parsedKeys = parsed.map(canonical)

  // Unchanged in place first, then unchanged but moved (a card deleted or inserted above it).
  parsedKeys.forEach((key, i) => {
    if (i < previous.length && keys[i] === key) {
      kept[i] = previous[i]
      used.add(i)
    }
  })
  parsedKeys.forEach((key, i) => {
    if (kept[i]) return
    const j = keys.findIndex((k, idx) => !used.has(idx) && k === key)
    if (j < 0) return
    kept[i] = previous[j]
    used.add(j)
  })

  const losses: CardModeLoss[] = []
  const drafts = inferred.map((next, i) => {
    const same = kept[i]
    if (same) return same
    // Match an edited card back to its previous draft even when reordered in JSON:
    // first by card id, then by identical packed bitmap, then by original slot index.
    let beforeIdx = next.id
      ? previous.findIndex((prev, idx) => !used.has(idx) && prev.id === next.id)
      : -1
    if (beforeIdx < 0 && next.imageHex) {
      beforeIdx = previous.findIndex(
        (prev, idx) => !used.has(idx) && Boolean(prev.imageHex) && prev.imageHex === next.imageHex,
      )
    }
    if (beforeIdx < 0 && i < previous.length && !used.has(i)) beforeIdx = i
    const before = beforeIdx >= 0 ? previous[beforeIdx] : undefined
    if (before) {
      used.add(beforeIdx)
      const dropsEditor = EDITOR_ONLY[before.kind] === true
      const dropsImage = before.kind === 'image' && next.kind !== 'image'
      if (dropsEditor || dropsImage)
        losses.push({
          index: i,
          label: before.source.trim() || before.id,
          from: before.kind,
          to: next.kind,
        })
    }
    return next
  })
  return { drafts, losses }
}

/**
 * Switching between the form and raw JSON, as one change: the JSON text and the mode (or the
 * parsed cards and the mode) must land together, or a later update built on the old state drops
 * the first half. Going back to the form returns `losses` instead of a change when an edited card
 * would lose its canvas, poster or image state; pass `acceptLoss` once the user has agreed.
 */
export function switchCardMode(
  state: CardModeState,
  target: CardModeState['cardMode'],
  { acceptLoss = false }: { acceptLoss?: boolean } = {},
): { change: Partial<CardModeState> | null; error: string; losses?: CardModeLoss[] } {
  if (target === state.cardMode) return { change: null, error: '' }
  if (target === 'json') {
    return {
      change: {
        cardMode: 'json',
        rawCardsJson: JSON.stringify(state.cards.map(protocolCardFromDraft), null, 2),
      },
      error: '',
    }
  }
  const { drafts: inferred, error } = draftsFromJsonText(state.rawCardsJson)
  if (!inferred) return { change: null, error }
  // draftsFromJsonText has already checked that this parses to an array of objects.
  const parsed = JSON.parse(state.rawCardsJson) as unknown[]
  const { drafts, losses } = mergeJsonDrafts(state.cards, parsed, inferred)
  if (losses.length && !acceptLoss) return { change: null, error: '', losses }
  return { change: { cardMode: 'visual', cards: drafts }, error: '' }
}

/** Keep the card the developer was editing selected after returning from JSON mode. */
export function resolveActiveCardIndex(
  cards: VisualCardDraft[],
  previousId: string,
  previousIdx: number,
): number {
  if (cards.length === 0) return 0
  if (previousId) {
    const matched = cards.findIndex((card) => card.id === previousId)
    if (matched >= 0) return matched
  }
  return Math.max(0, Math.min(previousIdx, cards.length - 1))
}

/** Caption below the non-canvas e-ink preview, derived from the card actually being previewed. */
export function previewFooterCaption(preview: PluginCard): string {
  if (!preview.imageHex) return '修改卡片内容会实时同步到这块 400×300 墨水屏预览。'
  if (!preview.red) return '位图 384×208 · 纯黑白快刷'
  const redBytes = Math.round(preview.red.hex.length / 2)
  return `位图 384×208 · 红区 ${redBytes.toLocaleString()} / ${AMBIENT_RED_MAX_BYTES.toLocaleString()} B`
}
