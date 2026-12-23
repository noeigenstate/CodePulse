import { isPluginId } from './plugin.js'
/** Legacy routes remain accepted for saved preferences and older tray links. */
export const PRODUCT_VIEWS = [
  'window',
  'overlay',
  'ink',
  'control',
  'work',
  'usage',
  'ambient',
  'plugins',
  'developer',
  'assistant',
  'settings',
  'overview',
  'screen',
] as const
export type ProductView = (typeof PRODUCT_VIEWS)[number]
export type DesktopForm = 'standard' | 'hud'
export type PresentationTarget = 'desktop' | 'hud' | 'ink'
export type DesktopLayout = 'work' | 'usage' | 'board'
export type InkDisplayMode = 'single' | 'cycle'
export type InkFeatureId = 'work' | 'ambient' | 'todos'
/** Whole minutes between playlist slots, chosen by the user. */
export type InkCycleInterval = number
export const INK_CYCLE_MIN_MINUTES = 1
export const INK_CYCLE_MAX_MINUTES = 120
export const INK_CYCLE_DEFAULT_MINUTES = 15
/** Local plugins (插件 › 本机插件) that can be pinned; `todos` is pinned as a page of its own. */
export const INK_PIN_LOCAL_PLUGINS = [
  'concept',
  'prompt',
  'pet',
  'calendar',
  'clock',
  'news',
  'social',
  'local',
  'life',
  'tools',
  'holiday',
  'headlines',
] as const
export type InkPinLocalPlugin = (typeof INK_PIN_LOCAL_PLUGINS)[number]
/**
 * What `single` mode keeps on screen: the work page, the todo page, or one plugin's cards
 * (`plugin:<local id>` or `plugin:platform:<installed plugin id>`). A pinned pet is the pet chosen
 * on the plugin page, so there is one place to pick it.
 */
export type InkPinTarget =
  | 'work'
  | 'todos'
  | `plugin:${InkPinLocalPlugin}`
  | `plugin:platform:${string}`
export type InkPinPlugin =
  | { source: 'local'; id: InkPinLocalPlugin }
  | { source: 'platform'; id: string }
export interface InkDisplayPlan {
  mode: InkDisplayMode
  /** Kept while cycling so switching back restores the user's last pinned page. */
  fixed: InkPinTarget
  items: InkFeatureId[]
  intervalMinutes: InkCycleInterval
}
/** The plugin a target pins, or undefined for the work and todo pages. */
export function inkPinPlugin(target: unknown): InkPinPlugin | undefined {
  if (typeof target !== 'string' || !target.startsWith('plugin:')) return undefined
  const local = target.slice('plugin:'.length)
  if ((INK_PIN_LOCAL_PLUGINS as readonly string[]).includes(local))
    return { source: 'local', id: local as InkPinLocalPlugin }
  const platform = target.slice('plugin:platform:'.length)
  return target.startsWith('plugin:platform:') && isPluginId(platform)
    ? { source: 'platform', id: platform }
    : undefined
}
export function inkPinTarget(plugin: InkPinPlugin): InkPinTarget {
  return plugin.source === 'local' ? `plugin:${plugin.id}` : `plugin:platform:${plugin.id}`
}
export function isInkPinTarget(value: unknown): value is InkPinTarget {
  return value === 'work' || value === 'todos' || inkPinPlugin(value) !== undefined
}
/** Pins saved before plugin pins: `calendar` and `pet:<id>` now pin those plugins. */
function legacyPin(value: unknown): InkPinTarget | undefined {
  if (value === 'calendar') return 'plugin:calendar'
  if (typeof value === 'string' && /^pet:[a-z]+$/.test(value)) return 'plugin:pet'
  return undefined
}
/** The playlist slot a pinned target occupies. */
export function inkPinFeature(target: InkPinTarget): InkFeatureId {
  return target === 'work' || target === 'todos' ? target : 'ambient'
}
export function isInkCycleInterval(value: unknown): value is InkCycleInterval {
  return (
    Number.isInteger(value) &&
    (value as number) >= INK_CYCLE_MIN_MINUTES &&
    (value as number) <= INK_CYCLE_MAX_MINUTES
  )
}
export type HudThemePreference = 'auto' | 'light' | 'dark'
export type HudAttentionStyle = 'steady' | 'breathe' | 'pulse'
export type HudLayoutMode = 'grid' | 'list'
export type HudToolKey = 'codex' | 'claude_code' | 'grok' | 'kimi' | 'antigravity'
/** How the floating HUD presents itself. `panel` is the original card deck. */
export const HUD_SURFACE_STYLES = ['panel', 'island', 'pills', 'edge', 'orb'] as const
export type HudSurfaceStyle = (typeof HUD_SURFACE_STYLES)[number]
/** Top-left corner of the orb in screen coordinates (DIP). */
export interface HudOrbPosition {
  x: number
  y: number
}
/**
 * Compact styles run in a fixed transparent stage window. The renderer draws its
 * surface inside the stage; the anchors say which stage corner the orb sits in.
 */
export interface HudStageInfo {
  style: HudSurfaceStyle
  anchorH: 'left' | 'right'
  anchorV: 'top' | 'bottom'
}
/** `start` and `move` read the cursor in the main process; `end` persists the position. */
export type HudDragPhase = 'start' | 'move' | 'end'
export interface HudAppearanceSettings {
  theme: HudThemePreference
  hudOpacity: number
  attentionEffect: HudAttentionStyle
  hudStyle: HudSurfaceStyle
  /** Show a hidden HUD, without taking focus, when a new alert arrives. */
  autoReveal: boolean
  orbPosition?: HudOrbPosition
  projectLayout: HudLayoutMode
  showUsageStrip: boolean
  resultRetentionMinutes: 10 | 30 | 60 | 120 | 240
  visibleTools: Record<HudToolKey, boolean>
}
export const DEFAULT_INK_PLAN: InkDisplayPlan = {
  mode: 'cycle',
  fixed: 'work',
  items: ['work', 'ambient'],
  intervalMinutes: 15,
}
export const DEFAULT_HUD_SETTINGS: HudAppearanceSettings = {
  theme: 'light',
  hudOpacity: 37,
  attentionEffect: 'steady',
  hudStyle: 'panel',
  autoReveal: false,
  projectLayout: 'list',
  showUsageStrip: true,
  resultRetentionMinutes: 30,
  visibleTools: {
    codex: true,
    claude_code: true,
    grok: true,
    kimi: true,
    antigravity: true,
  },
}
export interface ShellPreferences {
  version: 1
  form: DesktopForm
  view: ProductView
  target: PresentationTarget
  desktopLayout: DesktopLayout
  inkPlan: InkDisplayPlan
  hudSettings: HudAppearanceSettings
}
export interface ShellSnapshot extends ShellPreferences {
  hudAvailable: boolean
  hudVisible: boolean
}
export interface WorkbenchWindowState {
  pinned: boolean
  fullscreen: boolean
}
export function isProductView(value: unknown): value is ProductView {
  return PRODUCT_VIEWS.includes(value as ProductView)
}
export const PRESENTATION_TARGETS: readonly PresentationTarget[] = ['desktop', 'hud', 'ink']
export const SURFACE_VIEWS = ['window', 'overlay', 'ink'] as const
export type SurfaceView = (typeof SURFACE_VIEWS)[number]
const SURFACE_TARGETS: Record<SurfaceView, PresentationTarget> = {
  window: 'desktop',
  overlay: 'hud',
  ink: 'ink',
}
export function isSurfaceView(view: ProductView): view is SurfaceView {
  return SURFACE_VIEWS.includes(view as SurfaceView)
}
export function canonicalProductView(
  view: ProductView,
  target: PresentationTarget = 'desktop',
): ProductView {
  if (view === 'control' || view === 'overview' || view === 'screen' || view === 'work')
    return target === 'hud' ? 'overlay' : target === 'ink' ? 'ink' : 'window'
  return view
}
/** Legacy links retain their selected surface or plugin detail. */
export function productDestination(
  view: ProductView,
  target: PresentationTarget = 'desktop',
): {
  page: SurfaceView | 'usage' | 'plugins' | 'developer' | 'settings'
  pluginId?: 'local:todo'
} {
  if (view === 'plugins' || view === 'ambient' || view === 'assistant')
    return { page: 'plugins', ...(view === 'assistant' ? { pluginId: 'local:todo' as const } : {}) }
  return {
    page: canonicalProductView(view, target) as SurfaceView | 'usage' | 'developer' | 'settings',
  }
}
export function productTargets(view: ProductView): readonly PresentationTarget[] {
  if (view === 'ambient' || view === 'assistant' || view === 'plugins') return ['ink']
  if (view === 'settings' || view === 'usage' || view === 'developer') return []
  return PRESENTATION_TARGETS
}
export function targetForProductView(
  view: ProductView,
  target: PresentationTarget,
): PresentationTarget {
  if (isSurfaceView(view)) return SURFACE_TARGETS[view]
  const allowed = productTargets(view)
  return allowed.length && !allowed.includes(target) ? allowed[0]! : target
}
export function normalizeInkPlan(input: unknown): InkDisplayPlan {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  // Before pins existed, "single" + ambient meant "rotate work and desk content".
  const legacyFixed = value.mode === 'single' && value.fixed === 'ambient'
  const mode: InkDisplayMode = value.mode === 'single' && !legacyFixed ? 'single' : 'cycle'
  const rawItems = Array.isArray(value.items)
    ? value.items.filter(
        (item): item is InkFeatureId => item === 'work' || item === 'ambient' || item === 'todos',
      )
    : (['work', 'ambient'] as InkFeatureId[])
  const items: InkFeatureId[] = legacyFixed
    ? ['work', value.fixed as InkFeatureId]
    : ['work', ...new Set(rawItems.filter((item) => item !== 'work'))]
  const intervalMinutes: InkCycleInterval = isInkCycleInterval(value.intervalMinutes)
    ? value.intervalMinutes
    : INK_CYCLE_DEFAULT_MINUTES
  const fixed: InkPinTarget = isInkPinTarget(value.fixed)
    ? value.fixed
    : (legacyPin(value.fixed) ?? 'work')
  return { mode, fixed, items, intervalMinutes }
}
export function normalizeHudSettings(input: unknown): HudAppearanceSettings {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const tools =
    value.visibleTools && typeof value.visibleTools === 'object'
      ? (value.visibleTools as Record<string, unknown>)
      : {}
  const retention = value.resultRetentionMinutes
  const orb = value.orbPosition as Partial<HudOrbPosition> | null | undefined
  const orbPosition =
    orb && Number.isFinite(orb.x) && Number.isFinite(orb.y)
      ? { x: Math.round(orb.x!), y: Math.round(orb.y!) }
      : undefined
  return {
    theme: value.theme === 'auto' || value.theme === 'dark' ? value.theme : 'light',
    hudOpacity:
      typeof value.hudOpacity === 'number' && Number.isFinite(value.hudOpacity)
        ? Math.min(100, Math.max(20, Math.round(value.hudOpacity)))
        : DEFAULT_HUD_SETTINGS.hudOpacity,
    attentionEffect:
      value.attentionEffect === 'breathe' || value.attentionEffect === 'pulse'
        ? value.attentionEffect
        : 'steady',
    hudStyle: HUD_SURFACE_STYLES.includes(value.hudStyle as HudSurfaceStyle)
      ? (value.hudStyle as HudSurfaceStyle)
      : DEFAULT_HUD_SETTINGS.hudStyle,
    autoReveal: value.autoReveal === true,
    ...(orbPosition ? { orbPosition } : {}),
    projectLayout: value.projectLayout === 'grid' ? 'grid' : 'list',
    showUsageStrip: typeof value.showUsageStrip === 'boolean' ? value.showUsageStrip : true,
    resultRetentionMinutes:
      retention === 10 ||
      retention === 30 ||
      retention === 60 ||
      retention === 120 ||
      retention === 240
        ? retention
        : 30,
    visibleTools: {
      codex: tools.codex !== false,
      claude_code: tools.claude_code !== false,
      grok: tools.grok !== false,
      kimi: tools.kimi !== false,
      antigravity: tools.antigravity !== false,
    },
  }
}
export function normalizeShellPreferences(input: unknown): ShellPreferences {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  const inputView = isProductView(value.view) ? value.view : 'window'
  const target = PRESENTATION_TARGETS.includes(value.target as PresentationTarget)
    ? (value.target as PresentationTarget)
    : 'desktop'
  return {
    version: 1,
    // Legacy startup-form input is accepted, but the client is always the entry point.
    form: 'standard',
    view: canonicalProductView(inputView, target),
    target: targetForProductView(inputView, target),
    desktopLayout:
      value.desktopLayout === 'board' || value.desktopLayout === 'usage'
        ? value.desktopLayout
        : 'work',
    inkPlan: normalizeInkPlan(value.inkPlan),
    hudSettings: normalizeHudSettings(value.hudSettings),
  }
}
