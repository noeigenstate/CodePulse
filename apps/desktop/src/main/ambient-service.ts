import {
  ambientCardCategory,
  ambientPluginEnabled,
  inkPinPlugin,
  normalizeAmbient,
  INK_TEMPORARY_MINUTES,
  type AmbientCard,
  type AmbientConfig,
  type AmbientSnapshot,
  type StatusSnapshot,
  type InkDisplayPlan,
} from '@codepulse/shared'
import { HolidayStore, type HolidayCache } from './ambient-calendar.js'
import { contentKey, pauseReason, qualifies, xMinimumLikes, inQuietHours } from './ambient-rules.js'
import { inkFeatureAt } from './ambient-plan.js'
import { inkCardTitle } from './ink-status.js'
import { builtinCards, restorePersonalCards, personalCard } from './ambient-library.js'
import { petCards } from './ambient-pet.js'
import { clockCards } from './ambient-clock.js'
import { collectMemes, collectX, collectNews, type JsonRequest } from './ambient-sources.js'
import { YuanbaoSource, type YuanbaoCache } from './ambient-yuanbao-service.js'
import type { PluginSource } from './plugin-platform.js'
import type { YuanbaoClient, YuanbaoCredentials } from './ambient-yuanbao.js'

export interface AmbientHistory {
  day: string
  shown: number
  lastShown: number
  seen: Record<string, number>
  xRequests?: number
  lastKind?: AmbientCard['kind']
}
export interface AmbientDependencies {
  plugins?: Pick<PluginSource, 'cards' | 'start' | 'stop'>
  config?: unknown
  history?: AmbientHistory
  status: () => StatusSnapshot
  now?: () => number
  key: (provider: AmbientConfig['provider']) => string
  save: (config: AmbientConfig, history: AmbientHistory) => void
  request: JsonRequest
  image: (url: string) => Promise<string>
  changed: () => void
  library?: unknown
  saveLibrary?: (cards: AmbientCard[]) => void
  /** Cached remote holiday years (see HolidayStore); absent or invalid means built-in data only. */
  holidayCache?: unknown
  saveHolidayCache?: (cache: HolidayCache) => void
  automaticAllowed?: () => boolean
  /** The whole applied playlist, rather than only the currently selected slot. */
  plan?: () => InkDisplayPlan
  yuanbaoKey?: () => YuanbaoCredentials | null
  yuanbaoClient?: Pick<YuanbaoClient, 'search'>
  yuanbaoCache?: unknown
  saveYuanbao?: (cache: YuanbaoCache) => void
  saveYuanbaoResponse?: (raw: unknown) => void
  saveYuanbaoDebug?: (topic: string, raw: unknown) => void
}
const day = (now: number) => {
  const d = new Date(now)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}
/** Changes that invalidate fetched content or the selected automatic card. Pacing is separate. */
const SOURCE_FIELDS = [
  'xEnabled',
  'memeEnabled',
  'conceptsEnabled',
  'promptsEnabled',
  'newsEnabled',
  'petEnabled',
  'petId',
  'calendarEnabled',
  'clockEnabled',
  'clockStyle',
  'provider',
  'accounts',
  'keywords',
  'exclude',
  'minLikes',
  'accountMinLikes',
  'memeMinUps',
  'memeCommunity',
] as const satisfies readonly (keyof AmbientConfig)[]
export class AmbientService {
  readonly yuanbao: YuanbaoSource
  private config: AmbientConfig
  private history: AmbientHistory
  private cards: AmbientCard[] = []
  private active: AmbientCard | undefined
  private activeUntil = 0
  private pinnedId: string | undefined
  private clockId: string | undefined
  private manual = false
  private personal: AmbientCard[] = []
  private holidays: HolidayStore
  private timer?: ReturnType<typeof setInterval>
  private collecting = false
  private lastCheckedAt = 0
  private nextCheckAt = 0
  private generation = 0
  private stopped = false
  private errors = { x: '尚未检查', meme: '尚未检查', news: '尚未检查' }
  constructor(private deps: AmbientDependencies) {
    this.config = normalizeAmbient(deps.config)
    this.personal = restorePersonalCards(deps.library, this.now())
    this.holidays = new HolidayStore(deps.holidayCache, deps.saveHolidayCache)
    this.history =
      deps.history &&
      typeof deps.history.day === 'string' &&
      Number.isFinite(deps.history.shown) &&
      Number.isFinite(deps.history.lastShown) &&
      deps.history.seen &&
      typeof deps.history.seen === 'object'
        ? deps.history
        : { day: '', shown: 0, lastShown: 0, seen: {} }
    this.yuanbao = new YuanbaoSource({
      config: () => this.config,
      now: () => this.now(),
      credentials: deps.yuanbaoKey ?? (() => null),
      client: deps.yuanbaoClient,
      cache: deps.yuanbaoCache,
      holidays: () => this.holidays.table(),
      hasYear: (year) => this.holidays.hasYear(year),
      scheduledAllowed: () =>
        this.history.day !== day(this.now()) || this.history.shown < this.config.dailyLimit,
      save: deps.saveYuanbao ?? (() => {}),
      saveLastResponse: deps.saveYuanbaoResponse,
      saveDebugResponse: deps.saveYuanbaoDebug,
      changed: () => this.changed(),
    })
  }
  private now() {
    return this.deps.now?.() ?? Date.now()
  }
  private changed() {
    try {
      this.deps.changed()
    } catch {
      /* A closing view must not interrupt agent status handling. */
    }
  }
  private persist() {
    this.deps.save(this.config, this.history)
  }
  private resetDay() {
    const now = this.now()
    const today = day(now)
    const dayChanged = today !== this.history.day
    if (dayChanged) {
      this.history.day = today
      this.history.shown = 0
      this.history.xRequests = 0
    }
    const entries = Object.entries(this.history.seen)
    if (dayChanged || entries.length > 512) {
      this.history.seen = Object.fromEntries(
        entries.filter(([, t]) => Number.isFinite(t) && t > now - 7 * 86400000).slice(-512),
      )
    }
  }
  start() {
    this.stopped = false
    this.yuanbao.start()
    this.deps.plugins?.start()
    this.timer ??= setInterval(() => this.tick(), 15000)
    this.timer.unref?.()
    this.tick()
  }
  stop() {
    this.stopped = true
    this.yuanbao.stop()
    this.deps.plugins?.stop()
    this.generation++
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }
  getConfig() {
    return this.config
  }
  configure(input: unknown) {
    const prepared = this.prepareConfiguration(input)
    prepared.save()
    prepared.commit()
    this.changed()
    return this.snapshot()
  }
  prepareConfiguration(input: unknown) {
    const config = normalizeAmbient(input)
    const previous = this.config
    const sourceChanged = SOURCE_FIELDS.some(
      (field) => JSON.stringify(config[field]) !== JSON.stringify(previous[field]),
    )
    return {
      save: () => this.deps.save(config, this.history),
      rollback: () => this.deps.save(previous, this.history),
      commit: () => {
        this.config = config
        if (sourceChanged) {
          this.generation++
          this.cards = []
          if (!this.manual && this.active?.kind !== 'life' && this.active?.kind !== 'search')
            this.active = undefined
          this.nextCheckAt = 0
        }
      },
    }
  }
  /** A hidden manual card keeps its original deadline and resumes if the alert clears. */
  temporaryInk(): { title: string; until: number } | null {
    if (
      !this.manual ||
      !this.active ||
      this.activeUntil <= this.now() ||
      this.active.expiresAt <= this.now()
    )
      return null
    return {
      title: inkCardTitle(this.active),
      until: Math.min(this.activeUntil, this.active.expiresAt),
    }
  }
  nextAutoAt(): number | null {
    this.resetDay()
    const config = this.config,
      now = this.now(),
      plan = this.deps.plan?.()
    if (
      !config.enabled ||
      this.history.shown >= config.dailyLimit ||
      (plan && (plan.mode !== 'cycle' || !plan.items.includes('ambient'))) ||
      (!plan && this.deps.automaticAllowed?.() === false)
    )
      return null
    const reason = pauseReason(config, this.deps.status(), now)
    if (reason && reason !== '安静时段') return null // A user's next action or idle time cannot be predicted.
    const end = new Date(now)
    end.setHours(24, 0, 0, 0)
    let at = Math.max(
      now,
      this.history.lastShown ? this.history.lastShown + config.gapMinutes * 60000 : now,
    )
    if (this.active && this.activeUntil > now) at = Math.max(at, this.activeUntil)
    while (at < end.getTime()) {
      if (inQuietHours(config, at)) {
        const resume = new Date(at)
        resume.setHours(config.quietEnd, 0, 0, 0)
        if (resume.getTime() <= at) resume.setDate(resume.getDate() + 1)
        at = resume.getTime()
      } else if (plan && inkFeatureAt(plan, at) !== 'ambient') {
        const dwell = plan.intervalMinutes * 60000
        at = (Math.floor(at / dwell) + 1) * dwell
      } else {
        return this.allCards().some(
          (card) =>
            qualifies(card, config, at) &&
            !this.history.seen[card.id] &&
            !this.history.seen[contentKey(card)],
        )
          ? at
          : null
      }
    }
    return null
  }
  snapshot(): AmbientSnapshot {
    this.resetDay()
    return {
      config: this.config,
      hasKey: Boolean(this.deps.key(this.config.provider)),
      collecting: this.collecting,
      lastCheckedAt: this.lastCheckedAt,
      nextCheckAt: this.nextCheckAt,
      nextAutoAt: this.nextAutoAt(),
      sourceStatus: {
        x: !this.config.xEnabled
          ? '已关闭'
          : !this.deps.key(this.config.provider)
            ? '待配置 API 密钥'
            : (this.history.xRequests ?? 0) >= this.config.dailyRequestLimit
              ? '今日 X 检查已达上限'
              : this.errors.x,
        meme: !this.config.memeEnabled ? '已关闭' : this.errors.meme,
        news: !this.config.newsEnabled ? '已关闭' : this.errors.news,
      },
      cards: this.allCards(),
      ...this.calendarNext(),
      activeId: this.current()?.id ?? null,
      shownToday: this.history.shown,
      xRequestsToday: this.history.xRequests ?? 0,
      yuanbao: this.yuanbao.snapshot(),
      pausedReason:
        (this.pinnedCard()
          ? '节目单正在指定显示该内容'
          : this.deps.automaticAllowed?.() === false
            ? '节目单当前为工作画面时段；仍可临时展示'
            : '') ||
        pauseReason(this.config, this.deps.status(), this.now()) ||
        (this.history.shown >= this.config.dailyLimit ? '今日展示已达上限' : '') ||
        (!this.current() &&
        this.history.lastShown &&
        this.now() - this.history.lastShown < this.config.gapMinutes * 60000
          ? '展示间隔中，稍后自动展示'
          : ''),
    }
  }
  /**
   * The card the playlist pins in single mode: one plugin's cards. A pet is the pet chosen on the
   * plugin page, resolved to its current mood; the calendar is today's and the clock is the chosen
   * face at the current time. Other plugins step through
   * their cards once per playlist interval. A switched-off plugin pins nothing (the device then
   * keeps the work screen and the status says why). It is an explicit user choice, so it is sent
   * as `manual` and is never paused.
   */
  pinnedCard(): AmbientCard | undefined {
    const plan = this.deps.plan?.()
    if (plan?.mode !== 'single') return undefined
    const pin = inkPinPlugin(plan.fixed)
    if (!pin) return undefined
    const cards = this.allCards()
    if (pin.source === 'platform')
      return this.rotate(
        cards.filter((card) => card.kind === 'plugin' && card.plugin?.id === pin.id),
        plan.intervalMinutes,
      )
    if (!ambientPluginEnabled(pin.id, this.config)) return undefined
    if (pin.id === 'calendar') return this.resolveCard('calendar:', cards)
    if (pin.id === 'pet') {
      const pets = cards.filter((card) => card.kind === 'pet')
      return pets.find((card) => card.pet?.id === this.config.petId) ?? pets[0]
    }
    if (pin.id === 'clock')
      return cards.find((card) => card.clock?.style === this.config.clockStyle)
    return this.rotate(
      cards.filter((card) => ambientCardCategory(card) === pin.id),
      plan.intervalMinutes,
    )
  }
  /** Why a pinned plugin shows nothing, for the status line; '' when it shows a card. */
  pinnedProblem(): string {
    const plan = this.deps.plan?.()
    const pin = plan?.mode === 'single' ? inkPinPlugin(plan.fixed) : undefined
    if (!pin || this.pinnedCard()) return ''
    if (pin.source === 'local' && !ambientPluginEnabled(pin.id, this.config))
      return '指定的插件已关闭'
    return '指定的插件暂无内容'
  }
  /** One card per interval, in a stable order, so a pinned plugin changes at the chosen pace. */
  private rotate(cards: AmbientCard[], intervalMinutes: number): AmbientCard | undefined {
    if (!cards.length) return undefined
    const ordered = [...cards].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    const slot = Math.floor(this.now() / (intervalMinutes * 60000))
    return ordered[slot % ordered.length]
  }
  current(
    status = this.deps.status(),
  ): (AmbientCard & { manual?: true; pinned?: true }) | undefined {
    if (this.active?.kind === 'plugin') {
      this.active = this.deps.plugins?.cards().find((card) => card.id === this.active?.id)
      if (!this.active) this.manual = false
    }
    // A clock on screen moves on with the time instead of freezing at the moment it was shown.
    if (this.active?.kind === 'clock')
      this.active = this.resolveCard(this.active.id, this.clockCards()) ?? this.active
    const live = this.active && this.activeUntil > this.now() && this.active.expiresAt > this.now()
    // A temporary display is an explicit request: it always shows, whatever the agents are doing.
    if (live && this.manual) return { ...this.yuanbao.present(this.active!), manual: true }
    const pinned = this.pinnedCard()
    if (pinned) return { ...this.yuanbao.present(pinned), manual: true, pinned: true }
    return live &&
      !pauseReason(this.config, status, this.now()) &&
      this.deps.automaticAllowed?.() !== false &&
      ((this.active!.kind !== 'life' && this.active!.kind !== 'search') ||
        (qualifies(this.active!, this.config, this.now()) && this.yuanbao.accepts(this.active!)))
      ? this.yuanbao.present(this.active!)
      : undefined
  }
  private allCards(): AmbientCard[] {
    // Pets and the calendar are always listed for manual display; `qualifies` gates only the
    // automatic showing. The calendar comes first so a day's first colour card is the date.
    return [
      ...this.personal,
      ...this.cards,
      ...this.yuanbao.cards(),
      ...(this.deps.plugins?.cards() ?? []),
      ...this.calendarCards(),
      ...petCards(this.deps.status(), this.now()),
      ...this.clockCards(),
      ...builtinCards(this.now()),
    ].filter(
      (c, index, all) => c.expiresAt > this.now() && all.findIndex((o) => o.id === c.id) === index,
    )
  }
  private calendarCards(): AmbientCard[] {
    try {
      return [this.holidays.card(this.now())]
    } catch {
      return [] // A clock outside 1900-2100 must not take the whole page down.
    }
  }
  private clockCards(): AmbientCard[] {
    try {
      return clockCards(this.config, this.now(), this.holidays.table(), this.holidays.version)
    } catch {
      return [] // The caption uses the same 1900-2100 calendar.
    }
  }
  private calendarNext() {
    try {
      const next = this.holidays.next(this.now())
      return next ? { calendarNext: next } : {}
    } catch {
      return {}
    }
  }
  /** Once a day per year, from the first tick; failures are silent and the built-in table stays. */
  private syncHolidays() {
    if (!this.config.calendarEnabled) return
    void this.holidays
      .sync(this.now(), this.deps.request, () => !this.stopped)
      .then((changed) => {
        if (changed && !this.stopped) this.changed()
      })
      .catch(() => undefined)
  }
  addPersonal(kind: 'note' | 'image', input: unknown, imageHex?: string, red?: unknown) {
    const card = personalCard(kind, input, this.now(), imageHex, red)
    const next = [card, ...this.personal.filter((c) => c.id !== card.id)].slice(0, 8)
    this.deps.saveLibrary?.(next)
    this.personal = next
    this.changed()
    return card
  }
  removePersonal(id: unknown) {
    const next = this.personal.filter((c) => c.id !== id)
    this.deps.saveLibrary?.(next)
    this.personal = next
    if (this.active?.id === id) this.active = undefined
    this.changed()
    return this.snapshot()
  }
  /**
   * Find a card by id. Pet ids carry the mood, which can change while a page is open (quota,
   * work, or the clock), so a pet id that no longer exists resolves to that pet's current card;
   * a calendar id from yesterday resolves to today's calendar, and a clock id to that face now.
   */
  resolveCard(id: unknown, cards = this.allCards()): AmbientCard | undefined {
    const exact = cards.find((c) => c.id === id)
    if (exact || typeof id !== 'string') return exact
    if (id.startsWith('calendar:')) return cards.find((c) => c.kind === 'calendar')
    const face = /^clock:([a-z]+):/.exec(id)?.[1]
    if (face) return cards.find((c) => c.clock?.style === face)
    const pet = /^pet:([a-z]+):/.exec(id)?.[1]
    return pet ? cards.find((c) => c.pet?.id === pet) : undefined
  }
  /** Explicit display covers every agent alert, without acknowledging any of them. */
  showManual(id: unknown) {
    const card = this.resolveCard(id)
    if (!card) throw new Error('内容已过期，请重新选择')
    this.active = card
    this.manual = true
    this.activeUntil = this.now() + INK_TEMPORARY_MINUTES * 60000
    this.changed()
    return this.snapshot()
  }
  dismiss() {
    this.active = undefined
    this.activeUntil = 0
    this.manual = false
    this.changed()
    return this.snapshot()
  }
  dismissTemporary() {
    return this.manual ? this.dismiss() : this.snapshot()
  }
  show(id?: string) {
    this.resetDay()
    if (
      this.deps.automaticAllowed?.() === false ||
      pauseReason(this.config, this.deps.status(), this.now()) ||
      this.history.shown >= this.config.dailyLimit ||
      this.now() - this.history.lastShown < this.config.gapMinutes * 60000
    )
      return this.snapshot()
    const available = this.allCards().filter(
      (c) =>
        (!id || c.id === id) &&
        qualifies(c, this.config, this.now()) &&
        !this.history.seen[c.id] &&
        !this.history.seen[contentKey(c)],
    )
    const card = available.find((c) => c.kind !== this.history.lastKind) ?? available[0]
    if (!card) return this.snapshot()
    const previous = structuredClone(this.history)
    this.history.seen[card.id] = this.history.seen[contentKey(card)] = this.now()
    this.history.shown++
    this.history.lastShown = this.now()
    this.history.lastKind = card.kind
    try {
      this.persist()
    } catch {
      this.history = previous
      return this.snapshot()
    }
    this.active = card
    this.manual = false
    this.activeUntil = this.now() + this.config.displayMinutes * 60000
    this.changed()
    return this.snapshot()
  }
  tick() {
    if (this.stopped) return
    this.resetDay()
    this.syncHolidays()
    // A pinned pet changes mood, a pinned plugin steps on and the clock moves; tell the device and
    // the plugin page when they do.
    const pinnedId = this.pinnedCard()?.id
    const clockId =
      this.config.clockEnabled || this.active?.kind === 'clock'
        ? this.clockCards()[0]?.id
        : undefined
    if (pinnedId !== this.pinnedId || clockId !== this.clockId) {
      this.pinnedId = pinnedId
      this.clockId = clockId
      this.changed()
    }
    if (
      this.active &&
      (this.activeUntil <= this.now() ||
        this.active.expiresAt <= this.now() ||
        (!this.manual && !this.current()))
    ) {
      this.active = undefined
      this.manual = false
      this.activeUntil = 0
      this.changed()
    }
    if (
      !this.config.enabled ||
      this.history.shown >= this.config.dailyLimit ||
      pauseReason(this.config, this.deps.status(), this.now()) === '安静时段'
    )
      return
    void this.yuanbao.tick()
    if (this.now() >= this.nextCheckAt) void this.refresh()
    if (!this.active) this.show()
  }
  async refresh(manual = false): Promise<AmbientSnapshot> {
    if (
      (!this.config.enabled && !manual) ||
      this.collecting ||
      this.stopped ||
      this.now() < this.lastCheckedAt + 60000
    )
      return this.snapshot()
    const config = this.config,
      generation = this.generation,
      now = this.now()
    this.collecting = true
    this.lastCheckedAt = now
    this.nextCheckAt = now + config.pollMinutes * 60000
    this.changed()
    try {
      this.resetDay()
      let fetchX =
        config.xEnabled &&
        config.accounts.length > 0 &&
        Boolean(this.deps.key(config.provider)) &&
        (this.history.xRequests ?? 0) < config.dailyRequestLimit
      if (fetchX) {
        const previous = this.history.xRequests ?? 0
        this.history.xRequests = previous + 1
        try {
          this.persist()
        } catch {
          this.history.xRequests = previous
          fetchX = false
          this.errors.x = '本地记录无法保存，已暂停付费检查'
        }
      }
      const results = await Promise.allSettled([
        fetchX
          ? collectX(config, this.deps.key(config.provider), now, this.deps.request)
          : Promise.resolve([]),
        config.memeEnabled ? collectMemes(config, now, this.deps.request) : Promise.resolve([]),
        config.newsEnabled ? collectNews(now, this.deps.request) : Promise.resolve([]),
      ])
      if (generation !== this.generation || this.stopped) return this.snapshot()
      const incoming: AmbientCard[] = []
      for (const [index, result] of results.entries()) {
        const source = index === 0 ? 'x' : index === 1 ? 'meme' : 'news'
        if (source === 'x' && !fetchX) continue
        if (result.status === 'rejected') {
          this.errors[source] =
            result.reason instanceof Error &&
            /^(访问被拒绝|来源限流|来源暂不可用|数据源返回|X 返回|meme 来源)/.test(
              result.reason.message,
            )
              ? result.reason.message
              : '连接失败，稍后自动重试'
          continue
        }
        const filtered = result.value.filter(
          (c) =>
            qualifies(c, config, now) &&
            !this.history.seen[c.id] &&
            !this.history.seen[contentKey(c)],
        )
        this.errors[source] = filtered.length
          ? `找到 ${filtered.length} 条候选`
          : '本轮没有合适内容'
        incoming.push(...filtered)
      }
      const unique = new Map<string, AmbientCard>()
      for (const card of [...this.cards, ...incoming].filter(
        (c) =>
          qualifies(c, config, now) &&
          (c.id === this.active?.id ||
            (!this.history.seen[c.id] && !this.history.seen[contentKey(c)])),
      ))
        unique.set(contentKey(card), card)
      // The same post can come back with new text or score: one card per id, keeping a prepared image.
      const byId = new Map<string, AmbientCard>()
      for (const card of unique.values()) {
        const earlier = byId.get(card.id)
        byId.set(
          card.id,
          earlier?.imageHex && !card.imageHex ? { ...card, imageHex: earlier.imageHex } : card,
        )
      }
      const candidates = [...byId.values()]
        .sort(
          (a, b) =>
            b.score /
              (b.kind === 'x'
                ? Math.max(1, xMinimumLikes(config, b.source))
                : Math.max(1, config.memeMinUps)) -
            a.score /
              (a.kind === 'x'
                ? Math.max(1, xMinimumLikes(config, a.source))
                : Math.max(1, config.memeMinUps)),
        )
        .slice(0, 12)
      let imagesPrepared = 0
      for (const card of candidates.filter((c) => c.kind === 'meme' && !c.imageHex).slice(0, 3)) {
        try {
          card.imageHex = await this.deps.image(card.imageUrl!)
          if (++imagesPrepared === 2) break
        } catch {
          this.errors.meme = '图片读取失败，稍后重试'
        }
      }
      if (imagesPrepared) this.errors.meme = `已准备 ${imagesPrepared} 张图片`
      if (generation === this.generation && !this.stopped)
        this.cards = candidates.filter((c) => c.kind !== 'meme' || c.imageHex)
    } finally {
      this.collecting = false
      if (!this.stopped) this.changed()
    }
    if (generation === this.generation && !this.stopped && !this.active) this.show()
    return this.snapshot()
  }
}
