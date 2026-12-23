import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_AMBIENT,
  type AmbientCard,
  type AmbientSnapshot,
  type ClientInstalledPlugin,
} from '@codepulse/shared'
import {
  inkPinPluginOptions,
  platformPluginNames,
} from '../apps/desktop/src/renderer/src/lib/inkPinOptions.js'
import { inkPinName } from '../apps/desktop/src/renderer/src/lib/inkStatusText.js'

function snapshot(config: Partial<AmbientSnapshot['config']> = {}, cards: AmbientCard[] = []) {
  return {
    config: { ...structuredClone(DEFAULT_AMBIENT), ...config },
    hasKey: false,
    collecting: false,
    lastCheckedAt: 0,
    nextCheckAt: 0,
    nextAutoAt: null,
    sourceStatus: {},
    cards,
    activeId: null,
    shownToday: 0,
    xRequestsToday: 0,
    pausedReason: '',
  } as unknown as AmbientSnapshot
}
function install(pluginId: string, name: string, enabled: boolean): ClientInstalledPlugin {
  return {
    pluginId,
    enabled,
    status: {},
    plugin: { name, developer: 'dev' },
  } as unknown as ClientInstalledPlugin
}

test('the plugin list holds only plugins that are on, local first, then platform', () => {
  const options = inkPinPluginOptions({
    snapshot: snapshot({
      conceptsEnabled: true,
      promptsEnabled: false,
      petEnabled: true,
      calendarEnabled: false,
      newsEnabled: false,
      xEnabled: false,
      memeEnabled: false,
    }),
    installs: [install('official.poem', '每日一诗', true), install('example.hn', 'HN', false)],
    current: 'work',
    locale: 'zh',
  })
  const names = options.map((option) => option.name)
  assert.ok(names.includes('概念卡'))
  assert.ok(names.includes('像素宠物'))
  assert.equal(options.find((option) => option.name === '时钟')?.target, 'plugin:clock')
  assert.ok(!names.includes('思考实验'), 'switched-off local plugins are not listed')
  assert.ok(!names.includes('日历'))
  assert.ok(!names.includes('我的图片与便签'), 'no images or notes yet')
  assert.ok(!names.includes('HN'), 'switched-off platform plugins are not listed')
  assert.equal(options.at(-1)?.target, 'plugin:platform:official.poem')
  assert.equal(options.at(-1)?.name, '每日一诗')
  assert.ok(options.every((option) => !option.off))
})

test('「我的图片与便签」 is listed once it holds something; a pinned plugin that is off stays marked', () => {
  const withNote = inkPinPluginOptions({
    snapshot: snapshot({ calendarEnabled: false }, [{ kind: 'note' } as AmbientCard]),
    installs: [],
    current: 'plugin:calendar',
    locale: 'zh',
  })
  assert.ok(withNote.some((option) => option.target === 'plugin:local'))
  const off = withNote.find((option) => option.target === 'plugin:calendar')
  assert.equal(off?.off, true)
  assert.equal(off?.name, '日历（已关闭）')
})

test('pin names use the plugin page names; platform names come from the installs', () => {
  assert.equal(inkPinName('work', 'zh'), '工作画面')
  assert.equal(inkPinName('todos', 'zh'), '待办与提醒')
  assert.equal(inkPinName('plugin:pet', 'zh'), '像素宠物')
  assert.equal(inkPinName('plugin:pet', 'en'), 'Pixel pet')
  assert.equal(inkPinName('plugin:platform:official.poem', 'zh'), '平台插件')
  const names = platformPluginNames([install('official.poem', '每日一诗', true)])
  assert.equal(inkPinName('plugin:platform:official.poem', 'zh', names), '每日一诗')
})
