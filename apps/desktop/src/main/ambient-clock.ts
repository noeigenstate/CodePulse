import { CLOCK_STYLES, type AmbientCard, type AmbientConfig } from '@codepulse/shared'
import { calendarCardFields, lunarDate, type HolidayTable } from './calendar/index.js'
import { renderClockArt } from './ambient-clock-art.js'

/**
 * A full refresh of the panel takes about 18 s and the device notices a new card within a second or
 * two, so a face is handed over this much early: the refresh then ends about when the time is true.
 */
export const CLOCK_LEAD_MS = 19000

/** Start of the interval the screen should show for `now`, on the local wall clock. */
export function clockSlot(now: number, minutes: number): Date {
  const slot = new Date(now + CLOCK_LEAD_MS)
  slot.setMinutes(Math.floor(slot.getMinutes() / minutes) * minutes, 0, 0)
  return slot
}

let caption: { key: string; text: string; lunar: string } | undefined
/** 「12月22日 星期二 · 冬至」 and the lunar date; rebuilt once a day or when the holidays change. */
function captionFor(date: Date, holidays: HolidayTable, version: number) {
  const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}:${version}`
  if (caption?.key === key) return caption
  const { calendar } = calendarCardFields(date, holidays)
  const lunar = lunarDate(date)
  const today = calendar.today - 1
  // Flag 2 marks a festival or solar term; other days carry the lunar day, shown below instead.
  const special = calendar.flags[today]! & 2 ? ` · ${calendar.labels[today]}` : ''
  caption = {
    key,
    text: `${calendar.month}月${calendar.today}日 星期${'日一二三四五六'[date.getDay()]}${special}`,
    lunar: `农历${lunar.monthName}${lunar.dayName}`,
  }
  return caption
}

/**
 * One card per face for the current interval. The id carries the interval, so the device redraws
 * exactly once per interval; a stale id is resolved to the current card by the service.
 */
export function clockCards(
  config: Pick<AmbientConfig, 'clockMinutes'>,
  now: number,
  holidays: HolidayTable,
  version = 0,
): AmbientCard[] {
  const slot = clockSlot(now, config.clockMinutes)
  const { text, lunar } = captionFor(slot, holidays, version)
  const pad = (n: number) => String(n).padStart(2, '0')
  const [hour, minute] = [slot.getHours(), slot.getMinutes()]
  const stamp = `${slot.getFullYear()}-${pad(slot.getMonth() + 1)}-${pad(slot.getDate())}T${pad(hour)}:${pad(minute)}`
  return CLOCK_STYLES.map((style) => ({
    id: `clock:${style}:${config.clockMinutes}:${stamp}`,
    kind: 'clock',
    source: `${lunar} · 每 ${config.clockMinutes} 分钟更新`,
    text,
    url: '',
    publishedAt: slot.getTime(),
    expiresAt: now + 86400000,
    score: 0,
    ...renderClockArt(style, hour, minute),
    layout: 'pet',
    clock: { style },
  }))
}
