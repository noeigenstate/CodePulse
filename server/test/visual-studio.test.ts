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
