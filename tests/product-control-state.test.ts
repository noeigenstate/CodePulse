import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_DEVICE_DISPLAY, DEFAULT_INK_PLAN, type InkDisplayPlan } from '@codepulse/shared'
import {
  selectInkMode,
  setInkInterval,
  setInkPin,
  setInkPinInterval,
  setInkPinKind,
  inkPinKind,
  inkPinRotates,
  inkControlChanges,
  nextInkBaseline,
} from '../apps/desktop/src/renderer/src/components/product-control-state.js'

test('cycle interval accepts any whole minute in range and keeps playlist membership', () => {
  const saved: InkDisplayPlan = { ...DEFAULT_INK_PLAN, items: ['work', 'todos'], mode: 'single' }
  for (const minutes of [1, 7, 15, 120]) {
    const next = setInkInterval(saved, String(minutes))
    assert.equal(next.mode, 'cycle')
    assert.equal(next.intervalMinutes, minutes)
    assert.deepEqual(next.items, ['work', 'todos'])
  }
  assert.equal(setInkInterval(saved, '0').intervalMinutes, 1)
  assert.equal(setInkInterval(saved, '500').intervalMinutes, 120)
  assert.equal(setInkInterval(saved, '7.6').intervalMinutes, 8)
  assert.equal(setInkInterval(saved, ''), saved)
  assert.equal(setInkInterval(saved, 'abc'), saved)
  assert.deepEqual(saved, { ...DEFAULT_INK_PLAN, items: ['work', 'todos'], mode: 'single' })
})
test('pinning keeps cycle items and dwell; switching mode restores the other mode settings', () => {
  const saved: InkDisplayPlan = {
    ...DEFAULT_INK_PLAN,
    items: ['work', 'ambient', 'todos'],
    intervalMinutes: 30,
  }
  const pet = setInkPin(saved, 'plugin:pet')
  assert.equal(pet.mode, 'single')
  assert.equal(pet.fixed, 'plugin:pet')
  assert.deepEqual(pet.items, saved.items)
  assert.equal(pet.intervalMinutes, 30)
  assert.equal(setInkPin(saved, 'plugin:dragon'), saved)
  assert.equal(
    setInkPin(saved, 'pet:yaya'),
    saved,
    'legacy ids are migrated on load, not accepted here',
  )
  const back = selectInkMode(pet, 'cycle')
  assert.deepEqual(back, { ...saved, fixed: 'plugin:pet' })
  assert.equal(selectInkMode(back, 'single').fixed, 'plugin:pet')
  assert.equal(selectInkMode(saved, 'other'), saved)
})
test('ia2 mode and dwell count as one pending change while membership and screen details count separately', () => {
  const fixed: InkDisplayPlan = { ...DEFAULT_INK_PLAN, mode: 'single' }
  const cycle = setInkInterval(fixed, '5')
  assert.deepEqual(
    inkControlChanges(cycle, DEFAULT_DEVICE_DISPLAY, fixed, DEFAULT_DEVICE_DISPLAY),
    ['playback'],
  )
  assert.deepEqual(
    inkControlChanges(
      { ...fixed, intervalMinutes: 30 },
      DEFAULT_DEVICE_DISPLAY,
      fixed,
      DEFAULT_DEVICE_DISPLAY,
    ),
    [],
  )
  assert.deepEqual(
    inkControlChanges(
      { ...cycle, items: ['work', 'todos'] },
      { ...DEFAULT_DEVICE_DISPLAY, inverted: true },
      fixed,
      DEFAULT_DEVICE_DISPLAY,
    ),
    ['ambient', 'todos', 'playback', 'display'],
  )
  assert.deepEqual(
    inkControlChanges(cycle, DEFAULT_DEVICE_DISPLAY, cycle, DEFAULT_DEVICE_DISPLAY),
    [],
  )
  // A different pinned screen is a playback change; the pin is ignored while cycling.
  assert.deepEqual(
    inkControlChanges(
      setInkPin(fixed, 'plugin:calendar'),
      DEFAULT_DEVICE_DISPLAY,
      fixed,
      DEFAULT_DEVICE_DISPLAY,
    ),
    ['playback'],
  )
  assert.deepEqual(
    inkControlChanges(
      { ...cycle, fixed: 'todos' },
      DEFAULT_DEVICE_DISPLAY,
      cycle,
      DEFAULT_DEVICE_DISPLAY,
    ),
    [],
  )
})

test('offline baseline follows a connected device, then stays put while changes auto-apply', () => {
  const at15: InkDisplayPlan = { ...DEFAULT_INK_PLAN, intervalMinutes: 15 }
  const at5 = setInkInterval(at15, '5')
  const display = DEFAULT_DEVICE_DISPLAY
  let baseline = nextInkBaseline(undefined, { connected: true, saving: false, plan: at15, display })
  assert.deepEqual(baseline?.plan, at15)
  // The device disconnects and the offline change auto-applies: the saved plan moves, the baseline does not.
  baseline = nextInkBaseline(baseline, { connected: false, saving: false, plan: at5, display })
  assert.deepEqual(baseline?.plan, at15)
  assert.deepEqual(inkControlChanges(at5, display, baseline!.plan, baseline!.display), ['playback'])
  // Changing back to the baseline clears the count.
  assert.deepEqual(inkControlChanges(at15, display, baseline!.plan, baseline!.display), [])
  // A connected device mid-save does not move the baseline; once idle it follows the saved plan.
  assert.deepEqual(
    nextInkBaseline(baseline, { connected: true, saving: true, plan: at5, display })?.plan,
    at15,
  )
  assert.deepEqual(
    nextInkBaseline(baseline, { connected: true, saving: false, plan: at5, display })?.plan,
    at5,
  )
})

test('a page opened while disconnected takes its baseline from the first saved state and waits for the display', () => {
  assert.equal(
    nextInkBaseline(undefined, { connected: false, saving: false, plan: DEFAULT_INK_PLAN }),
    undefined,
  )
  const first = nextInkBaseline(undefined, {
    connected: false,
    saving: false,
    plan: DEFAULT_INK_PLAN,
    display: DEFAULT_DEVICE_DISPLAY,
  })
  assert.deepEqual(first?.plan, DEFAULT_INK_PLAN)
  const other = setInkInterval(DEFAULT_INK_PLAN, '30')
  assert.equal(
    nextInkBaseline(first, {
      connected: false,
      saving: false,
      plan: other,
      display: DEFAULT_DEVICE_DISPLAY,
    }),
    first,
  )
})

test('指定显示 is two levels: a page of its own, or one plugin that is on', () => {
  const saved: InkDisplayPlan = { ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'work' }
  const plugins = ['plugin:pet', 'plugin:concept']
  assert.equal(inkPinKind(saved), 'work')
  assert.equal(inkPinKind({ ...saved, fixed: 'todos' }), 'todos')
  const plugin = setInkPinKind(saved, 'plugin', plugins)
  assert.equal(plugin.fixed, 'plugin:pet', 'the first plugin that is on')
  assert.equal(inkPinKind(plugin), 'plugin')
  const concept = setInkPin(plugin, 'plugin:concept')
  assert.equal(
    setInkPinKind(concept, 'plugin', plugins).fixed,
    'plugin:concept',
    'keeps the chosen plugin',
  )
  assert.equal(setInkPinKind(saved, 'plugin', []), saved, 'no plugin on: nothing changes')
  assert.equal(setInkPinKind(concept, 'todos', plugins).fixed, 'todos')
  assert.equal(setInkPinKind(concept, 'other', plugins), concept)
})
test('only a pinned plugin that steps through cards uses the interval', () => {
  const pinned: InkDisplayPlan = { ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'plugin:concept' }
  assert.equal(inkPinRotates(pinned), true)
  assert.equal(inkPinRotates({ fixed: 'plugin:platform:official.poem' }), true)
  assert.equal(inkPinRotates({ fixed: 'plugin:pet' }), false)
  assert.equal(inkPinRotates({ fixed: 'plugin:calendar' }), false)
  assert.equal(inkPinRotates({ fixed: 'plugin:clock' }), false)
  assert.equal(inkPinRotates({ fixed: 'work' }), false)
  const faster = setInkPinInterval(pinned, '5')
  assert.equal(faster.mode, 'single')
  assert.equal(faster.intervalMinutes, 5)
  assert.deepEqual(
    inkControlChanges(faster, DEFAULT_DEVICE_DISPLAY, pinned, DEFAULT_DEVICE_DISPLAY),
    ['playback'],
  )
  const pet = { ...pinned, fixed: 'plugin:pet' as const }
  assert.deepEqual(
    inkControlChanges(
      { ...pet, intervalMinutes: 5 },
      DEFAULT_DEVICE_DISPLAY,
      pet,
      DEFAULT_DEVICE_DISPLAY,
    ),
    [],
    'a pet does not rotate, so its interval is not a pending change',
  )
})
