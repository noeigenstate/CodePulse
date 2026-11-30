import type { PluginListing } from '@codepulse/shared'
import type { InstallRow } from './api'

/** The desktop's 插件市场 tab embeds the page: it draws its own title and lists installs natively. */
export const EMBEDDED = new URLSearchParams(location.search).get('embed') === 'desktop'

/** A page of the full site, for links that leave the embedded catalog for the browser. */
export function sitePage(hash: string): string {
  const url = new URL(location.href)
  url.searchParams.delete('embed')
  url.hash = hash
  return url.href
}

export const SIGN_IN_HINT = '在 CodePulse 桌面端打开以安装'

/** Catalog and install state every page works from, loaded once by the shell. */
export interface Store {
  plugins: PluginListing[]
  installs: InstallRow[]
  /** True when the page was opened from the desktop and so may change installs. */
  signedIn: boolean
  /** Runs an install change, refreshes the list, tells the desktop and shows `message`. */
  change(action: () => Promise<unknown>, message: string): Promise<void>
}
