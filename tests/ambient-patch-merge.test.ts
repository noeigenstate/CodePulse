import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_AMBIENT } from '@codepulse/shared'
import {
  applyAmbientPatch,
  mergeAmbientPatches,
} from '../apps/desktop/src/renderer/src/components/useAmbientConfig.js'

test('field-level ambient patch preserves concurrent toggles saved by another window', () => {
  // Window A edits yuanbao city; before its debounce fires, Window B disables newsEnabled.
  const dirtyInWindowA = mergeAmbientPatches({}, { yuanbao: { city: 'Shanghai' } })
  const savedAfterWindowB = {
    ...DEFAULT_AMBIENT,
    newsEnabled: false,
    yuanbao: { ...DEFAULT_AMBIENT.yuanbao, weatherEnabled: true, enabled: true },
  }

  const mergedForSave = applyAmbientPatch(savedAfterWindowB, dirtyInWindowA)
  assert.equal(mergedForSave.newsEnabled, false)
  assert.equal(mergedForSave.yuanbao.city, 'Shanghai')
  assert.equal(mergedForSave.yuanbao.weatherEnabled, true)
  assert.equal(mergedForSave.yuanbao.enabled, true)
})

test('nested yuanbao patches combine without losing earlier pending yuanbao edits', () => {
  let dirty = mergeAmbientPatches({}, { yuanbao: { city: 'Hangzhou' } })
  dirty = mergeAmbientPatches(dirty, { yuanbao: { goldEnabled: true } })
  const base = {
    ...DEFAULT_AMBIENT,
    newsEnabled: false,
    yuanbao: { ...DEFAULT_AMBIENT.yuanbao, weatherEnabled: false, enabled: false },
  }
  const merged = applyAmbientPatch(base, dirty)
  assert.equal(merged.newsEnabled, false)
  assert.equal(merged.yuanbao.city, 'Hangzhou')
  assert.equal(merged.yuanbao.goldEnabled, true)
  assert.equal(merged.yuanbao.enabled, true)
})
