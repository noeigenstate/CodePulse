import {
  INK_CYCLE_MAX_MINUTES,
  INK_CYCLE_MIN_MINUTES,
  inkPinPlugin,
  isInkPinTarget,
  type DeviceDisplayConfig,
  type InkDisplayMode,
  type InkDisplayPlan,
} from '@codepulse/shared'

/** Switching mode keeps the other mode's settings, so switching back restores them. */
export function selectInkMode(plan: InkDisplayPlan, mode: string): InkDisplayPlan {
  return mode === 'single' || mode === 'cycle' ? { ...plan, mode: mode as InkDisplayMode } : plan
}

function intervalFrom(input: string | number): number | undefined {
  const value = Math.round(Number(input))
  if (!Number.isFinite(value) || String(input).trim() === '') return undefined
  return Math.min(INK_CYCLE_MAX_MINUTES, Math.max(INK_CYCLE_MIN_MINUTES, value))
}

/** Whole minutes typed by the user; out-of-range values are clamped, non-numbers ignored. */
export function setInkInterval(plan: InkDisplayPlan, input: string | number): InkDisplayPlan {
  const intervalMinutes = intervalFrom(input)
  return intervalMinutes === undefined ? plan : { ...plan, mode: 'cycle', intervalMinutes }
}

/** The same minutes, as the pace at which a pinned plugin steps through its cards. */
export function setInkPinInterval(plan: InkDisplayPlan, input: string | number): InkDisplayPlan {
  const intervalMinutes = intervalFrom(input)
  return intervalMinutes === undefined ? plan : { ...plan, mode: 'single', intervalMinutes }
}

export function setInkPin(plan: InkDisplayPlan, target: string): InkDisplayPlan {
  return isInkPinTarget(target) ? { ...plan, mode: 'single', fixed: target } : plan
}

/** First level of 指定显示: a page of its own, or one plugin. */
export type InkPinKind = 'work' | 'todos' | 'plugin'
export function inkPinKind(plan: InkDisplayPlan): InkPinKind {
  return inkPinPlugin(plan.fixed) ? 'plugin' : plan.fixed === 'todos' ? 'todos' : 'work'
}

/**
 * Choosing 「插件」 keeps the pinned plugin when there is one, else pins the first plugin that is
 * on. With none on the plan is unchanged and the page explains where to turn one on.
 */
export function setInkPinKind(
  plan: InkDisplayPlan,
  kind: string,
  plugins: readonly string[],
): InkDisplayPlan {
  if (kind === 'work' || kind === 'todos') return setInkPin(plan, kind)
  if (kind !== 'plugin') return plan
  if (inkPinPlugin(plan.fixed)) return { ...plan, mode: 'single' }
  return plugins[0] ? setInkPin(plan, plugins[0]) : plan
}

/** Pets, the calendar and the clock are one card; other pinned plugins step through their cards. */
export function inkPinRotates(plan: Pick<InkDisplayPlan, 'fixed'>): boolean {
  const plugin = inkPinPlugin(plan.fixed)
  return (
    Boolean(plugin) &&
    !(plugin!.source === 'local' && ['pet', 'calendar', 'clock'].includes(plugin!.id))
  )
}

export function inkControlChanges(
  plan: InkDisplayPlan,
  display: DeviceDisplayConfig,
  savedPlan: InkDisplayPlan,
  savedDisplay?: DeviceDisplayConfig,
): string[] {
  return [
    ...(['ambient', 'todos'] as const).filter(
      (item) => plan.items.includes(item) !== savedPlan.items.includes(item),
    ),
    ...(plan.mode !== savedPlan.mode ||
    ((plan.mode === 'cycle' || inkPinRotates(plan)) &&
      plan.intervalMinutes !== savedPlan.intervalMinutes) ||
    (plan.mode === 'single' && plan.fixed !== savedPlan.fixed)
      ? ['playback']
      : []),
    ...(savedDisplay && JSON.stringify(display) !== JSON.stringify(savedDisplay)
      ? ['display']
      : []),
  ]
}

export interface InkBaseline {
  plan: InkDisplayPlan
  display: DeviceDisplayConfig
}

/**
 * The offline baseline: what the device last had. While a device is connected it follows the saved
 * state; once it is gone the baseline stays put (or, if the page opened offline, is taken from the
 * first saved state), so offline changes that auto-apply are still counted until the device
 * connects or the changes return to the baseline.
 */
export function nextInkBaseline(
  previous: InkBaseline | undefined,
  state: {
    connected: boolean
    saving: boolean
    plan: InkDisplayPlan
    display?: DeviceDisplayConfig
  },
): InkBaseline | undefined {
  if (!state.display) return previous
  if (state.connected) return state.saving ? previous : { plan: state.plan, display: state.display }
  return previous ?? { plan: state.plan, display: state.display }
}
