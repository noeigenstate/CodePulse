import { inkPinFeature, type InkDisplayPlan, type InkFeatureId } from '@codepulse/shared'
export function inkFeatureAt(plan: InkDisplayPlan, now: number): InkFeatureId {
  if (plan.mode === 'single') return inkPinFeature(plan.fixed)
  return plan.items[Math.floor(now / (plan.intervalMinutes * 60000)) % plan.items.length] ?? 'work'
}
/** Automatic desk content runs only while cycling; a pinned card is shown by the ambient service. */
export function inkAllowsAmbient(plan: InkDisplayPlan, now: number): boolean {
  return plan.mode === 'cycle' && inkFeatureAt(plan, now) === 'ambient'
}
