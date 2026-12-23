import {
  inkPinPlugin,
  type InkConnection,
  type InkDisplayPlan,
  type InkFeatureId,
  type InkPinLocalPlugin,
  type InkPinPlugin,
  type InkPinTarget,
  type InkScreenStatus,
} from '@codepulse/shared'
import { CATEGORIES } from './localPlugins.js'
import type { Locale } from './i18n.js'
import { TARGET_NAMES } from './productNavigation.js'

/**
 * Pure wording for the e-ink status of the sidebar's device row. The row renders whatever this
 * returns, so every state (service off / not connected / connected / temporary) is testable
 * without React.
 */
export type InkPillState = 'server-off' | 'disconnected' | 'connected' | 'temporary'

export interface InkPillText {
  state: InkPillState
  /** Hollow = not connected, filled = connected, ring = a temporary display is on or paused. */
  dot: 'hollow' | 'filled' | 'ring'
  /** Bold lead-in: 「墨水屏」 or 「临时展示」. */
  prefix: string
  /** The rest of the visible line, e.g. 「工作画面 · 14:30 插件内容」. */
  label: string
  /** Full detail for the title tooltip (also the base of the aria-label). */
  title: string
  /** Tooltip carried by an ⓘ mark, only when the pill needs one (service off). */
  info: string
  /** The ✕ ends a temporary display. */
  canEnd: boolean
}

const FEATURE_NAMES: Record<InkFeatureId, [string, string]> = {
  work: ['工作画面', 'Work screen'],
  ambient: ['插件内容', 'Plugin content'],
  todos: ['待办与提醒', 'Tasks & reminders'],
}
/** Short names for the one-line pill. */
const SHORT_NAMES: Record<InkFeatureId, [string, string]> = {
  work: ['工作画面', 'Work'],
  ambient: ['插件内容', 'Plugins'],
  todos: ['待办', 'Tasks'],
}

export function inkFeatureName(feature: InkFeatureId, locale: Locale): string {
  return FEATURE_NAMES[feature][locale === 'zh' ? 0 : 1]
}

/** HH:mm in local time. */
const LOCAL_PLUGIN_EN: Record<InkPinLocalPlugin, string> = {
  concept: 'Concept cards',
  prompt: 'Thought experiments',
  pet: 'Pixel pet',
  calendar: 'Calendar',
  clock: 'Clock',
  news: 'Tech discussions',
  social: 'X & memes',
  local: 'My images & notes',
  life: 'Life cards',
  tools: 'Tool updates',
  holiday: 'Holiday notices',
  headlines: 'Headlines',
}
/** The plugin's own name, as on the plugin page; platform plugins need their installed name. */
export function inkPinPluginName(
  plugin: InkPinPlugin,
  locale: Locale,
  platformNames: Readonly<Record<string, string>> = {},
): string {
  if (plugin.source === 'platform')
    return platformNames[plugin.id] ?? (locale === 'zh' ? '平台插件' : 'Platform plugin')
  return locale === 'zh'
    ? (CATEGORIES.find((category) => category.id === plugin.id)?.label ?? plugin.id)
    : LOCAL_PLUGIN_EN[plugin.id]
}
/** Name of what single mode keeps on screen, e.g. 「工作画面」 or 「像素宠物」. */
export function inkPinName(
  target: InkPinTarget,
  locale: Locale,
  platformNames?: Readonly<Record<string, string>>,
): string {
  const plugin = inkPinPlugin(target)
  return plugin
    ? inkPinPluginName(plugin, locale, platformNames)
    : inkFeatureName(target as 'work' | 'todos', locale)
}

export function clockText(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function minutesLeft(at: number, now: number): number {
  return Math.max(0, Math.ceil((at - now) / 60000))
}

/** What the screen is showing now, e.g. 「正在显示：插件内容 · 机会成本」. */
export function showingText(status: InkScreenStatus, locale: Locale): string {
  const zh = locale === 'zh'
  const { showing } = status
  if (showing.kind === 'work') return zh ? '正在显示：工作画面' : 'Showing: work screen'
  if (showing.kind === 'todos') return zh ? '正在显示：待办' : 'Showing: tasks'
  const title = showing.title.trim()
  const label = zh ? '插件内容' : 'Plugin content'
  return `${zh ? '正在显示：' : 'Showing: '}${title ? `${label} · ${title}` : label}`
}

const SERVER_HINT = 'CODEPULSE_DEVICE_SERVER_ENABLED=1'

export function inkPillText(status: InkScreenStatus, now: number, locale: Locale): InkPillText {
  const zh = locale === 'zh'
  const prefix = zh ? '墨水屏' : 'E-paper'
  // Main-process scheduling notes currently have no English counterpart.
  const note = zh ? status.slotNote.trim() : ''
  const withNote = (text: string) => (note ? `${text} · ${note}` : text)
  const short = (feature: InkFeatureId) => SHORT_NAMES[feature][zh ? 0 : 1]
  if (status.connection === 'server-off') {
    const info = zh ? `启动时设置 ${SERVER_HINT}` : `Start with ${SERVER_HINT}`
    const label = zh ? '服务未开启' : 'service off'
    return {
      state: 'server-off',
      dot: 'hollow',
      prefix,
      label,
      title: `${prefix} ${label} · ${info}`,
      info,
      canEnd: false,
    }
  }
  const temporary = status.temporary
  if (temporary) {
    const left = minutesLeft(temporary.until, now)
    // A temporary display that an alert hides still counts down: `showing` is the work screen then.
    const paused = status.showing.kind === 'work'
    const name =
      temporary.title.trim() || (temporary.kind === 'todos' ? short('todos') : short('ambient'))
    const lead = zh ? '临时展示' : 'Temporary'
    const left_ = zh ? `剩 ${left} 分钟` : `${left} min left`
    const label = paused ? (zh ? `已暂停 · ${left_}` : `paused · ${left_}`) : left_
    return {
      state: 'temporary',
      dot: 'ring',
      prefix: lead,
      label,
      title: withNote(`${lead}：${name} · ${label}`),
      info: '',
      canEnd: true,
    }
  }
  if (status.connection === 'disconnected') {
    const label = zh ? '未连接' : 'not connected'
    return {
      state: 'disconnected',
      dot: 'hollow',
      prefix,
      label,
      title: `${prefix} ${label}`,
      info: '',
      canEnd: false,
    }
  }
  const current = short(status.showing.kind === 'work' ? 'work' : status.showing.kind)
  let label: string
  let detail = showingText(status, locale)
  if (status.next) {
    const left = minutesLeft(status.next.at, now)
    label = `${current} · ${clockText(status.next.at)} ${short(status.next.feature)}`
    detail += zh
      ? ` · 下一项：${inkFeatureName(status.next.feature, locale)} ${clockText(status.next.at)}（${left} 分钟后）`
      : ` · Next: ${inkFeatureName(status.next.feature, locale)} ${clockText(status.next.at)} (in ${left} min)`
  } else if (status.mode === 'single') {
    const pin = inkPinName(status.fixed ?? 'work', locale)
    label = zh ? `指定 · ${pin}` : `Pinned · ${pin}`
    detail += zh ? ` · 指定显示${pin}` : ` · Pinned to ${pin}`
  } else {
    label = zh ? '仅工作画面' : 'Work only'
    detail += zh ? ' · 节目单里只有工作画面' : ' · The playlist has only the work screen'
  }
  return {
    state: 'connected',
    dot: 'filled',
    prefix,
    label,
    title: withNote(`${prefix} ${label} · ${detail}`),
    info: '',
    canEnd: false,
  }
}

export interface InkNavText {
  /** Connection shape; display details belong to the accessible name and tooltip. */
  dot: 'hollow' | 'filled'
  state: InkPillState
  /** The connection in one word, for a live region: no countdown, so it never chatters. */
  word: string
  /** Accessible name and tooltip of the device row: the device, then the whole state. */
  name: string
}

const NAV_WORDS: Record<InkConnection, [string, string]> = {
  disconnected: ['未连接', 'not connected'],
  connected: ['已连接', 'connected'],
  'server-off': ['服务未开启', 'service off'],
}

/**
 * Wording for the sidebar's device row, whose state is a mark. Its words live in the row's name
 * and tooltip (the pill's title under the device name) and, as one word, in a live region.
 */
export function inkNavText(status: InkScreenStatus, now: number, locale: Locale): InkNavText {
  const side = locale === 'zh' ? 0 : 1
  const pill = inkPillText(status, now, locale)
  // The pill's lead-in only names the device; a temporary display's title already says what it is.
  const detail =
    pill.state === 'temporary' ? pill.title : pill.title.slice(pill.prefix.length).trim()
  const word = NAV_WORDS[status.connection][side]
  const name =
    pill.state === 'temporary' || status.connection === 'connected' ? `${word} · ${detail}` : detail
  return {
    dot: status.connection === 'connected' ? 'filled' : 'hollow',
    state: pill.state,
    word,
    name: `${TARGET_NAMES.ink[side]}${side === 0 ? '，' : ', '}${name}`,
  }
}

/**
 * Read-only chip on the 插件内容 page: is desk content in the applied playlist? Built from the
 * applied plan (never a draft); when no device is connected the playlist takes effect on connect.
 */
export function inkPlanChip(
  plan: InkDisplayPlan,
  feature: Exclude<InkFeatureId, 'work'>,
  connection: InkConnection | undefined,
  locale: Locale,
): { text: string; included: boolean } {
  const zh = locale === 'zh'
  const later =
    connection === 'connected' ? '' : zh ? '（连接后生效）' : ' (applies once connected)'
  if (plan.mode === 'single') {
    return {
      included: false,
      text:
        (zh
          ? `指定显示 · ${inkPinName(plan.fixed, locale)}`
          : `Pinned · ${inkPinName(plan.fixed, locale)}`) + later,
    }
  }
  if (!plan.items.includes(feature))
    return { included: false, text: zh ? '未加入节目单' : 'Not in the playlist' }
  return {
    included: true,
    text:
      (zh
        ? `轮播中 · 每 ${plan.intervalMinutes} 分钟`
        : `Rotating · every ${plan.intervalMinutes} min`) + later,
  }
}
