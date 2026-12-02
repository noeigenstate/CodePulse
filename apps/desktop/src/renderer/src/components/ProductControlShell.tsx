import { Suspense, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import type { StatusSnapshot } from '@codepulse/shared'
import { TARGET_NAMES, type ProductNavigation } from './ProductFrame.js'
import type { DeviceProvisioningCopy, Locale } from '../lib/i18n.js'
import type { CliToolType } from '../lib/dashboardSettings.js'
import { useInkStatus } from '../lib/useInkStatus.js'
import { PageHeader } from './PageHeader.js'
import type { HudWorkspaceProps } from './HudWorkspace.js'
import type { InkControlWorkspaceProps } from './InkControlWorkspace.js'
import './product-control.css'

type CliVisibility = Record<CliToolType, boolean>

export interface ProductControlShellProps {
  product: ProductNavigation
  locale: Locale
  deviceCopy: DeviceProvisioningCopy
  snapshot?: StatusSnapshot
  desktopPreview: ReactNode
  active: boolean
  cliVisibility?: CliVisibility
  HudView: ComponentType<HudWorkspaceProps>
  InkView: ComponentType<InkControlWorkspaceProps>
}

export function ProductControlShell({
  product,
  locale,
  deviceCopy,
  desktopPreview,
  active,
  cliVisibility,
  HudView,
  InkView,
}: ProductControlShellProps): JSX.Element {
  const zh = locale === 'zh',
    target = product.target
  const ink = useInkStatus(active && target === 'ink')
  const [visited, setVisited] = useState(new Set([target]))
  const desktopContent = useRef(desktopPreview)
  if (active && target === 'desktop') desktopContent.current = desktopPreview
  useEffect(() => {
    setVisited((previous) => (previous.has(target) ? previous : new Set([...previous, target])))
  }, [target])
  return (
    <div className={`product-scroll product-control${target === 'desktop' ? ' is-desktop' : ''}`}>
      <PageHeader title={TARGET_NAMES[target][zh ? 0 : 1]} />
      <section
        id="control-panel-desktop"
        aria-label={TARGET_NAMES.desktop[zh ? 0 : 1]}
        hidden={target !== 'desktop'}
        className="product-control-surface"
      >
        {(target === 'desktop' || visited.has('desktop')) && (
          <div className="product-console-live-stage">{desktopContent.current}</div>
        )}
      </section>
      <section
        id="control-panel-hud"
        aria-label={TARGET_NAMES.hud[zh ? 0 : 1]}
        hidden={target !== 'hud'}
        className="product-control-surface"
      >
        {(target === 'hud' || visited.has('hud')) && (
          <Suspense fallback={null}>
            <HudView
              product={product}
              locale={locale}
              active={active && target === 'hud'}
              cliVisibility={cliVisibility}
            />
          </Suspense>
        )}
      </section>
      <section
        id="control-panel-ink"
        aria-label={TARGET_NAMES.ink[zh ? 0 : 1]}
        hidden={target !== 'ink'}
        className="product-control-surface"
      >
        {(target === 'ink' || visited.has('ink')) && (
          <Suspense fallback={null}>
            <InkView
              product={product}
              locale={locale}
              deviceCopy={deviceCopy}
              active={active && target === 'ink'}
              ink={ink}
              cliVisibility={cliVisibility}
            />
          </Suspense>
        )}
      </section>
    </div>
  )
}
