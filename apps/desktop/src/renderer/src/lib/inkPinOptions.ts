import {
  inkPinPlugin,
  inkPinTarget,
  type AmbientSnapshot,
  type ClientInstalledPlugin,
  type InkPinTarget,
} from '@codepulse/shared'
import type { Locale } from './i18n.js'
import { inkPinName } from './inkStatusText.js'
import { localPluginRows } from './localPlugins.js'

export interface InkPinOption {
  target: InkPinTarget
  name: string
  /** The pinned plugin was switched off or uninstalled after it was chosen. */
  off?: true
}

/** Installed platform plugin names, for status lines that only know the pinned id. */
export function platformPluginNames(
  installs: readonly ClientInstalledPlugin[],
): Record<string, string> {
  return Object.fromEntries(
    installs.map((install) => [install.pluginId, install.plugin?.name ?? install.pluginId]),
  )
}

/**
 * Second level of 指定显示 → 插件: only plugins that are on, in plugin-page order (本机 first, then
 * 平台). 「我的图片与便签」 has no switch and is listed once it holds something. A pinned plugin that
 * is no longer on stays listed, marked, so the choice on screen is never a silent fallback.
 */
export function inkPinPluginOptions(input: {
  snapshot: AmbientSnapshot | undefined
  installs: readonly ClientInstalledPlugin[]
  current: InkPinTarget
  locale: Locale
}): InkPinOption[] {
  const { snapshot, installs, current, locale } = input
  const names = platformPluginNames(installs)
  const options: InkPinOption[] = []
  if (snapshot) {
    for (const row of localPluginRows(snapshot, snapshot.config)) {
      const on = row.category === 'local' ? row.count > 0 : row.enabled === true
      if (!on) continue
      const target = inkPinTarget({ source: 'local', id: row.category })
      options.push({ target, name: inkPinName(target, locale, names) })
    }
  }
  for (const install of installs) {
    if (!install.enabled || !install.plugin) continue
    const target = inkPinTarget({ source: 'platform', id: install.pluginId })
    options.push({ target, name: inkPinName(target, locale, names) })
  }
  if (inkPinPlugin(current) && !options.some((option) => option.target === current)) {
    const name = inkPinName(current, locale, names)
    options.push({
      target: current,
      name: locale === 'zh' ? `${name}（已关闭）` : `${name} (off)`,
      off: true,
    })
  }
  return options
}
