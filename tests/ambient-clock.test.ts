import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  AMBIENT_RED_MAX_BYTES,
  CLOCK_INTERVALS,
  CLOCK_STYLES,
  DEFAULT_AMBIENT,
  DEFAULT_INK_PLAN,
  normalizeAmbient,
  type InkDisplayPlan,
  type StatusSnapshot,
} from '@codepulse/shared'
import { StatusHub, toDeviceStatusV1 } from '@codepulse/core'
import { AmbientService } from '../apps/desktop/src/main/ambient-service.js'
import { CLOCK_LEAD_MS, clockCards, clockSlot } from '../apps/desktop/src/main/ambient-clock.js'
import { renderClockArt } from '../apps/desktop/src/main/ambient-clock-art.js'
import {
  contentKey,
  deviceCard,
  qualifies,
  withAmbient,
} from '../apps/desktop/src/main/ambient-rules.js'
import { BUILTIN_HOLIDAYS } from '../apps/desktop/src/main/calendar/index.js'
import { inkFeatureAt } from '../apps/desktop/src/main/ambient-plan.js'
import { createDevicePlaneRenderer } from '../apps/desktop/src/renderer/src/device-preview/renderer.mjs'

const at = (hour: number, minute = 0, second = 0, day = 22) =>
  new Date(2026, 11, day, hour, minute, second).getTime()
const cardsAt = (now: number, clockMinutes: 5 | 10 | 15 | 30 | 60 = 5) =>
  clockCards({ clockMinutes }, now, BUILTIN_HOLIDAYS)

test('clock settings default to on, large digits, five minutes; bad values fall back', () => {
  const read = (value: object) => {
    const { clockEnabled, clockStyle, clockMinutes } = normalizeAmbient(value)
    return [clockEnabled, clockStyle, clockMinutes]
  }
  assert.deepEqual(read({}), [true, 'big', 5])
  assert.deepEqual(read({ clockEnabled: false, clockStyle: 'dial', clockMinutes: 30 }), [
    false,
    'dial',
    30,
  ])
  // Under three minutes the panel would be refreshed faster than its maker allows.
  for (const clockMinutes of [0, 1, 3, 7, '5', null, NaN])
    assert.deepEqual(read({ clockStyle: 'neon', clockMinutes }), [true, 'big', 5])
  assert.ok(CLOCK_INTERVALS.every((minutes) => minutes * 60000 >= 180000 && 60 % minutes === 0))
})

test('a face is handed over early enough for the refresh to end on the mark', () => {
  const hhmm = (d: Date) => `${d.getHours()}:${d.getMinutes()}:${d.getSeconds()}`
  assert.equal(hhmm(clockSlot(at(10, 24, 40), 5)), '10:20:0')
  assert.equal(hhmm(clockSlot(at(10, 25) - CLOCK_LEAD_MS, 5)), '10:25:0')
  assert.equal(hhmm(clockSlot(at(10, 29, 30), 5)), '10:25:0')
  assert.equal(hhmm(clockSlot(at(10, 44), 60)), '10:0:0')
  // The last refresh of the day already shows midnight and tomorrow's date.
  const midnight = cardsAt(at(23, 59, 50))[0]!
  assert.equal(midnight.id, 'clock:big:5:2026-12-23T00:00')
  assert.match(midnight.text, /^12月23日 星期三/)
})

test('the captions show the date, weekday, festival or solar term, and the lunar date', () => {
  const card = cardsAt(at(10, 26))[0]!
  assert.equal(card.text, '12月22日 星期二 · 冬至')
  assert.equal(card.source, '农历冬月十四 · 每 5 分钟更新')
  assert.equal(cardsAt(at(10, 26, 0, 21))[0]!.text, '12月21日 星期一')
  assert.equal(cardsAt(at(10, 26), 30)[0]!.source, '农历冬月十四 · 每 30 分钟更新')
})

test('every minute of the day draws within the device limits in every style', () => {
  const seen = new Set<string>()
  for (const style of CLOCK_STYLES)
    for (let minute = 0; minute < 1440; minute += 5) {
      const { imageHex, red } = renderClockArt(style, Math.floor(minute / 60), minute % 60)
      seen.add(imageHex)
      assert.equal(imageHex.length, 19968)
      assert.equal(red.x % 8, 0)
      assert.equal(red.w % 8, 0)
      assert.ok(red.x + red.w <= 384 && red.y + red.h <= 208)
      assert.ok((red.w * red.h) / 8 <= AMBIENT_RED_MAX_BYTES)
      assert.equal(red.hex.length, (red.w * red.h) / 4)
      const black = Buffer.from(imageHex, 'hex'),
        ink = Buffer.from(red.hex, 'hex')
      assert.ok(ink.some(Boolean))
      for (let row = 0; row < red.h; row++)
        for (let byte = 0; byte < red.w / 8; byte++)
          assert.equal(
            black[(red.y + row) * 48 + red.x / 8 + byte]! & ink[(row * red.w) / 8 + byte]!,
            0,
            'red never overlaps black',
          )
    }
  assert.equal(seen.size, 3 * 288, 'no two times look the same')
})

test('the device card uses the picture layout, changes once per interval and fits the reader', async () => {
  const [first, same, next] = [at(10, 26), at(10, 27), at(10, 30)].map((now) =>
    deviceCard(cardsAt(now)[0]!),
  )
  assert.equal(first!.layout, 'pet')
  assert.equal(first!.id, same!.id)
  assert.notEqual(first!.id, next!.id)
  const planes = await createDevicePlaneRenderer(
    new Uint8Array(readFileSync('apps/desktop/src/renderer/src/device-preview/renderer.wasm')),
  )
  for (const card of cardsAt(at(10, 26))) {
    const status = withAmbient(toDeviceStatusV1(new StatusHub().snapshot()), {
      ...card,
      manual: true,
    })
    assert.ok(status.ambient?.red, 'the red plane fits')
    const { black, red } = planes(status)
    assert.ok(black.some((v) => v !== 0xff) && red.some((v) => v !== 0xff))
  }
})

function fixture(options: { plan?: InkDisplayPlan; config?: object; start?: number } = {}) {
  let now = options.start ?? at(10, 26),
    changes = 0
  const status: StatusSnapshot = new StatusHub().snapshot()
  const plan = options.plan ?? { ...DEFAULT_INK_PLAN, mode: 'single' as const, fixed: 'work' }
  const service = new AmbientService({
    config: {
      ...DEFAULT_AMBIENT,
      enabled: false,
      calendarEnabled: false,
      quietStart: 0,
      quietEnd: 0,
      ...options.config,
    },
    now: () => now,
    plan: () => plan as InkDisplayPlan,
    automaticAllowed: () => inkFeatureAt(plan as InkDisplayPlan, now) === 'ambient',
    status: () => status,
    key: () => '',
    save() {},
    changed: () => {
      changes++
    },
    request: async () => ({}),
    image: async () => '',
  })
  return {
    service,
    changes: () => changes,
    setNow: (time: number) => {
      now = time
    },
  }
}
const pinnedPlan: InkDisplayPlan = { ...DEFAULT_INK_PLAN, mode: 'single', fixed: 'plugin:clock' }

test('a pinned clock shows the chosen face and announces each new interval exactly once', () => {
  const f = fixture({ plan: pinnedPlan, config: { clockStyle: 'dial' } })
  assert.equal(f.service.current()?.id, 'clock:dial:5:2026-12-22T10:25')
  assert.equal(f.service.current()?.pinned, true)
  f.service.tick()
  const before = f.changes()
  f.setNow(at(10, 28))
  f.service.tick()
  assert.equal(f.changes(), before)
  f.setNow(at(10, 29, 45))
  f.service.tick()
  f.service.tick()
  assert.equal(f.changes(), before + 1)
  assert.equal(f.service.current()?.id, 'clock:dial:5:2026-12-22T10:30')
  f.service.configure({ ...f.service.getConfig(), clockEnabled: false })
  assert.equal(f.service.current(), undefined)
  assert.equal(f.service.pinnedProblem(), '指定的插件已关闭')
})

test('a temporary clock keeps time, accepts a stale id and still ends after ten minutes', () => {
  const f = fixture({ config: { clockEnabled: false } })
  f.service.showManual('clock:flip:5:2026-12-22T09:00')
  assert.equal(f.service.current()?.id, 'clock:flip:5:2026-12-22T10:25')
  f.service.tick()
  const before = f.changes()
  f.setNow(at(10, 31))
  f.service.tick()
  assert.equal(f.changes(), before + 1)
  assert.equal(f.service.current()?.id, 'clock:flip:5:2026-12-22T10:30')
  f.setNow(at(10, 36))
  assert.equal(f.service.current(), undefined)
})

test('automatic display offers only the chosen face, once a day', () => {
  const config = normalizeAmbient({ ...DEFAULT_AMBIENT, clockStyle: 'flip' })
  const [big, flip] = cardsAt(at(10, 26))
  assert.equal(qualifies(big!, config, at(10, 26)), false)
  assert.equal(qualifies(flip!, config, at(10, 26)), true)
  assert.equal(qualifies(flip!, { ...config, clockEnabled: false }, at(10, 26)), false)
  assert.equal(contentKey(flip!), contentKey(cardsAt(at(18, 0))[0]!))
  assert.notEqual(contentKey(flip!), contentKey(cardsAt(at(10, 26, 0, 23))[1]!))
})
