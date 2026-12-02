import type { ReactNode } from 'react'
import type { StatusSnapshot } from '@codepulse/shared'
import type { ProductNavigation } from './ProductFrame.js'
import type { DeviceProvisioningCopy, Locale } from '../lib/i18n.js'
import type { CliToolType } from '../lib/dashboardSettings.js'
import { HudWorkspace } from './HudWorkspace.js'
import { InkControlWorkspace } from './InkControlWorkspace.js'
import { ProductControlShell } from './ProductControlShell.js'

export { HudWorkspace } from './HudWorkspace.js'

export function ProductControl(props: {
  product: ProductNavigation
  locale: Locale
  deviceCopy: DeviceProvisioningCopy
  snapshot?: StatusSnapshot
  desktopPreview: ReactNode
  active: boolean
  cliVisibility?: Record<CliToolType, boolean>
}): JSX.Element {
  return <ProductControlShell {...props} HudView={HudWorkspace} InkView={InkControlWorkspace} />
}
