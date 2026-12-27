import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AMBIENT_RED_MAX_BYTES,
  PLUGIN_IMAGE_HEX_LENGTH,
  normalizePluginCard,
} from '@codepulse/shared'
import { EINK_BMP_H, EINK_BMP_W, packRgbaToBwr } from '../web/src/studio/bwr-pack.js'
import {
  createCardDraft,
  draftsFromJsonText,
  previewCardFromDraft,
  protocolCardFromDraft,
  type VisualCardKind,
} from '../web/src/studio/card-templates.js'
import {
  previewFooterCaption,
  resolveActiveCardIndex,
  switchCardMode,
  type CardModeState,
} from '../web/src/studio/card-mode.js'
import { exchangeStoreCode } from '../web/src/session.js'
import { FIT_RATIO, sheetSize } from '../web/src/studio/canvas-zoom.js'
import { canvasText, templateElements } from '../web/src/studio/free-elements.js'

test('packRgbaToBwr 产出合规 384×208 黑白红位图并通过共享卡片校验', () => {
  const rgba = new Uint8ClampedArray(EINK_BMP_W * EINK_BMP_H * 4)
  // Fill white background
  for (let i = 0; i < EINK_BMP_W * EINK_BMP_H; i++) {
    rgba[i * 4] = 255
    rgba[i * 4 + 1] = 255
    rgba[i * 4 + 2] = 255
    rgba[i * 4 + 3] = 255
  }
  // Draw a black bar on the left and a saturated red badge in the middle
  for (let y = 20; y < 80; y++) {
    for (let x = 20; x < 120; x++) {
      const p = (y * EINK_BMP_W + x) * 4
      rgba[p] = 10
      rgba[p + 1] = 10
      rgba[p + 2] = 10
    }
    for (let x = 160; x < 240; x++) {
      const p = (y * EINK_BMP_W + x) * 4
      rgba[p] = 220
      rgba[p + 1] = 20
      rgba[p + 2] = 20
    }
  }

  const packed = packRgbaToBwr(rgba, EINK_BMP_W, EINK_BMP_H, { red: true, toneMap: false })
  assert.equal(packed.imageHex.length, PLUGIN_IMAGE_HEX_LENGTH)
  assert.ok(packed.red, '应提取出红墨区域')
  assert.equal(packed.red.x % 8, 0)
  assert.equal(packed.red.w % 8, 0)
  assert.ok(packed.red.hex.length / 2 <= AMBIENT_RED_MAX_BYTES)

  const now = 1_795_935_600_000
  const card = normalizePluginCard(
    {
      id: 'bwr-001',
      source: '三色测试',
      text: '位图回退文本',
      imageHex: packed.imageHex,
      red: packed.red,
      expiresAt: now + 3600_000,
    },
    now,
  )
  assert.ok(card, '生成的三色位图卡片必须通过 normalizePluginCard')
  assert.equal(card.imageHex, packed.imageHex)
  assert.deepEqual(card.red, packed.red)
})

test('所有内置可视化卡片模板默认通过共享契约，且支持 JSON 双向还原', () => {
  const kinds: VisualCardKind[] = ['text', 'items', 'concept', 'prompt', 'news']
  const now = 1_795_935_600_000
  const drafts = kinds.map((k, i) => createCardDraft(k, i))

  for (const draft of drafts) {
    const check = previewCardFromDraft(draft, now)
    assert.equal(check.valid, true, `${draft.kind} 默认模板校验失败：${check.reason}`)
  }

  const json = JSON.stringify(drafts.map(protocolCardFromDraft), null, 2)
  const parsed = draftsFromJsonText(json)
  assert.equal(parsed.error, '')
  assert.ok(parsed.drafts)
  assert.equal(parsed.drafts.length, kinds.length)
  assert.deepEqual(
    parsed.drafts.map((d) => d.kind),
    kinds,
  )

  const invalid = draftsFromJsonText('{not json')
  assert.equal(invalid.drafts, null)
  assert.match(invalid.error, /JSON 语法错误/)
})

test('自由画布卡片带着可编辑的元素，位图生成后通过共享契约', () => {
  const now = 1_795_935_600_000
  const draft = createCardDraft('canvas', 0)
  assert.ok(draft.canvas.length > 0, '新画布从一个可以继续改的模板开始')
  assert.equal(new Set(draft.canvas.map((e) => e.id)).size, draft.canvas.length)
  assert.equal(draft.text, canvasText(draft.canvas))

  // The bitmap is packed in the browser; until then the card is not ready to submit.
  assert.equal(previewCardFromDraft(draft, now).valid, false)

  const white = new Uint8ClampedArray(EINK_BMP_W * EINK_BMP_H * 4).fill(255)
  const packed = packRgbaToBwr(white, EINK_BMP_W, EINK_BMP_H, { red: true, toneMap: false })
  const ready = { ...draft, ...packed }
  assert.equal(previewCardFromDraft(ready, now).valid, true)
  const card = protocolCardFromDraft(ready)
  assert.equal(card.imageHex, packed.imageHex)
  assert.equal('canvas' in card, false, '元素只留在编辑器里，不进协议')

  assert.deepEqual(templateElements('blank'), [])
  assert.equal(canvasText(templateElements('quote')), '今天也留一点 时间给自己。 每日一句')
})

test('画布弹窗「适应窗口」占可用区约九成且可为非整数倍，固定倍数取整像素', () => {
  // A wide stage is limited by its height, a tall one by its width; neither overflows.
  for (const [availW, availH] of [
    [1000, 400],
    [600, 900],
    [702, 344],
  ] as const) {
    const fit = sheetSize('fit', availW, availH)
    assert.ok(fit.w <= Math.round(availW * FIT_RATIO) && fit.h <= Math.round(availH * FIT_RATIO))
    assert.ok(
      fit.w >= Math.floor(availW * FIT_RATIO) - 1 || fit.h >= Math.floor(availH * FIT_RATIO) - 1,
      `${availW}×${availH} 应有一边贴满九成`,
    )
    assert.ok(Math.abs(fit.w / fit.h - EINK_BMP_W / EINK_BMP_H) < 0.02, '保持 384:208 比例')
  }
  // 702×344 lands at about 1.49×, between whole multiples.
  assert.equal(sheetSize('fit', 702, 344).w % EINK_BMP_W === 0, false)

  assert.deepEqual(sheetSize(1, 10, 10), { w: EINK_BMP_W, h: EINK_BMP_H })
  assert.deepEqual(sheetSize(3, 400, 300), { w: EINK_BMP_W * 3, h: EINK_BMP_H * 3 })
  // A tiny stage still leaves a sheet big enough to grab.
  assert.deepEqual(sheetSize('fit', 40, 20), { w: 120, h: 65 })
})

test('卡片区「可视化 → JSON → 可视化」一次更新到位，内容不丢', () => {
  const cards = (['text', 'items', 'concept', 'news'] as const).map((kind, i) =>
    createCardDraft(kind, i),
  )
  const start: CardModeState = { cards, cardMode: 'visual', rawCardsJson: '' }

  const toJson = switchCardMode(start, 'json')
  assert.equal(toJson.error, '')
  // Mode and text arrive in one change, so an update built on the old state keeps both.
  const inJson = { ...start, ...toJson.change }
  assert.equal(inJson.cardMode, 'json')
  assert.notEqual(inJson.rawCardsJson.trim(), '', 'JSON 文本框不能是空的')

  const back = switchCardMode(inJson, 'visual')
  assert.equal(back.error, '')
  const inVisual = { ...inJson, ...back.change }
  assert.equal(inVisual.cardMode, 'visual')
  assert.deepEqual(
    inVisual.cards.map(protocolCardFromDraft),
    cards.map(protocolCardFromDraft),
    '回到可视化后卡片内容与切换前一致',
  )

  assert.deepEqual(switchCardMode(inVisual, 'visual'), { change: null, error: '' })
  const broken = switchCardMode({ ...inJson, rawCardsJson: '[' }, 'visual')
  assert.equal(broken.change, null)
  assert.match(broken.error, /JSON 语法错误/)
})

/** Canvas, poster and image cards as the editor holds them, two of them with a packed bitmap. */
function editorCards() {
  const white = new Uint8ClampedArray(EINK_BMP_W * EINK_BMP_H * 4).fill(255)
  const packed = packRgbaToBwr(white, EINK_BMP_W, EINK_BMP_H, { red: true, toneMap: false })
  const canvas = { ...createCardDraft('canvas', 0), ...packed }
  const poster = { ...createCardDraft('poster', 1), ...packed }
  // An image card before a picture is picked: no bitmap, only its kind says what it is.
  const image = createCardDraft('image', 2)
  const text = createCardDraft('text', 3)
  return [canvas, poster, image, text]
}

test('JSON 来回切换：没改过的自由画布、海报、图片卡保留原草稿和图层', () => {
  const cards = editorCards()
  const start: CardModeState = { cards, cardMode: 'visual', rawCardsJson: '' }
  const inJson = { ...start, ...switchCardMode(start, 'json').change }

  // Spacing and key order do not count as an edit.
  const reformatted = {
    ...inJson,
    rawCardsJson: JSON.stringify(
      (JSON.parse(inJson.rawCardsJson) as Record<string, unknown>[]).map((c) =>
        Object.fromEntries(Object.entries(c).reverse()),
      ),
    ),
  }
  for (const state of [inJson, reformatted]) {
    const back = switchCardMode(state, 'visual')
    assert.equal(back.error, '')
    assert.equal(back.losses, undefined, '没改动就不用确认')
    assert.ok(back.change?.cards)
    assert.deepEqual(
      back.change.cards.map((d) => d.kind),
      ['canvas', 'poster', 'image', 'text'],
    )
    // The very drafts come back: layers, poster fields and all.
    back.change.cards.forEach((d, i) => assert.equal(d, cards[i]))
    assert.ok(back.change.cards[0]!.canvas.length > 0, '画布图层还在')
  }
})

test('JSON 里改了一张：只有它按 JSON 重建，会丢画布时先要确认，其余保留', () => {
  const cards = editorCards()
  const start: CardModeState = { cards, cardMode: 'visual', rawCardsJson: '' }
  const inJson = { ...start, ...switchCardMode(start, 'json').change }
  const json = JSON.parse(inJson.rawCardsJson) as Record<string, unknown>[]

  // Editing the text card loses nothing: no question, the other three are kept as they were.
  const textEdit = structuredClone(json)
  textEdit[3]!.text = '改过的正文'
  const plain = switchCardMode({ ...inJson, rawCardsJson: JSON.stringify(textEdit) }, 'visual')
  assert.equal(plain.losses, undefined)
  assert.ok(plain.change?.cards)
  assert.equal(plain.change.cards[3]!.text, '改过的正文')
  plain.change.cards.slice(0, 3).forEach((d, i) => assert.equal(d, cards[i]))

  // Editing the canvas card would turn it into an image card: ask first, change nothing yet.
  const canvasEdit = structuredClone(json)
  canvasEdit[0]!.source = '改过的标题'
  const edited = { ...inJson, rawCardsJson: JSON.stringify(canvasEdit) }
  const asked = switchCardMode(edited, 'visual')
  assert.equal(asked.change, null)
  assert.equal(asked.error, '')
  assert.deepEqual(
    asked.losses?.map((l) => [l.index, l.from, l.to]),
    [[0, 'canvas', 'image']],
  )

  const accepted = switchCardMode(edited, 'visual', { acceptLoss: true })
  assert.ok(accepted.change?.cards)
  assert.equal(accepted.change.cards[0]!.kind, 'image')
  assert.equal(accepted.change.cards[0]!.source, '改过的标题')
  accepted.change.cards.slice(1).forEach((d, i) => assert.equal(d, cards[i + 1]))

  // The poster and the empty image card are asked about too.
  const both = structuredClone(json)
  both[1]!.source = '海报改名'
  both[2]!.source = '图片改名'
  assert.deepEqual(
    switchCardMode({ ...inJson, rawCardsJson: JSON.stringify(both) }, 'visual').losses?.map((l) => [
      l.index,
      l.from,
      l.to,
    ]),
    [
      [1, 'poster', 'image'],
      [2, 'image', 'text'],
    ],
  )

  // Deleting a card in JSON keeps the rest, matched by content even though they moved up.
  const deleted = json.slice(1)
  const shifted = switchCardMode({ ...inJson, rawCardsJson: JSON.stringify(deleted) }, 'visual')
  assert.equal(shifted.losses, undefined)
  assert.ok(shifted.change?.cards)
  shifted.change.cards.forEach((d, i) => assert.equal(d, cards[i + 1]))
})

test('JSON 里调换顺序并改了画布标题后切回可视化，仍会提示画布图层将丢失', () => {
  const [canvas, , , text] = editorCards()
  const start: CardModeState = {
    cards: [canvas!, text!],
    cardMode: 'visual',
    rawCardsJson: '',
  }
  const inJson = { ...start, ...switchCardMode(start, 'json').change }
  const json = JSON.parse(inJson.rawCardsJson) as Record<string, unknown>[]
  // Swap order so text moves to 0 and edited canvas moves to 1.
  const swapped = [json[1]!, { ...json[0]!, source: '换顺序后的标题' }]
  const asked = switchCardMode({ ...inJson, rawCardsJson: JSON.stringify(swapped) }, 'visual')
  assert.equal(asked.change, null)
  assert.equal(asked.error, '')
  assert.deepEqual(
    asked.losses?.map((l) => [l.index, l.from, l.to]),
    [[1, 'canvas', 'image']],
  )
})

test('exchangeStoreCode 连接新设备失败时清空旧设备会话，进入只浏览模式', async () => {
  let token = 'old-device-token'
  const slot = {
    set(next: string) {
      token = next
    },
    clear() {
      token = ''
    },
  }
  const failed = await exchangeStoreCode('expired-code', slot, async () => {
    throw new Error('expired')
  })
  assert.equal(failed, false)
  assert.equal(token, '')

  const succeeded = await exchangeStoreCode('valid-code', slot, async () => ({
    token: 'new-device-token',
  }))
  assert.equal(succeeded, true)
  assert.equal(token, 'new-device-token')
})

test('非位图卡片预览页脚不残留旧位图统计；JSON 切回可视化保持原选中卡片', () => {
  const now = 1_795_935_600_000
  const rgba = new Uint8ClampedArray(EINK_BMP_W * EINK_BMP_H * 4).fill(255)
  for (let y = 10; y < 30; y++) {
    for (let x = 10; x < 40; x++) {
      const p = (y * EINK_BMP_W + x) * 4
      rgba[p] = 220
      rgba[p + 1] = 20
      rgba[p + 2] = 20
    }
  }
  const packed = packRgbaToBwr(rgba, EINK_BMP_W, EINK_BMP_H, { red: true, toneMap: false })
  const canvasDraft = { ...createCardDraft('canvas', 0), ...packed }

  // Switching the canvas card to a plain text card keeps the cached bitmap on the draft,
  // but the previewed card has no bitmap so the caption must show the text-card hint.
  const switchedToText = { ...canvasDraft, kind: 'text' as const }
  const textPreview = previewCardFromDraft(switchedToText, now).preview
  assert.equal(textPreview.imageHex, undefined)
  assert.match(previewFooterCaption(textPreview), /实时同步/)

  const posterPreview = previewCardFromDraft({ ...canvasDraft, kind: 'poster' }, now).preview
  assert.match(previewFooterCaption(posterPreview), /位图 384×208 · 红区/)

  const bwOnly = packRgbaToBwr(
    new Uint8ClampedArray(EINK_BMP_W * EINK_BMP_H * 4).fill(255),
    EINK_BMP_W,
    EINK_BMP_H,
    { red: false, toneMap: false },
  )
  const bwPreview = previewCardFromDraft(
    { ...createCardDraft('image', 0), imageHex: bwOnly.imageHex, red: undefined },
    now,
  ).preview
  assert.equal(previewFooterCaption(bwPreview), '位图 384×208 · 纯黑白快刷')

  const cards = [
    createCardDraft('text', 0),
    createCardDraft('items', 1),
    createCardDraft('news', 2),
  ]
  assert.equal(resolveActiveCardIndex(cards, 'card-002', 1), 1)
  assert.equal(resolveActiveCardIndex([cards[2]!, cards[1]!, cards[0]!], 'card-002', 1), 1)
  assert.equal(resolveActiveCardIndex([cards[0]!, cards[2]!], 'card-002', 2), 1)
  assert.equal(resolveActiveCardIndex([], 'card-001', 0), 0)
})
