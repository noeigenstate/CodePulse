import { ProductFrame, useProductNavigation } from './components/ProductFrame.js'
import { ProductControlShell } from './components/ProductControlShell.js'
/**
 * Dashboard 根组件。布局包含头部、agent 卡片网格与通知栏，
 * 并驱动高频时钟，使耗时与相对时间保持实时。
 *
 * @module renderer/App

 */
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEvent as ReactUIEvent,
} from 'react'
import {
  formatTokenPercent,
  productDestination,
  isSurfaceView,
  type AgentRuntimeState,
  type AgentType,
  type HudToolKey,
  type TokenPayload,
  type UpdateDownloadProgress,
  type UpdateInfo,
  type UpdateProgressPhase,
  TurnState,
} from '@codepulse/shared'
import { useStore } from './store.js'
import { AgentLogo, CodexLogo } from './components/AgentLogo.js'

const LazyHudWorkspace = lazy(() =>
  import('./components/HudWorkspace.js').then((m) => ({ default: m.HudWorkspace })),
)
const LazyInkControlWorkspace = lazy(() =>
  import('./components/InkControlWorkspace.js').then((m) => ({ default: m.InkControlWorkspace })),
)
const LazyScreenWorkbench = lazy(() =>
  import('./components/ScreenWorkbench.js').then((m) => ({ default: m.ScreenWorkbench })),
)
const LazyUsageDashboard = lazy(() =>
  import('./components/UsageDashboard.js').then((m) => ({ default: m.UsageDashboard })),
)
const LazyPluginManager = lazy(() =>
  import('./components/PluginManager.js').then((m) => ({ default: m.PluginManager })),
)
const LazyPluginStore = lazy(() =>
  import('./components/PluginStore.js').then((m) => ({ default: m.PluginStore })),
)
const LazySettingsDialog = lazy(() =>
  import('./components/SettingsDialog.js').then((m) => ({ default: m.SettingsDialog })),
)
import {
  countVisibleRunningTasks,
  displayAfterMasterOff,
  hudToolsAfterMasterOff,
  isCliVisible,
} from './lib/cliVisibility.js'
import {
  acknowledgeCodexTrust,
  buildAgentSetupReminder,
  dismissAgentSetupReminder,
  readCodexTrustAcknowledged,
  shouldShowAgentSetupReminder,
  type AgentSetupReminder,
} from './lib/codexTrustTutorial.js'
import {
  agentDisplayName,
  buildAgentPanels,
  type AgentPanel,
  type AgentWorkspaceItem,
  type QuotaMeterSource,
} from './lib/displayAgents.js'
import { formatDuration, formatRelative, isLiveState, turnStateStyle } from './lib/format.js'
import { formatModelName } from './lib/modelName.js'
import { installPointerEffects } from './lib/pointerEffects.js'
import {
  formatContextWindowStatus,
  formatProjectDirectoryBadge,
  showsFiveHourQuota,
  visibleRateLimitWindows,
} from './lib/panelFormat.js'
import { formatQuotaReset, weeklyMeterLabel } from './lib/quotaFormat.js'
import {
  latestProjectItem,
  readProjectOrder,
  reconcileProjectOrder,
  writeProjectOrder,
} from './lib/projectOrder.js'
import { useRailCollapsed } from './lib/railPreference.js'
import { useNow } from './lib/useNow.js'
import { useTipDismiss } from './lib/useTipDismiss.js'
import { buildVirtualListLayout, findVirtualListRange } from './lib/virtualList.js'
import {
  applyTheme,
  CLI_TOOL_TYPES,
  millisecondsUntilScheduledThemeChange,
  movePanel,
  readDashboardSettings,
  resolveTheme,
  writeDashboardSettings,
  type CliToolType,
  type DashboardSettings,
  type ThemeMode,
  type ThemePreference,
} from './lib/dashboardSettings.js'
import {
  formatThinkingDepth,
  nextLocale,
  readStoredLocale,
  turnStateLabel,
  uiCopy,
  type Locale,
  type UiCopy,
} from './lib/i18n.js'
import codePulseIcon from './assets/codepulse-icon.svg'
import codePulseIconSmall from './assets/codepulse-icon-small.svg'

/**
 * 应用外壳 Dashboard。
 *
 * @returns 渲染后的 Dashboard。

 */
export function App(): JSX.Element {
  // Select slices so update progress ticks do not force unrelated work.
  const snapshot = useStore((s) => s.snapshot)
  const agents = useStore((s) => s.agents)
  const agentCheckId = useStore((s) => s.agentCheckId)
  const updateInfo = useStore((s) => s.updateInfo)
  const updateInstalling = useStore((s) => s.updateInstalling)
  const updateProgress = useStore((s) => s.updateProgress)
  const updateError = useStore((s) => s.updateError)
  const init = useStore((s) => s.init)
  const ack = useStore((s) => s.ack)
  const dismissUpdate = useStore((s) => s.dismissUpdate)
  const installUpdate = useStore((s) => s.installUpdate)
  const [locale, setLocale] = useState<Locale>(() => readStoredLocale(window.localStorage))
  const [dismissedAgentCheckId, setDismissedAgentCheckId] = useState<number | undefined>()
  const [codexTrustAcknowledged, setCodexTrustAcknowledged] = useState<boolean>(() =>
    readCodexTrustAcknowledged(window.localStorage),
  )
  /** 本地开发数据统计后台（设计稿大屏） */
  const product = useProductNavigation()
  const destination = productDestination(product.view, product.target)
  const standaloneScreen = new URLSearchParams(window.location.search).get('surface') === 'screen'
  // The screen window shares this origin's storage but has no sidebar, so its shortcut stays idle.
  const { platform } = window.codepulse
  const rail = useRailCollapsed(!standaloneScreen, platform)
  useTipDismiss()

  const [dashboardSettings, setDashboardSettings] = useState<DashboardSettings>(() =>
    readDashboardSettings(window.localStorage),
  )
  const [projectOrder, setProjectOrder] = useState<string[]>(() =>
    readProjectOrder(window.localStorage),
  )
  const unorderedPanels = useMemo(() => buildAgentPanels(snapshot.agents), [snapshot.agents])
  const orderedProjects = useMemo(
    () => reconcileProjectOrder(unorderedPanels, projectOrder),
    [projectOrder, unorderedPanels],
  )
  const allPanels = orderedProjects.panels
  const panels = useMemo(
    // Display preferences only filter and order renderer panels; hook delivery and disk sync keep running.
    () =>
      allPanels
        .filter((panel) => isCliVisible(panel.agentType, dashboardSettings.visibleTools))
        .sort(
          (a, b) =>
            dashboardSettings.panelOrder.indexOf(a.agentType) -
            dashboardSettings.panelOrder.indexOf(b.agentType),
        ),
    [allPanels, dashboardSettings.panelOrder, dashboardSettings.visibleTools],
  )
  const allToolsHidden = useMemo(
    () => CLI_TOOL_TYPES.every((tool) => !dashboardSettings.visibleTools[tool]),
    [dashboardSettings.visibleTools],
  )
  const setupReminder = useMemo(() => buildAgentSetupReminder(agents), [agents])
  const copy = useMemo(() => uiCopy(locale), [locale])
  const showSetupReminder = shouldShowAgentSetupReminder(
    setupReminder,
    agentCheckId,
    dismissedAgentCheckId,
    codexTrustAcknowledged,
  )
  const resolvedTheme = useScheduledTheme(dashboardSettings.theme)

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en'
    void window.codepulse.setLocale(locale)
  }, [locale])

  useLayoutEffect(() => {
    // Write before paint so the resolved palette never flashes its opposite color.
    applyTheme(document.documentElement, resolvedTheme)
    void window.codepulse.setWindowTheme(resolvedTheme)
  }, [resolvedTheme])

  useEffect(() => {
    // Storage may be unavailable; the writer deliberately preserves the in-memory selection.
    writeDashboardSettings(window.localStorage, dashboardSettings)
  }, [dashboardSettings])

  useEffect(() => {
    if (standaloneScreen || !orderedProjects.changed) return
    setProjectOrder(orderedProjects.order)
    writeProjectOrder(window.localStorage, orderedProjects.order)
  }, [orderedProjects, standaloneScreen])

  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.storageArea === window.localStorage)
        setDashboardSettings(readDashboardSettings(window.localStorage))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  useEffect(() => init(), [init])
  useEffect(() => installPointerEffects(), [])
  useEffect(() => {
    const root = document.documentElement
    const syncVisibility = (): void => {
      if (document.hidden) root.dataset['windowHidden'] = ''
      else delete root.dataset['windowHidden']
    }
    const setInactive = (inactive: boolean): void => {
      if (inactive) root.dataset['windowInactive'] = ''
      else delete root.dataset['windowInactive']
    }
    const onBlur = (): void => setInactive(true)
    const onFocus = (): void => setInactive(false)
    syncVisibility()
    setInactive(!document.hasFocus())
    document.addEventListener('visibilitychange', syncVisibility)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      delete root.dataset['windowHidden']
      delete root.dataset['windowInactive']
    }
  }, [])

  const changeLocale = useCallback((next: Locale): void => {
    setLocale(next)
    window.localStorage.setItem('codepulse:locale', next)
  }, [])

  const toggleLocale = (): void => {
    setLocale((current) => {
      const next = nextLocale(current)
      window.localStorage.setItem('codepulse:locale', next)
      return next
    })
  }

  const dismissSetupReminder = (): void => {
    setDismissedAgentCheckId(dismissAgentSetupReminder(agentCheckId))
    if (setupReminder.needsCodexTrust) {
      setCodexTrustAcknowledged(acknowledgeCodexTrust(window.localStorage))
    }
  }

  /** Apply one atomic preference update; persistence occurs after React commits the state. */
  const updateDashboardSettings = useCallback(
    (updater: (current: DashboardSettings) => DashboardSettings): void => {
      setDashboardSettings(updater)
    },
    [],
  )

  const setTheme = useCallback(
    (theme: ThemePreference): void => {
      updateDashboardSettings((current) => ({ ...current, theme }))
    },
    [updateDashboardSettings],
  )

  // Settings › 显示的 CLI is the master switch: a tool that is off is also removed from the HUD and the
  // e-ink display. Only ever removes; a tool is never switched on in a surface from here.
  const productRef = useRef(product)
  productRef.current = product
  const visibleToolsRef = useRef(dashboardSettings.visibleTools)
  visibleToolsRef.current = dashboardSettings.visibleTools
  const surfaceQueue = useRef<Promise<void>>(Promise.resolve())
  const reconcileSurfaces = useCallback((visible: DashboardSettings['visibleTools']): void => {
    surfaceQueue.current = surfaceQueue.current.then(async () => {
      try {
        const hud = hudToolsAfterMasterOff(
          productRef.current.shell.hudSettings.visibleTools,
          visible,
        )
        // A partial map on purpose: main merges per key, so only these tools change.
        if (hud)
          await productRef.current.setHudSettings({
            visibleTools: hud as Record<HudToolKey, boolean>,
          })
        const display = displayAfterMasterOff(
          (await window.codepulse.getDeviceDisplay()).config,
          visible,
        )
        if (display) await window.codepulse.setDeviceDisplay(display)
      } catch {
        // The next toggle or launch reconciles again.
      }
    })
  }, [])
  const surfacesReconciled = useRef(false)
  useEffect(() => {
    if (!product.ready || standaloneScreen || surfacesReconciled.current) return
    surfacesReconciled.current = true
    reconcileSurfaces(visibleToolsRef.current)
  }, [product.ready, standaloneScreen, reconcileSurfaces])

  const setToolVisibility = useCallback(
    (tool: CliToolType, visible: boolean): void => {
      updateDashboardSettings((current) => ({
        ...current,
        visibleTools: { ...current.visibleTools, [tool]: visible },
      }))
      if (!visible) reconcileSurfaces({ ...visibleToolsRef.current, [tool]: false })
    },
    [updateDashboardSettings, reconcileSurfaces],
  )

  const reorderPanel = useCallback(
    (source: AgentType, target: AgentType): void => {
      updateDashboardSettings((current) => {
        const panelOrder = movePanel(current.panelOrder, source, target)
        return panelOrder === current.panelOrder ? current : { ...current, panelOrder }
      })
    },
    [updateDashboardSettings],
  )

  const liveConsoleActive = isSurfaceView(destination.page) && product.target === 'desktop'
  const liveConsole = (
    <LiveConsole
      active={liveConsoleActive}
      panels={panels}
      allToolsHidden={allToolsHidden}
      locale={locale}
      copy={copy}
      onAck={(agentType, workspacePath) => ack(agentType, workspacePath)}
      onReorder={reorderPanel}
    />
  )

  const runningTasks = countVisibleRunningTasks(snapshot.agents, dashboardSettings.visibleTools)

  if (standaloneScreen)
    return (
      <div className="app-shell native-workstation h-full text-ink">
        <div className="product-scroll h-full">
          <Suspense fallback={null}>
            <LazyScreenWorkbench copy={copy.settings.deviceProvisioning} standalone />
          </Suspense>
        </div>
      </div>
    )

  return (
    <div className="app-shell native-workstation flex h-full flex-col text-ink">
      <ProductFrame
        product={product}
        locale={locale}
        onLocale={toggleLocale}
        platform={platform}
        titleIcon={codePulseIconSmall}
        runningTasks={runningTasks}
        collapsed={rail.collapsed}
        onToggleRail={rail.toggle}
      >
        <section className="product-page" hidden={!isSurfaceView(destination.page)}>
          <ProductControlShell
            product={product}
            locale={locale}
            deviceCopy={copy.settings.deviceProvisioning}
            active={isSurfaceView(destination.page)}
            snapshot={snapshot}
            desktopPreview={liveConsole}
            cliVisibility={dashboardSettings.visibleTools}
            HudView={LazyHudWorkspace}
            InkView={LazyInkControlWorkspace}
          />
        </section>
        {product.visited.has('usage') && (
          <section className="product-page" hidden={destination.page !== 'usage'}>
            <Suspense fallback={null}>
              <LazyUsageDashboard
                locale={locale}
                copy={copy.usageBoard}
                active={destination.page === 'usage'}
              />
            </Suspense>
          </section>
        )}
        {(['plugins', 'ambient', 'assistant'] as const).some((view) =>
          product.visited.has(view),
        ) && (
          <section className="product-page" hidden={destination.page !== 'plugins'}>
            <Suspense fallback={null}>
              <LazyPluginManager
                active={destination.page === 'plugins'}
                product={product}
                locale={locale}
              />
            </Suspense>
          </section>
        )}
        {product.visited.has('developer') && (
          <section className="product-page" hidden={destination.page !== 'developer'}>
            <Suspense fallback={null}>
              <LazyPluginStore route="#/developer" />
            </Suspense>
          </section>
        )}
        {product.visited.has('settings') && (
          <section className="product-scroll" hidden={product.view !== 'settings'}>
            <Suspense fallback={null}>
              <LazySettingsDialog
                embedded
                active={product.view === 'settings'}
                copy={copy.settings}
                locale={locale}
                onLocaleChange={changeLocale}
                onClose={() => void product.navigate('control')}
                onThemeChange={setTheme}
                onToolVisibilityChange={setToolVisibility}
                theme={dashboardSettings.theme}
                visibleTools={dashboardSettings.visibleTools}
              />
            </Suspense>
          </section>
        )}
      </ProductFrame>
      {showSetupReminder && (
        <AgentSetupReminderModal
          copy={copy}
          reminder={setupReminder}
          onConfirm={dismissSetupReminder}
        />
      )}
      {!showSetupReminder && updateInfo && (
        <UpdateAvailableModal
          copy={copy}
          error={updateError}
          installing={updateInstalling}
          progress={updateProgress}
          onDismiss={dismissUpdate}
          onInstall={installUpdate}
          update={updateInfo}
        />
      )}
    </div>
  )
}

/**
 * Resolves the selected theme and reschedules automatic changes at local 08:00 and 20:00.
 *
 * Refreshing on focus and visibility changes also corrects the palette immediately after
 * sleep or when the system clock changes while the app is hidden.
 *
 * @param preference Persisted user theme selection.
 * @returns Concrete palette currently suitable for the document root.

 */
function useScheduledTheme(preference: ThemePreference): ThemeMode {
  const [, setRefreshVersion] = useState(0)

  useEffect(() => {
    if (preference !== 'auto') return

    let timeoutId: number | undefined
    const scheduleNextChange = (): void => {
      const observedAt = new Date()
      setRefreshVersion((version) => version + 1)
      timeoutId = window.setTimeout(
        scheduleNextChange,
        millisecondsUntilScheduledThemeChange(observedAt),
      )
    }
    const refreshWhenVisible = (): void => {
      if (document.visibilityState !== 'visible') return
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      scheduleNextChange()
    }

    scheduleNextChange()
    document.addEventListener('visibilitychange', refreshWhenVisible)
    window.addEventListener('focus', refreshWhenVisible)
    return () => {
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      window.removeEventListener('focus', refreshWhenVisible)
    }
  }, [preference])

  return resolveTheme(preference)
}

/** 实时三栏控制台主体 + 底栏（与设计稿一致）

 * @param props Component properties.
 * @returns Rendered React element.
*/
function LiveConsole({
  active = true,
  allToolsHidden,
  panels,
  locale,
  copy,
  onAck,
  onReorder,
}: {
  active?: boolean
  allToolsHidden: boolean
  panels: AgentPanel[]
  locale: Locale
  copy: UiCopy
  onAck: (agentType: AgentType, workspacePath?: string) => void
  onReorder: (source: AgentType, target: AgentType) => void
}): JSX.Element {
  const [dragging, setDragging] = useState<AgentType>()
  const [dropTarget, setDropTarget] = useState<AgentType>()
  const endDrag = useCallback((): void => {
    setDragging(undefined)
    setDropTarget(undefined)
  }, [])
  // Stable per drag so memoized panels only re-render when drag state changes.
  const enterPanel = useCallback(
    (agentType: AgentType): void => {
      if (dragging && dragging !== agentType) setDropTarget(agentType)
    },
    [dragging],
  )
  const dropOnPanel = useCallback(
    (agentType: AgentType): void => {
      if (dragging) onReorder(dragging, agentType)
      endDrag()
    },
    [dragging, endDrag, onReorder],
  )

  return (
    <>
      <div className="min-h-0 flex-1 overflow-hidden px-4 pb-3">
        <main className="h-full min-w-0 overflow-x-hidden overflow-y-auto pr-1">
          {panels.length === 0 ? (
            <EmptyDashboard allToolsHidden={allToolsHidden} copy={copy} />
          ) : (
            <div className={`grid h-full items-stretch gap-4 ${panelGridClass(panels.length)}`}>
              {panels.map((panel) => (
                <AgentPanelView
                  key={panel.agentType}
                  active={active}
                  panel={panel}
                  locale={locale}
                  copy={copy}
                  onAck={onAck}
                  dragging={dragging === panel.agentType}
                  dropTarget={dragging !== undefined && dropTarget === panel.agentType}
                  onDragStart={setDragging}
                  onDragEnter={enterPanel}
                  onDrop={dropOnPanel}
                  onDragEnd={endDrag}
                />
              ))}
            </div>
          )}
        </main>
      </div>
    </>
  )
}

/**
 * Computes update available modal.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function UpdateAvailableModal({
  copy,
  update,
  installing,
  progress,
  error,
  onDismiss,
  onInstall,
}: {
  copy: UiCopy
  update: UpdateInfo
  installing: boolean
  progress: UpdateDownloadProgress | undefined
  error: string | undefined
  onDismiss: () => void
  onInstall: () => void
}): JSX.Element {
  const updateCopy = copy.updateAvailable
  const actionText = update.installable ? updateCopy.install : updateCopy.openRelease
  const phase: UpdateProgressPhase = progress?.phase ?? (installing ? 'preparing' : 'preparing')
  const downloadPercent =
    typeof progress?.percent === 'number'
      ? Math.min(100, Math.max(0, progress.percent))
      : phase === 'verifying' || phase === 'launching'
        ? 100
        : undefined
  const downloadDone = downloadPercent === 100 || phase === 'verifying' || phase === 'launching'
  const installActive = phase === 'verifying' || phase === 'launching'
  const installDone = phase === 'launching'
  const installWidth = installDone ? '100%' : installActive ? '55%' : '0%'

  const installingLabel = !installing
    ? actionText
    : phase === 'launching'
      ? updateCopy.phaseLaunching
      : phase === 'verifying'
        ? updateCopy.phaseVerifying
        : typeof downloadPercent === 'number'
          ? updateCopy.downloadingPercent.replace('{percent}', String(downloadPercent))
          : updateCopy.installing

  const downloadStatus =
    phase === 'preparing'
      ? updateCopy.phasePreparing
      : phase === 'downloading'
        ? updateCopy.phaseDownloading
        : downloadDone
          ? '100%'
          : updateCopy.phasePreparing

  const installStatus = installDone
    ? updateCopy.installReady
    : installActive
      ? updateCopy.phaseVerifying
      : updateCopy.installWaiting

  const sizeLabel = formatDownloadSize(progress?.received, progress?.total)

  return (
    <div className="product-window-overlay absolute inset-0 z-50 flex items-center justify-center bg-slate-950/20 px-4 backdrop-blur-sm">
      <section
        aria-modal="true"
        className="liquid-glass w-full max-w-[28rem] p-5 shadow-card-hover"
        role="dialog"
      >
        <div className="flex items-start gap-3">
          <img
            src={codePulseIcon}
            alt=""
            className="h-12 w-12 shrink-0 rounded-full object-contain shadow-soft"
          />
          <div className="min-w-0">
            <h2 className="text-xl font-semibold text-ink">{updateCopy.title}</h2>
            <p className="mt-2 text-sm leading-6 text-ink-500">
              {update.installable ? updateCopy.body : updateCopy.manualBody}
            </p>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2">
          <div className="stat-pill">
            <p className="text-xs font-medium text-ink-500">{updateCopy.currentVersion}</p>
            <p className="mt-1 truncate text-sm font-semibold text-ink">v{update.currentVersion}</p>
          </div>
          <div className="stat-pill border-emerald-200 bg-emerald-50/80">
            <p className="text-xs font-medium text-emerald-700">{updateCopy.latestVersion}</p>
            <p className="mt-1 truncate text-sm font-semibold text-emerald-900">{update.tag}</p>
          </div>
        </div>

        {update.releaseNotes && update.releaseNotes.length > 0 ? (
          <div className="mt-4 rounded-card border border-line bg-white/90 px-3.5 py-3 shadow-soft">
            <p className="text-xs font-semibold text-ink">{updateCopy.whatsNew}</p>
            <ul className="mt-2 max-h-36 space-y-1.5 overflow-y-auto pr-1">
              {update.releaseNotes.map((note) => (
                <li key={note} className="flex gap-2 text-[13px] leading-5 text-ink-700">
                  <span className="mt-2 h-1 w-1 shrink-0 rounded-full bg-brand-codex" aria-hidden />
                  <span className="min-w-0">{note}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {installing && (
          <div className="mt-4 grid gap-3 rounded-card border border-line bg-white/90 px-3.5 py-3 shadow-soft">
            <p className="text-xs font-medium text-ink-500">{updateCopy.downloadingHint}</p>

            {/* 1. Download progress */}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-ink">{updateCopy.stepDownload}</span>
                <span className="tabular-nums font-semibold text-ink-700">
                  {typeof downloadPercent === 'number' ? `${downloadPercent}%` : downloadStatus}
                </span>
              </div>
              <div className="meter-track h-2">
                <div
                  className={`meter-fill brand-codex transition-[width] duration-200 ${
                    typeof downloadPercent === 'number' || downloadDone ? '' : 'animate-pulse'
                  }`}
                  style={{
                    width:
                      typeof downloadPercent === 'number'
                        ? `${Math.max(downloadPercent > 0 ? downloadPercent : 2, downloadPercent === 0 ? 2 : downloadPercent)}%`
                        : installing
                          ? '12%'
                          : '0%',
                  }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] font-medium text-ink-500">
                <span className="truncate">
                  {phase === 'preparing'
                    ? updateCopy.phasePreparing
                    : phase === 'downloading'
                      ? updateCopy.phaseDownloading
                      : downloadDone
                        ? updateCopy.phaseVerifying
                        : updateCopy.phasePreparing}
                </span>
                {sizeLabel ? <span className="shrink-0 tabular-nums">{sizeLabel}</span> : null}
              </div>
            </div>

            {/* 2. Install / launch progress */}
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-ink">{updateCopy.stepInstall}</span>
                <span className="tabular-nums font-semibold text-ink-700">
                  {installDone ? '100%' : installActive ? '…' : '—'}
                </span>
              </div>
              <div className="meter-track h-2">
                <div
                  className={`meter-fill brand-grok transition-[width] duration-300 ${
                    installActive && !installDone ? 'animate-pulse' : ''
                  }`}
                  style={{ width: installWidth }}
                />
              </div>
              <p className="mt-1.5 truncate text-[11px] font-medium text-ink-500">
                {installStatus}
              </p>
            </div>
          </div>
        )}

        {error && (
          <p className="mt-3 rounded-badge border border-red-200 bg-red-50 px-3 py-2 text-sm leading-6 text-red-700">
            {updateCopy.failed} {error}
          </p>
        )}

        <div className="mt-5 grid grid-cols-[0.8fr_1.2fr] gap-2">
          <button
            className="control-btn h-11 justify-center"
            disabled={installing}
            onClick={onDismiss}
          >
            {updateCopy.later}
          </button>
          <button
            className="inline-flex h-11 items-center justify-center rounded-badge bg-ink px-4 text-sm font-semibold text-white shadow-soft transition hover:bg-ink-700 active:translate-y-px disabled:cursor-wait disabled:bg-ink-500"
            disabled={installing}
            onClick={onInstall}
          >
            {installingLabel}
          </button>
        </div>
      </section>
    </div>
  )
}

/**
 * Formats download size.
 * @param received Downloaded byte count.
 * @param total Total download byte count.
 * @returns Localized downloaded and total byte counts.
 */
function formatDownloadSize(
  received: number | undefined,
  total: number | undefined,
): string | undefined {
  if (typeof received !== 'number' || received < 0) return undefined
  if (typeof total === 'number' && total > 0) {
    return `${formatBytes(received)} / ${formatBytes(total)}`
  }
  if (received > 0) return formatBytes(received)
  return undefined
}

/**
 * Formats bytes.
 * @param bytes Byte count to format.
 * @returns Compact human-readable byte count.
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Computes agent setup reminder modal.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function AgentSetupReminderModal({
  copy,
  reminder,
  onConfirm,
}: {
  copy: UiCopy
  reminder: AgentSetupReminder
  onConfirm: () => void
}): JSX.Element {
  const tutorial = copy.codexTrustTutorial
  const setup = copy.agentSetupReminder
  const issues = [
    ...reminder.missingCli.map((agent) => ({
      label: setup.missingCli,
      agent,
    })),
    ...reminder.missingHook.map((agent) => ({
      label: setup.missingHook,
      agent,
    })),
  ]
  return (
    <div className="product-window-overlay absolute inset-0 z-50 flex items-center justify-center bg-slate-950/20 px-4 backdrop-blur-sm">
      <section
        aria-modal="true"
        className="liquid-glass flex max-h-[min(calc(100vh-2rem),42rem)] w-full max-w-[30rem] flex-col overflow-hidden shadow-card-hover"
        role="dialog"
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-5 pr-4">
          <div className="flex items-start gap-3">
            <span className="agent-brand-icon" data-agent="codex">
              <CodexLogo />
            </span>
            <div className="min-w-0">
              <h2 className="text-xl font-semibold text-ink">{setup.title}</h2>
              <p className="mt-2 text-sm leading-6 text-ink-500">{setup.body}</p>
            </div>
          </div>

          <div className="mt-4 grid gap-2 rounded-card border border-line bg-white px-3 py-3 text-sm leading-6 text-ink-700 shadow-soft">
            <p>{setup.firstRunNotice}</p>
            <p>{setup.cleanupNotice}</p>
          </div>

          {issues.length > 0 && (
            <div className="mt-4 grid gap-2.5">
              {issues.map((issue) => (
                <div
                  className="flex items-center justify-between gap-3 rounded-badge border border-line bg-white px-3 py-2.5 text-sm shadow-soft"
                  key={`${issue.agent}:${issue.label}`}
                >
                  <span className="font-medium text-ink-700">{issue.label}</span>
                  <span className="rounded-full bg-ink px-2.5 py-1 text-xs font-semibold text-white">
                    {agentDisplayName(issue.agent)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {reminder.needsCodexTrust && (
            <>
              <div className="mt-4 rounded-card border border-line bg-white px-3 py-3 shadow-soft">
                <h3 className="text-sm font-semibold text-ink">{tutorial.title}</h3>
                <p className="mt-1.5 text-sm leading-6 text-ink-500">{tutorial.body}</p>
              </div>

              <div className="mt-3 rounded-card border border-line bg-white px-3 py-3 shadow-soft">
                <h4 className="text-sm font-semibold text-ink">{tutorial.permissionsTitle}</h4>
                <ul className="mt-2 grid gap-1.5 text-sm leading-6 text-ink-700">
                  {tutorial.permissions.map((permission) => (
                    <li key={permission}>{permission}</li>
                  ))}
                </ul>
              </div>

              <ol className="mt-3 grid gap-2.5">
                {tutorial.steps.map((step, index) => (
                  <li
                    className="flex gap-3 rounded-badge border border-line bg-white px-3 py-2.5 text-sm text-ink-700 shadow-soft"
                    key={step}
                  >
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-indigo-50 text-xs font-semibold text-brand-codex ring-1 ring-indigo-100">
                      {index + 1}
                    </span>
                    <span className="leading-6">{step}</span>
                  </li>
                ))}
              </ol>

              <p className="mt-3 rounded-badge border border-amber-200 bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-800">
                {tutorial.warning}
              </p>
            </>
          )}
        </div>

        <div className="shrink-0 border-t border-line bg-white/70 p-5 pt-4">
          <button
            className="inline-flex h-11 w-full items-center justify-center rounded-badge bg-ink px-4 text-sm font-semibold text-white shadow-soft transition hover:bg-ink-700 active:translate-y-px"
            onClick={onConfirm}
          >
            {tutorial.action}
          </button>
        </div>
      </section>
    </div>
  )
}

/** 按已启用 CLI 分屏数量自适应列布局。

 * @param count Number of visible panels.
 * @returns Responsive grid class for the panel count.
*/
function panelGridClass(count: number): string {
  if (count <= 1) return 'min-w-0 grid-cols-1'
  if (count === 2) {
    return 'min-w-0 grid-cols-1 lg:grid-cols-2'
  }
  if (count === 3) {
    return 'min-w-0 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3'
  }
  return 'min-w-0 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-4'
}

/** Renders the appropriate empty state for either inactive or intentionally hidden tools.

 * @param props Component properties.
 * @returns Rendered React element.
*/
function EmptyDashboard({
  allToolsHidden,
  copy,
}: {
  allToolsHidden: boolean
  copy: UiCopy
}): JSX.Element {
  return (
    <div className="agent-panel flex h-full min-h-0 flex-col items-center justify-center px-6 text-center">
      <p className="text-lg font-semibold text-ink">
        {allToolsHidden ? copy.emptyDashboard.settingsHiddenTitle : copy.emptyDashboard.title}
      </p>
      <p className="mt-2 max-w-md text-sm leading-6 text-ink-500">
        {allToolsHidden ? copy.emptyDashboard.settingsHiddenBody : copy.emptyDashboard.body}
      </p>
    </div>
  )
}

/** Private drag payload type so only CodePulse panels can be dropped onto panels. */
const PANEL_DRAG_TYPE = 'application/x-codepulse-panel'

const AgentPanelView = memo(function AgentPanelView({
  active,
  panel,
  locale,
  copy,
  onAck,
  dragging,
  dropTarget,
  onDragStart,
  onDragEnter,
  onDrop,
  onDragEnd,
}: {
  active: boolean
  panel: AgentPanel
  locale: Locale
  copy: UiCopy
  onAck: (agentType: AgentType, workspacePath?: string) => void
  /** This panel is the one being dragged. */
  dragging: boolean
  /** A dragged panel currently hovers this one. */
  dropTarget: boolean
  onDragStart: (agentType: AgentType) => void
  onDragEnter: (agentType: AgentType) => void
  onDrop: (agentType: AgentType) => void
  onDragEnd: () => void
}): JSX.Element {
  const latest = latestProjectItem(panel.workspaces)?.agent
  const style = turnStateStyle(latest?.state ?? TurnState.IDLE)
  const projectCount = panel.workspaces.filter((item) => item.agent.lastEventAt > 0).length
  const brand = brandClass(panel.agentType)

  return (
    <section
      className={`agent-panel fx-spot flex min-h-0 flex-col p-3.5 ${dragging ? 'is-dragging' : ''} ${
        dropTarget ? 'is-drop-target' : ''
      }`}
      data-agent={panel.agentType}
      onDragOver={(event) => {
        // Only panel drags are droppable here; text or file drags keep their default.
        if (!event.dataTransfer.types.includes(PANEL_DRAG_TYPE)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        onDragEnter(panel.agentType)
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes(PANEL_DRAG_TYPE)) return
        event.preventDefault()
        onDrop(panel.agentType)
      }}
    >
      <div className="mb-3 flex flex-col gap-3">
        {/* The header row is the drag handle so project cards stay scrollable and clickable. */}
        <div
          className="agent-panel-handle flex min-w-0 items-center gap-3"
          draggable
          title={copy.dragToReorder}
          onDragStart={(event) => {
            event.dataTransfer.effectAllowed = 'move'
            event.dataTransfer.setData(PANEL_DRAG_TYPE, panel.agentType)
            onDragStart(panel.agentType)
          }}
          onDragEnd={onDragEnd}
        >
          <span className="agent-brand-icon relative" data-agent={panel.agentType}>
            <AgentLogo agentType={panel.agentType} />
            <span
              className={`status-dot-ring absolute bottom-1 right-1 h-2.5 w-2.5 rounded-full ${style.dot}`}
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="truncate text-module text-ink">{panel.name}</h2>
              <span className={`status-badge ${stateChipClass(latest?.state ?? TurnState.IDLE)}`}>
                {turnStateLabel(latest?.state ?? TurnState.IDLE, locale)}
              </span>
            </div>
          </div>
          <div className="grid shrink-0 grid-cols-[4.4rem_5.7rem] gap-2 text-sm">
            <Metric label={copy.project} value={String(projectCount || panel.workspaces.length)} />
            <Metric
              label={copy.recent}
              value={
                <RelativeTime active={active} timestamp={latest?.lastEventAt} locale={locale} />
              }
            />
          </div>
        </div>
        <PanelQuotaMeter
          active={active}
          agentType={panel.agentType}
          brand={brand}
          meters={panel.quotaMeters}
          locale={locale}
          copy={copy}
        />
      </div>
      <ProjectList
        active={active}
        agentType={panel.agentType}
        brand={brand}
        copy={copy}
        items={panel.workspaces}
        locale={locale}
        onAck={onAck}
      />
    </section>
  )
})

/** Avoids observer and absolute-positioning overhead for short project lists. */
const VIRTUALIZE_PROJECTS_AFTER = 8
/** Conservative first-pass card height until ResizeObserver reports the rendered size. */
const PROJECT_ROW_ESTIMATE_PX = 142
/** Matches the short-list `gap-2.5` spacing so both rendering paths align. */
const PROJECT_ROW_GAP_PX = 10
/** Keeps nearby rows mounted to make scrolling feel continuous without a large DOM. */
const PROJECT_LIST_OVERSCAN_PX = 280

/**
 * Chooses the simplest project-list implementation for the current panel size.
 *
 * @param props Panel identity, display copy, workspace items, and acknowledgement callback.
 * @returns A normal list for short collections or a virtual list for long collections.

 */
function ProjectList({
  active,
  agentType,
  brand,
  copy,
  items,
  locale,
  onAck,
}: {
  active: boolean
  agentType: AgentType
  brand: BrandClass
  copy: UiCopy
  items: AgentWorkspaceItem[]
  locale: Locale
  onAck: (agentType: AgentType, workspacePath?: string) => void
}): JSX.Element {
  if (items.length === 0) {
    return <AgentProjectEmptyState agentType={agentType} copy={copy} />
  }

  if (items.length > VIRTUALIZE_PROJECTS_AFTER) {
    return (
      <VirtualProjectList
        active={active}
        agentType={agentType}
        brand={brand}
        copy={copy}
        items={items}
        locale={locale}
        onAck={onAck}
      />
    )
  }

  return (
    <div className="project-scroll grid min-h-0 flex-1 content-start gap-2.5 overflow-y-auto pr-1">
      {items.map((item) => (
        <ProjectTile
          key={item.id}
          active={active}
          item={item}
          brand={brand}
          locale={locale}
          copy={copy}
          onAck={() => onAck(agentType, item.workspacePath)}
        />
      ))}
    </div>
  )
}

/**
 * Displays a lightweight placeholder when a CLI has quota data but no visible projects.
 *
 * @param props Agent identity and localized dashboard copy.
 * @returns Centered empty-session content for the remaining panel space.

 */
function AgentProjectEmptyState({
  agentType,
  copy,
}: {
  agentType: AgentType
  copy: UiCopy
}): JSX.Element {
  const body = copy.emptyDashboard.agentBody.replace('{agent}', agentDisplayName(agentType))

  return (
    <div className="agent-empty-state" role="status">
      <svg aria-hidden="true" className="agent-empty-illustration" viewBox="0 0 128 108">
        <ellipse cx="64" cy="94" fill="currentColor" opacity="0.08" rx="34" ry="5" />
        <path d="M64 38 38 48v32l26 11 26-11V48L64 38Z" fill="currentColor" opacity="0.19" />
        <path d="M38 48 64 58v33L38 80V48Z" fill="currentColor" opacity="0.24" />
        <path d="m64 58 26-10v32L64 91V58Z" fill="currentColor" opacity="0.14" />
        <path d="m38 48-13 14 27 10 12-14-26-10Z" fill="currentColor" opacity="0.31" />
        <path d="m90 48 13 14-27 10-12-14 26-10Z" fill="currentColor" opacity="0.22" />
        <path
          d="M64 7c1.1 6.2 4.6 9.7 10.8 10.8C68.6 18.9 65.1 22.4 64 28.6 62.9 22.4 59.4 18.9 53.2 17.8 59.4 16.7 62.9 13.2 64 7Z"
          fill="currentColor"
          opacity="0.72"
        />
      </svg>
      <p className="mt-3 text-base font-semibold text-ink">{copy.emptyDashboard.agentTitle}</p>
      <p className="mt-2 max-w-xs text-sm leading-6 text-ink-500">{body}</p>
    </div>
  )
}

/**
 * Renders a variable-height virtual project list with measured rows.
 *
 * Initial geometry uses a card-height estimate. ResizeObserver replaces each
 * estimate after mount, stale measurements are removed when projects disappear,
 * and scrollTop is clamped when the total list height shrinks.
 *
 * @param props Panel identity, display copy, workspace items, and acknowledgement callback.
 * @returns A scroll container that mounts only the viewport and overscan rows.

 */
function VirtualProjectList({
  active,
  agentType,
  brand,
  copy,
  items,
  locale,
  onAck,
}: {
  active: boolean
  agentType: AgentType
  brand: BrandClass
  copy: UiCopy
  items: AgentWorkspaceItem[]
  locale: Locale
  onAck: (agentType: AgentType, workspacePath?: string) => void
}): JSX.Element {
  const viewportRef = useRef<HTMLDivElement>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [measuredSizes, setMeasuredSizes] = useState<Map<string, number>>(() => new Map())
  const keys = useMemo(() => items.map((item) => item.id), [items])
  const layout = useMemo(
    () => buildVirtualListLayout(keys, measuredSizes, PROJECT_ROW_ESTIMATE_PX, PROJECT_ROW_GAP_PX),
    [keys, measuredSizes],
  )
  const range = useMemo(
    () => findVirtualListRange(layout.rows, scrollTop, viewportHeight, PROJECT_LIST_OVERSCAN_PX),
    [layout.rows, scrollTop, viewportHeight],
  )

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const update = (): void => setViewportHeight(viewport.clientHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    // Keep the browser scroll position valid after rows disappear or become shorter.
    const viewport = viewportRef.current
    if (!viewport) return
    const maxScrollTop = Math.max(0, layout.totalSize - viewport.clientHeight)
    if (viewport.scrollTop <= maxScrollTop) return
    viewport.scrollTop = maxScrollTop
    setScrollTop(maxScrollTop)
  }, [layout.totalSize, viewportHeight])

  useEffect(() => {
    // Do not retain measurements for project ids that no longer exist in this panel.
    const liveKeys = new Set(keys)
    setMeasuredSizes((current) => {
      if ([...current.keys()].every((key) => liveKeys.has(key))) return current
      return new Map([...current].filter(([key]) => liveKeys.has(key)))
    })
  }, [keys])

  /** Records a stable rounded row height only when ResizeObserver reports a change. */
  const measureRow = useCallback((key: string, size: number): void => {
    const rounded = Math.ceil(size)
    if (rounded <= 0) return
    setMeasuredSizes((current) => {
      if (current.get(key) === rounded) return current
      const next = new Map(current)
      next.set(key, rounded)
      return next
    })
  }, [])

  const handleScroll = useCallback((event: ReactUIEvent<HTMLDivElement>): void => {
    setScrollTop(event.currentTarget.scrollTop)
  }, [])

  return (
    <div
      ref={viewportRef}
      className="project-scroll min-h-0 flex-1 overflow-y-auto pr-1"
      onScroll={handleScroll}
    >
      <div className="relative" style={{ height: layout.totalSize }}>
        {layout.rows.slice(range.start, range.end).map((row) => {
          const item = items[row.index]!
          return (
            <MeasuredProjectRow
              key={row.key}
              itemKey={row.key}
              start={row.start}
              onMeasure={measureRow}
            >
              <ProjectTile
                active={active}
                item={item}
                brand={brand}
                locale={locale}
                copy={copy}
                onAck={() => onAck(agentType, item.workspacePath)}
              />
            </MeasuredProjectRow>
          )
        })}
      </div>
    </div>
  )
}

/**
 * Positions one virtual row and reports its rendered height to the parent layout.
 *
 * @param props Row content, stable id, y offset, and measurement callback.
 * @returns An absolutely positioned row wrapper.

 */
function MeasuredProjectRow({
  children,
  itemKey,
  onMeasure,
  start,
}: {
  children: ReactNode
  itemKey: string
  onMeasure: (key: string, size: number) => void
  start: number
}): JSX.Element {
  const rowRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!row) return
    const measure = (): void => onMeasure(itemKey, row.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    return () => observer.disconnect()
  }, [itemKey, onMeasure])

  return (
    <div
      ref={rowRef}
      className="absolute inset-x-0 top-0"
      style={{ transform: `translateY(${start}px)` }}
    >
      {children}
    </div>
  )
}

const ProjectTile = memo(function ProjectTile({
  active,
  item,
  brand,
  locale,
  copy,
  onAck,
}: {
  active: boolean
  item: AgentWorkspaceItem
  brand: BrandClass
  locale: Locale
  copy: UiCopy
  onAck: () => void
}): JSX.Element {
  const agent = item.agent
  const style = turnStateStyle(agent.state)
  const token = agent.token
  const contextWindow = effectiveContextWindow(agent)

  return (
    <article
      className="project-tile fx-spot fx-tilt px-3.5 py-3"
      data-live={isLiveState(agent.state) ? '' : undefined}
    >
      <div className="grid gap-2.5">
        <div className="flex min-w-0 items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="project-title-row">
              <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${style.dot}`} />
              <h3 className="project-title">{item.name || copy.unknownProject}</h3>
              <span className="project-directory-badge" title={item.workspacePath}>
                {formatProjectDirectoryBadge(item.workspacePath, item.name, copy.pathStatus)}
              </span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`status-badge ${stateChipClass(agent.state)}`}>
              {turnStateLabel(agent.state, locale)}
            </span>
            {agent.unread && (
              <button
                onClick={onAck}
                className="status-badge border border-emerald-200 bg-emerald-50 text-emerald-700 transition hover:bg-emerald-100 active:translate-y-px"
              >
                {copy.read}
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-[minmax(7rem,1fr)_minmax(4.75rem,0.7fr)_minmax(5.5rem,0.7fr)] gap-2">
          <InlineMetric
            label={copy.model}
            value={agent.model ? formatModelName(agent.model) : '—'}
          />
          <InlineMetric
            label={copy.thinkingDepth}
            value={formatThinkingDepth(agent.reasoningEffort, locale)}
          />
          <InlineMetric
            label={copy.elapsed}
            value={
              <ElapsedTime
                active={active}
                timing={agent.turnTiming}
                legacyStartedAt={agent.turnStartedAt}
                locale={locale}
              />
            }
          />
        </div>

        <ContextMeter brand={brand} token={token} contextWindow={contextWindow} copy={copy} />
      </div>
    </article>
  )
})

/**
 * Computes panel quota meter.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function PanelQuotaMeter({
  active = true,
  agentType,
  brand,
  meters,
  locale,
  copy,
}: {
  active?: boolean
  agentType: AgentType
  brand: BrandClass
  meters: QuotaMeterSource[]
  locale: Locale
  copy: UiCopy
}): JSX.Element {
  // Reset labels only have minute/hour/day precision, so 30s avoids 1s idle re-renders.
  const now = useNow(30_000, active && meters.length > 0)
  const showFiveHour = showsFiveHourQuota(agentType)
  // OpenCode's single bar is the MiMo Token Plan billing period, fed by the console login.
  const isPlanQuota = agentType === 'opencode'

  // No quota yet — keep waiting bars so pane layout stays stable.
  // Claude and Kimi use 5h + weekly; Codex/Grok only weekly.
  if (meters.length === 0) {
    if (showFiveHour) {
      return (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
          <TokenMeter
            brand={brand}
            label={copy.fiveHourQuota}
            percent={undefined}
            detail={copy.waitingQuota}
          />
          <TokenMeter
            brand={brand}
            label={copy.weeklyQuota}
            percent={undefined}
            detail={copy.waitingQuota}
          />
        </div>
      )
    }
    return (
      <div className="grid grid-cols-1 gap-2">
        <TokenMeter
          brand={brand}
          label={isPlanQuota ? copy.monthlyPlanQuota : copy.weeklyQuota}
          percent={undefined}
          detail={isPlanQuota ? copy.waitingMimoLogin : copy.waitingQuota}
        />
      </div>
    )
  }

  // Claude/Kimi: one bucket with 5h + weekly side-by-side.
  if (showFiveHour && meters.length === 1) {
    const token = meters[0]!.token
    const { fiveHour, sevenDay } = visibleRateLimitWindows(token, agentType)
    const hasQuota = Boolean(fiveHour ?? sevenDay)
    return (
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
        <TokenMeter
          brand={brand}
          label={copy.fiveHourQuota}
          percent={fiveHour?.usedPercent}
          detail={hasQuota ? formatQuotaReset(fiveHour?.resetsAt, now, locale) : copy.waitingQuota}
        />
        <TokenMeter
          brand={brand}
          label={copy.weeklyQuota}
          percent={sevenDay?.usedPercent}
          detail={hasQuota ? formatQuotaReset(sevenDay?.resetsAt, now, locale) : copy.waitingQuota}
        />
      </div>
    )
  }

  // Codex / Grok: weekly bars only. Multiple Codex buckets (default + Spark) stack vertically.
  return (
    <div className="grid grid-cols-1 gap-2">
      {meters.map((meter) => {
        const { sevenDay } = visibleRateLimitWindows(meter.token, agentType)
        const hasQuota = Boolean(sevenDay)
        return (
          <TokenMeter
            key={meter.id}
            brand={brand}
            label={
              isPlanQuota
                ? copy.monthlyPlanQuota
                : weeklyMeterLabel(meter.token, copy.weeklyQuota, copy.lunaReserveQuota, agentType)
            }
            percent={sevenDay?.usedPercent}
            detail={
              hasQuota
                ? formatQuotaReset(sevenDay?.resetsAt, now, locale, sevenDay?.windowMinutes)
                : copy.waitingQuota
            }
          />
        )
      })}
    </div>
  )
}

/**
 * Computes relative time.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function RelativeTime({
  active = true,
  timestamp,
  locale,
}: {
  active?: boolean
  timestamp: number | undefined
  locale: Locale
}): JSX.Element {
  const [slow, setSlow] = useState(() => !timestamp || Date.now() - timestamp >= 60_000)
  useEffect(() => {
    setSlow(!timestamp || Date.now() - timestamp >= 60_000)
  }, [timestamp])
  const now = useNow(slow ? 30_000 : undefined, active && Boolean(timestamp))
  useEffect(() => {
    if (!slow && timestamp && now - timestamp >= 60_000) setSlow(true)
  }, [slow, timestamp, now])
  return <>{timestamp ? formatRelative(timestamp, now, locale) : '—'}</>
}

/**
 * Renders a live task duration from a CLI-native timing snapshot. Active turns
 * advance with the local clock, while completed turns retain their frozen CLI
 * duration after hooks, the renderer, or the desktop app restart.
 *
 * @param props Component properties.
 * @param props.timing Latest normalized CLI turn-timing snapshot.
 * @param props.legacyStartedAt Active start retained for server-version compatibility.
 * @param props.locale Dashboard display locale.
 * @returns The formatted elapsed-time text or an em dash when CLI timing is unknown.

 */
function ElapsedTime({
  active = true,
  timing,
  legacyStartedAt,
  locale,
}: {
  active?: boolean
  timing: AgentRuntimeState['turnTiming']
  legacyStartedAt: number | undefined
  locale: Locale
}): JSX.Element {
  const ticking =
    active &&
    Boolean((timing?.state === 'active' && timing.startedAt) || (!timing && legacyStartedAt))
  const now = useNow(undefined, ticking)
  if (timing?.state === 'active' && timing.startedAt) {
    return <>{formatDuration(now - timing.startedAt, locale)}</>
  }
  if (timing?.state === 'completed' && timing.elapsedMs != null) {
    return <>{formatDuration(timing.elapsedMs, locale)}</>
  }
  if (legacyStartedAt) return <>{formatDuration(now - legacyStartedAt, locale)}</>
  return <>—</>
}

/**
 * Computes context meter.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function ContextMeter({
  brand,
  token,
  contextWindow,
  copy,
}: {
  brand: BrandClass
  token: TokenPayload | undefined
  contextWindow: number | undefined
  copy: UiCopy
}): JSX.Element {
  const status = formatContextWindowStatus(token, contextWindow, copy.contextStatus)
  const usedPercent = status.usedPercent
  const hasPercent = typeof usedPercent === 'number'
  const width = hasPercent ? `${Math.min(100, Math.max(2, usedPercent))}%` : '0%'

  return (
    <div className="border-t border-line-soft pt-2.5">
      <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2 text-xs">
        <span className="shrink-0 font-medium text-ink-500">{copy.contextWindow}</span>
        <span className="truncate font-semibold text-ink">{status.text}</span>
      </div>
      <div className="meter-track">
        <div
          className={`meter-fill ${hasPercent ? meterFillClass(usedPercent, brand) : 'idle'}`}
          style={{ width }}
        />
      </div>
    </div>
  )
}

/**
 * Computes token meter.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function TokenMeter({
  brand,
  label,
  percent,
  detail,
}: {
  brand: BrandClass
  label: string
  percent: number | undefined
  detail: string
}): JSX.Element {
  const hasPercent = typeof percent === 'number'
  const width = hasPercent ? `${Math.min(100, Math.max(2, percent))}%` : '0%'

  return (
    <div className="rounded-badge border border-line bg-[#F8FAFC] px-3 py-2">
      <div className="mb-1 flex items-center justify-between gap-2 text-xs">
        <span className="font-medium text-ink-500">{label}</span>
        <span className={`font-semibold ${hasPercent ? tokenTextColor(percent) : 'text-ink-400'}`}>
          {formatTokenPercent(percent)}
        </span>
      </div>
      <div className="meter-track">
        <div
          className={`meter-fill ${hasPercent ? meterFillClass(percent, brand) : 'idle'}`}
          style={{ width }}
        />
      </div>
      <p className="mt-1.5 truncate text-[11px] font-medium text-ink-500">{detail}</p>
    </div>
  )
}

/**
 * Computes inline metric.
 * @param props Component properties.
 * @returns Rendered React element.
 */
function InlineMetric({ label, value }: { label: string; value: ReactNode }): JSX.Element {
  return (
    <div className="min-w-0">
      <p className="text-[10px] font-medium text-ink-500">{label}</p>
      <p className="mt-0.5 truncate text-[13px] font-semibold text-ink">{value}</p>
    </div>
  )
}

/**
 * Renders a labeled value inside the dashboard's compact metric treatment.
 *
 * @param props Metric label, display value, and optional CSS classes.
 * @returns Rendered metric element.
 */
function Metric({
  label,
  value,
  className = '',
}: {
  label: string
  value: ReactNode
  className?: string
}): JSX.Element {
  return (
    <div className={`stat-pill min-w-0 ${className}`}>
      <p className="text-[10px] text-ink-500">{label}</p>
      <p className="mt-0.5 truncate text-[13px] font-semibold text-ink">{value}</p>
    </div>
  )
}

/**
 * Returns the context window reported by the active CLI session.
 *
 * @param agent Runtime state whose context meter is being rendered.
 * @returns Native context-window size, or `undefined` when Codex did not report one.

 */
function effectiveContextWindow(agent: AgentRuntimeState): number | undefined {
  return agent.token?.contextWindow
}

type BrandClass =
  | 'brand-claude'
  | 'brand-codex'
  | 'brand-grok'
  | 'brand-kimi'
  | 'brand-opencode'
  | 'brand-antigravity'

/**
 * Computes brand class.
 * @param agentType CLI agent family.
 * @returns CSS class for the agent brand.
 */
function brandClass(agentType: AgentType): BrandClass {
  if (agentType === 'codex') return 'brand-codex'
  if (agentType === 'grok') return 'brand-grok'
  if (agentType === 'kimi') return 'brand-kimi'
  if (agentType === 'opencode') return 'brand-opencode'
  if (agentType === 'antigravity') return 'brand-antigravity'
  return 'brand-claude'
}

/**
 * Computes state chip class.
 * @param state Runtime state to inspect.
 * @returns CSS class for the runtime state chip.
 */
function stateChipClass(state: AgentRuntimeState['state']): string {
  switch (state) {
    case TurnState.DONE:
      return 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
    case TurnState.ERROR:
    case TurnState.USAGE_LIMITED:
      return 'bg-red-50 text-red-700 ring-1 ring-red-200'
    case TurnState.WAITING_PERMISSION:
    case TurnState.WAITING_USER_INPUT:
      return 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
    case TurnState.TIMEOUT:
      return 'bg-orange-50 text-orange-700 ring-1 ring-orange-200'
    case TurnState.THINKING:
    case TurnState.TOOL_RUNNING:
    case TurnState.PROMPT_SUBMITTED:
      return 'bg-blue-50 text-blue-700 ring-1 ring-blue-200'
    default:
      return 'bg-slate-100 text-slate-600 ring-1 ring-slate-200'
  }
}

/** 设计指引：正常用量用品牌色，≥80% 警告黄，≥95% 危险红。

 * @param pct Usage percentage.
 * @param brand Agent brand controlling meter color.
 * @returns CSS class for the quota-meter fill.
*/
function meterFillClass(pct: number, brand: BrandClass): string {
  if (pct >= 95) return 'danger'
  if (pct >= 80) return 'warn'
  return brand
}

/**
 * Computes token text color.
 * @param pct Usage percentage.
 * @returns CSS class for the token-usage severity.
 */
function tokenTextColor(pct: number): string {
  if (pct >= 95) return 'text-red-600'
  if (pct >= 80) return 'text-amber-700'
  return 'text-ink'
}
