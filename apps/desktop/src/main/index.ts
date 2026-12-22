import { formatSqliteSizeDetail, StartupTimer } from './startup-timer.js'
import { AgentRefreshCoordinator } from './agent-refresh.js'
import { pluginPlatformUrl } from '../plugin-platform-config.js'
import { DeviceViewLeases } from './device-view-leases.js'
import { createAssistantRuntime } from './assistant-runtime.js'
import { registerAssistantIpc } from './assistant-ipc.js'
import { registerAssistantRoutes } from './assistant-http.js'
import { selectDeskContent } from './assistant-presentation.js'
import { ProductShell, shellPreferenceStore } from './product-shell.js'
import { registerProductIpc } from './product-ipc.js'
import { ScreenWorkbenchWindow } from './screen-workbench-window.js'
import { registerPluginIpc, guardPluginNavigation, isTrustedRendererUrl } from './plugin-ipc.js'
import { registerAmbientIpc } from './ambient-ipc.js'
import { inkAllowsAmbient, inkFeatureAt } from './ambient-plan.js'
import { InkStatusRuntime, computeInkStatus } from './ink-status.js'
import { applyInk, endInkTemporary } from './ink-apply.js'
import { createAmbientRuntime } from './ambient-runtime.js'
import { withAmbient } from './ambient-rules.js'
import { spawn } from 'node:child_process'
import { HudSurface } from './hud-surface.js'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  Notification,
  powerMonitor,
  shell,
} from 'electron'
import {
  type Agent,
  type AgentEvent,
  type AgentType,
  type DeviceProvisioningErrorCode,
  type DeviceProvisioningRequest,
  type DeviceProvisioningSnapshot,
  type NotificationRequest,
  type StatusSnapshot,
  type UiLocale,
  type UpdateDownloadProgress,
  type UpdateInfo,
  type UpdateInstallResult,
  type UsageLedgerSnapshot,
} from '@codepulse/shared'
import { StatusHub } from '@codepulse/core'
import {
  normalizeDeviceDisplay,
  normalizeInkPlan,
  type InkApplyRequest,
  type InkScreenStatus,
} from '@codepulse/shared'
import { createDeviceDisplayProjector } from './device-display-projection.js'
import { InkUserRequest } from './ink-request.js'
import { readDeviceDisplayConfig, writeDeviceDisplayConfig } from './device-display-settings.js'
import {
  openDb,
  persistEvent,
  pruneEventsBefore,
  queryUsageLedger,
  UsageScanner,
  type DB,
  type UsageLedgerQuery,
} from '@codepulse/storage'
import {
  cleanupAgents,
  configureAgents,
  defaultDeviceAuthPath,
  detectAgents,
  readDeviceServerConfig,
  readOpencodeUsageTotals,
  startDeviceServer,
  startLocalServer,
  type DeviceServer,
  type LocalServer,
} from '@codepulse/local-server'
import { TrayController } from './tray.js'
import { showNotification } from './notifications.js'
import { WorkVoiceRuntime } from './work-voice-runtime.js'
import { registerWorkVoiceRoutes } from './work-voice-http.js'
import { readWorkVoiceTargets, writeWorkVoiceTarget } from './work-voice-settings.js'
import { readNotificationsEnabled, writeNotificationsEnabled } from './notification-settings.js'
import { FocusSyncScheduler } from './focus-sync.js'
import { DisplayDeviceBrowser } from './device-browser.js'
import { logoutMimo, openMimoLogin, provideMimoCookie, readMimoCookie } from './mimo-auth.js'
import {
  DeviceProvisioningFailure,
  DeviceUsbManager,
  type DeviceProvisionProgress,
} from './device-usb.js'
import {
  checkForUpdate,
  computeUpdateSnoozeUntil,
  downloadInstaller,
  isUpdateSnoozed,
  UPDATE_CHECK_INTERVAL_MS,
} from './update-checker.js'
import {
  normalizeWindowTheme,
  scheduledWindowTheme,
  windowChromePalette,
  type WindowTheme,
} from './window-chrome.js'
import { attachWindowReveal } from './window-reveal.js'

declare const __CODEPULSE_PLATFORM_URL__: string
declare const __CODEPULSE_PLATFORM_ALLOW_HTTP__: boolean

const startupTimer = new StartupTimer()

const DISABLE_UPDATE_CHECK_ENV = 'CODEPULSE_DISABLE_UPDATE_CHECKS'
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60_000
const EVENT_PRUNE_INTERVAL_MS = 24 * 60 * 60_000
const EVENT_FIRST_PRUNE_DELAY_MS = 15_000
const UPDATE_FIRST_CHECK_DELAY_MS = 10_000
const DEFERRED_INIT_FALLBACK_MS = 1_500
const MAX_PENDING_DB_EVENTS = 512
/** Merges tray, focus, and renderer bootstrap refresh requests into one short batch. */
const FOCUS_SYNC_DEBOUNCE_MS = 180

let ambientRuntime: ReturnType<typeof createAmbientRuntime> | undefined
let assistantRuntime: ReturnType<typeof createAssistantRuntime> | undefined
let assistantInitAttempted = false
let standardVisible = false
let productShell: ProductShell | undefined
let inkStatusRuntime: InkStatusRuntime | undefined
let inkLastSeenAt: number | null = null
let inkUpdateBatch = 0
const inkUserRequest = new InkUserRequest()
let screenWorkbench: ScreenWorkbenchWindow | undefined
let mainWindow: BrowserWindow | null = null
let tray: TrayController | null = null
let server: LocalServer | null = null
let localServerStartup: Promise<void> | null = null
let deviceServer: DeviceServer | null = null
let deviceUsb: DeviceUsbManager | null = null
let displayBrowser: DisplayDeviceBrowser | null = null
let deviceScanActive = false
let provisioningActive = false
let postProvisionWaiters = 0
/** 本地 HTTP 服务是否已成功监听（失败时禁止配置 Hook，避免打到其它进程）。 */
let localServerReady = false
let db: DB | null = null
let dbRetryAfter = 0
const DB_RETRY_COOLDOWN_MS = 10_000
const pendingDbEvents: AgentEvent[] = []
let deferredInitStarted = false
let deferredInitTimer: NodeJS.Timeout | null = null
let updateTimer: NodeJS.Timeout | null = null
let firstUpdateTimer: NodeJS.Timeout | null = null
let pruneTimer: NodeJS.Timeout | null = null
let firstPruneTimer: NodeJS.Timeout | null = null
let latestUpdate: UpdateInfo | null = null
let checkingUpdate = false
/** Reads per-request usage from CLI logs into SQLite for the Usage dashboard. */
let usageScanner: UsageScanner | null = null
let usageScanTimer: NodeJS.Timeout | null = null
let firstUsageScanTimer: NodeJS.Timeout | null = null
let usageDirty = true
/** Desktop toast opt-in, persisted in userData; off until the user enables it in settings. */
let notificationsEnabled = false
let workVoice: WorkVoiceRuntime | undefined
let shutdownStarted = false
let installingUpdate = false
let lastTrayStatusKey: string | undefined
/** Current native chrome palette, restored by the renderer after it loads. */
let windowTheme: WindowTheme = scheduledWindowTheme()
let deviceProvisioning: DeviceProvisioningSnapshot = {
  serverAvailable: false,
  scanning: false,
  devices: [],
  displays: [],
  phase: 'idle',
  updatedAt: Date.now(),
}

const hub = new StatusHub()
let hudSurface: HudSurface | null = null
const focusSync = new FocusSyncScheduler(async () => {
  if (localServerStartup) await localServerStartup.catch(() => undefined)
  await server?.syncSessions()
}, FOCUS_SYNC_DEBOUNCE_MS)

const agentRefresh = new AgentRefreshCoordinator({
  run: async (ready) => {
    return startupTimer.measureAsync('agents-refresh', async () => {
      if (ready) await configureLocalAgents()
      const agents = await detectAgents()
      broadcast('codepulse:agents', agents)
      return agents
    })
  },
})

function configuredPluginPlatformUrl(): string | undefined {
  if (ambientRuntime?.plugins?.baseUrl) return ambientRuntime.plugins.baseUrl
  try {
    return pluginPlatformUrl(__CODEPULSE_PLATFORM_URL__, {
      allowHttp: __CODEPULSE_PLATFORM_ALLOW_HTTP__,
    })
  } catch {
    return undefined
  }
}

/**
 * Starts a coalesced focus refresh without delaying Electron event handlers.
 *
 * Errors are logged here because tray, window-focus, and bootstrap callers are
 * fire-and-forget; the explicit IPC path awaits the scheduler itself.
 */
function scheduleFocusSync(): void {
  void focusSync.schedule().catch((err) => {
    console.error('[codepulse] focused session sync failed', err)
  })
}

function broadcast(channel: string, payload: unknown): void {
  mainWindow?.webContents.send(channel, payload)
  hudSurface?.broadcast(channel, payload)
  screenWorkbench?.broadcast(channel, payload)
}

function updateDeviceProvisioning(
  patch: Partial<DeviceProvisioningSnapshot>,
): DeviceProvisioningSnapshot {
  deviceProvisioning = { ...deviceProvisioning, ...patch, updatedAt: Date.now() }
  broadcast('codepulse:device-provisioning', deviceProvisioning)
  return deviceProvisioning
}

function showWindow(): void {
  standardVisible = true
  if (!mainWindow) {
    createWindow()
    scheduleFocusSync()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
  void refreshLocalAgents()
  // Tray / second-instance / focus may converge here; collapse them into one scan.
  scheduleFocusSync()
}

function appIconPath(): string {
  return join(app.getAppPath(), 'build/icon.png')
}

function hookBinDir(): string {
  if (app.isPackaged) return join(process.resourcesPath, 'codepulse-hooks', 'bin')
  return join(app.getAppPath(), '..', '..', 'packages', 'hooks', 'bin')
}

function createWindow(): void {
  const chrome = windowChromePalette(windowTheme)
  const isFirstWindow = !deferredInitStarted
  mainWindow = startupTimer.measure(
    'window-create',
    () =>
      new BrowserWindow({
        width: 1120,
        height: 780,
        minWidth: 720,
        minHeight: 480,
        show: false,
        autoHideMenuBar: true,
        title: 'CodePulse',
        backgroundColor: chrome.backgroundColor,
        icon: appIconPath(),
        ...(process.platform === 'win32'
          ? {
              titleBarStyle: 'hidden' as const,
              titleBarOverlay: {
                color: chrome.overlayColor,
                symbolColor: chrome.symbolColor,
              },
            }
          : {}),
        webPreferences: {
          preload: join(__dirname, '../preload/index.js'),
          sandbox: false,
          contextIsolation: true,
          nodeIntegration: false,
        },
      }),
  )

  const trustedRendererOptions = {
    devUrl: process.env['ELECTRON_RENDERER_URL'],
    rendererHtmlPath: join(__dirname, '../renderer/index.html'),
  }
  guardPluginNavigation(
    mainWindow.webContents,
    configuredPluginPlatformUrl(),
    (url) => shell.openExternal(url),
    (url) => isTrustedRendererUrl(url, trustedRendererOptions),
  )

  attachWindowReveal(mainWindow, {
    shouldShow: () => standardVisible && !shutdownStarted,
    onReadyToShow: () => {
      if (isFirstWindow) startupTimer.mark('window-ready-to-show')
    },
    onDidFinishLoad: () => {
      if (isFirstWindow) startupTimer.mark('window-did-finish-load')
    },
    onSettled: (reason) => {
      if (!isFirstWindow) return
      if (reason === 'did-finish-load' || reason === 'timeout') {
        startupTimer.mark('window-reveal-fallback', reason)
      }
      scheduleDeferredInit()
    },
  })
  mainWindow.on('focus', () => {
    scheduleFocusSync()
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  // A crashed or killed renderer leaves a blank window; reload it instead.
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[codepulse] renderer gone', details.reason, details.exitCode)
    if (details.reason === 'clean-exit') return
    const win = mainWindow
    if (win && !win.isDestroyed()) win.webContents.reload()
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

/** Coalesce tool-storm status IPC/tray work (~1 frame) without changing hub semantics. */
const STATUS_COALESCE_MS = 32
let pendingStatusSnapshot: StatusSnapshot | null = null
let statusFlushTimer: NodeJS.Timeout | null = null

function wireHub(): void {
  hub.on('event', (event) => {
    // Skip pure internal quota/session-sync noise from stats DB (keeps dashboard
    // correct; tool storms still persist lifecycle events for analytics).
    if (event.internal?.quotaRefresh || event.internal?.sessionSync) return
    usageDirty = true
    if (!db) {
      if (deferredInitStarted && Date.now() >= dbRetryAfter) {
        ensureDb()
      }
      if (!db) {
        if (pendingDbEvents.length >= MAX_PENDING_DB_EVENTS) {
          pendingDbEvents.shift()
        }
        pendingDbEvents.push(event)
        return
      }
    }
    try {
      persistEvent(db, event)
    } catch (err) {
      console.error('[codepulse] failed to persist event', err)
    }
  })

  hub.on('status', (snapshot: StatusSnapshot) => {
    workVoice?.observe(snapshot)
    ambientRuntime?.service.tick()
    pendingStatusSnapshot = snapshot
    if (statusFlushTimer) return
    statusFlushTimer = setTimeout(() => {
      statusFlushTimer = null
      const next = pendingStatusSnapshot
      pendingStatusSnapshot = null
      if (!next) return
      updateTrayIfChanged(next)
      broadcast('codepulse:status', next)
      inkStatusRuntime?.refresh()
    }, STATUS_COALESCE_MS)
    statusFlushTimer.unref?.()
  })

  hub.on('notification', (note: NotificationRequest) => {
    // Desktop notifications are opt-in; the tray and dashboard still show every state.
    if (notificationsEnabled) showNotification(note, showWindow)
  })
}

function notificationSettingsPath(): string {
  return join(app.getPath('userData'), 'notification-settings.json')
}

function setLocale(value: unknown): UiLocale {
  const locale: UiLocale = value === 'zh' ? 'zh' : 'en'
  hub.setLocale(locale)
  workVoice?.setLocale(locale)
  tray?.setLocale(locale)
  return locale
}

/**
 * Synchronizes BrowserWindow chrome with the renderer's resolved theme.
 *
 * @param value Untrusted theme value received over IPC.
 * @param targetWindow BrowserWindow that originated the theme request.
 * @returns The normalized theme applied to the native window.
 */
function setWindowTheme(value: unknown, targetWindow: BrowserWindow | null): WindowTheme {
  windowTheme = normalizeWindowTheme(value)
  const chrome = windowChromePalette(windowTheme)

  if (targetWindow && !targetWindow.isDestroyed()) {
    targetWindow.setBackgroundColor(chrome.backgroundColor)
    if (process.platform === 'win32') {
      targetWindow.setTitleBarOverlay({
        color: chrome.overlayColor,
        symbolColor: chrome.symbolColor,
      })
    }
  }

  return windowTheme
}

let deviceProjector: ReturnType<typeof createDeviceDisplayProjector> | undefined
function projectDeviceDisplay(
  snapshot: StatusSnapshot,
  config?: import('@codepulse/shared').DeviceDisplayConfig,
  includeAmbient = true,
) {
  deviceProjector ??= createDeviceDisplayProjector(
    join(app.getPath('userData'), 'device-thread-order.json'),
    () =>
      console.warn(
        '[codepulse] device display order could not be saved; retaining in-memory positions',
      ),
  )
  // Both preview and LAN transport consume the same retained, dismissed and ordered HUD source.
  const work = hudSurface?.snapshot() ?? snapshot
  return withAmbient(
    inkUserRequest.stamp(deviceProjector(work, config)),
    includeAmbient
      ? selectDeskContent(
          assistantRuntime?.service.inkCard(work),
          ambientRuntime?.service.current(work),
        )
      : undefined,
  )
}

function deviceDisplaySnapshot(preview?: unknown) {
  const config = readDeviceDisplayConfig(join(app.getPath('userData'), 'device-display.json'))
  return {
    config,
    status: projectDeviceDisplay(
      hub.snapshot(),
      preview === undefined ? config : normalizeDeviceDisplay(preview),
      preview === undefined,
    ),
    serverAvailable: Boolean(deviceServer),
  }
}

const deviceViews = new Set<number>()
const deviceLeases = new DeviceViewLeases(
  (active) => {
    deviceScanActive = active && !shutdownStarted
    syncDisplayBrowser()
    const usb = active && !shutdownStarted ? ensureDeviceUsb() : deviceUsb
    if (usb) {
      if (active && !shutdownStarted) usb.startScanning()
      else usb.stopScanning()
    }
    updateDeviceProvisioning({
      scanning: active && !shutdownStarted,
      phase:
        deviceProvisioning.phase === 'idle' || deviceProvisioning.phase === 'scanning'
          ? active
            ? 'scanning'
            : 'idle'
          : deviceProvisioning.phase,
    })
  },
  () => {
    void deviceUsb?.cancelProvisioning().catch(() => {})
  },
)
function trackDeviceView(sender: Electron.WebContents): void {
  if (deviceViews.has(sender.id)) return
  const id = sender.id
  deviceViews.add(id)
  sender.once('destroyed', () => {
    deviceViews.delete(id)
    deviceLeases.release(id)
  })
}

function inkStatusInput() {
  const ambient = ambientRuntime?.service.snapshot()
  return {
    plan: productShell!.snapshot().inkPlan,
    lastSeenAt: inkLastSeenAt,
    serverEnabled: Boolean(deviceServer),
    projected: deviceDisplaySnapshot().status,
    ambientTemporary: ambientRuntime?.service.temporaryInk() ?? null,
    assistantUntil: assistantRuntime?.service.temporaryInkUntil() ?? 0,
    ambientPausedReason: ambient?.pausedReason ?? '',
    pinnedProblem: ambientRuntime?.service.pinnedProblem() ?? '',
    nextAutoAt: ambient?.nextAutoAt ?? null,
  }
}
function inkScreenStatus(): InkScreenStatus {
  return inkStatusRuntime?.snapshot() ?? computeInkStatus({ ...inkStatusInput(), now: Date.now() })
}
function notifyInkDisplayChanged(): void {
  if (inkUpdateBatch) return
  deviceServer?.notifyChanged()
  broadcast('codepulse:device-display', deviceDisplaySnapshot())
  inkStatusRuntime?.refresh()
}
function applyInkRequest(request: unknown) {
  const ambient = ensureAmbientRuntime()
  return applyInk(request, {
    shell: productShell!,
    ambient: ambient.service,
    readDisplay: () =>
      readDeviceDisplayConfig(join(app.getPath('userData'), 'device-display.json')),
    writeDisplay: (display) =>
      writeDeviceDisplayConfig(join(app.getPath('userData'), 'device-display.json'), display),
    displaySnapshot: () => deviceDisplaySnapshot(),
    committed: () => {
      // Tick may select a card synchronously; do not publish any intermediate state.
      inkUpdateBatch++
      try {
        ambient.service.tick()
      } finally {
        inkUpdateBatch--
      }
      broadcast('codepulse:shell-status', productShell!.snapshot())
      broadcast('codepulse:ambient-status', ambient.service.snapshot())
      notifyInkDisplayChanged()
    },
  })
}

function registerIpc(): void {
  const inkIpc = inkUserRequest.track(ipcMain)
  ipcMain.handle('codepulse:ink-status-get', () => inkScreenStatus())
  inkIpc.handle('codepulse:ink-apply', (_event, request: InkApplyRequest) =>
    applyInkRequest(request),
  )
  inkIpc.handle('codepulse:ink-temporary-end', () => {
    const ambient = ensureAmbientRuntime()
    inkUpdateBatch++
    try {
      endInkTemporary(ambient.service, assistantRuntime?.service)
    } finally {
      inkUpdateBatch--
    }
    broadcast('codepulse:ambient-status', ambient.service.snapshot())
    if (assistantRuntime)
      broadcast('codepulse:assistant-status', assistantRuntime.service.snapshot())
    notifyInkDisplayChanged()
    return inkScreenStatus()
  })
  registerAssistantIpc(
    inkIpc,
    () => ensureAssistantRuntime(),
    () => deviceDisplaySnapshot().status,
    () => ambientRuntime?.service.dismissTemporary(),
  )
  registerProductIpc(
    inkIpc,
    productShell!,
    screenWorkbench!,
    (plan) =>
      applyInkRequest({
        plan: normalizeInkPlan(plan),
        display: deviceDisplaySnapshot().config,
      }).shell,
  )
  const trustedRendererOptions = {
    devUrl: process.env['ELECTRON_RENDERER_URL'],
    rendererHtmlPath: join(__dirname, '../renderer/index.html'),
  }
  registerPluginIpc(ipcMain, {
    trusted: (event) =>
      event.sender === mainWindow?.webContents &&
      event.senderFrame === event.sender.mainFrame &&
      isTrustedRendererUrl(event.senderFrame?.url || event.sender.getURL(), trustedRendererOptions),
    theme: () => windowTheme,
    open: (theme, options) => ensureAmbientRuntime().openPlugins(theme, options),
    refresh: () => ensureAmbientRuntime().plugins?.refresh(true) ?? Promise.resolve(),
    list: () =>
      ensureAmbientRuntime().plugins?.list() ??
      Promise.resolve({ state: 'offline', platformOrigin: '', plugins: [] }),
    setEnabled: (id, enabled) =>
      ensureAmbientRuntime().plugins?.setEnabled(id, enabled) ??
      Promise.resolve({ error: '插件平台地址无效' }),
    uninstall: (id) =>
      ensureAmbientRuntime().plugins?.uninstall(id) ??
      Promise.resolve({ error: '插件平台地址无效' }),
    logos: {
      list: () => ensureAmbientRuntime().pluginLogos.list(),
      pick: (id) => ensureAmbientRuntime().pluginLogos.pick(id),
      reset: (id) => ensureAmbientRuntime().pluginLogos.reset(id),
    },
  })
  ipcMain.handle('codepulse:hud-preview', () => hudSurface?.snapshot() ?? null)
  registerAmbientIpc(
    inkIpc,
    {
      get service() {
        return ensureAmbientRuntime().service
      },
      setYuanbaoKey: (input) => ensureAmbientRuntime().setYuanbaoKey(input),
      importImage: (bytes, name) => ensureAmbientRuntime().importImage(bytes, name),
      setKey: (provider, key) => ensureAmbientRuntime().setKey(provider, key),
    },
    () => deviceDisplaySnapshot().status,
    (url) => shell.openExternal(url),
    () => assistantRuntime?.service.clearTemporaryInk(),
  )
  ipcMain.handle('codepulse:get-device-display', (_event, preview: unknown) =>
    deviceDisplaySnapshot(preview),
  )
  inkIpc.handle('codepulse:set-device-display', (_event, input: unknown) => {
    writeDeviceDisplayConfig(join(app.getPath('userData'), 'device-display.json'), input)
    deviceServer?.notifyChanged()
    const snapshot = deviceDisplaySnapshot()
    broadcast('codepulse:device-display', snapshot)
    inkStatusRuntime?.refresh()
    return snapshot
  })
  ipcMain.handle('codepulse:get-status', (event) =>
    hudSurface?.owns(event.sender) ? hudSurface.snapshot() : hub.snapshot(),
  )
  ipcMain.handle(
    'codepulse:ack',
    (event, agent: AgentType, workspacePath?: string, session?: string) => {
      if (hudSurface?.owns(event.sender)) hudSurface.acknowledge(agent, workspacePath, session)
      else hub.acknowledge(agent, workspacePath)
      return true
    },
  )
  ipcMain.handle('codepulse:work-voice-get', () => workVoice!.snapshot())
  const voiceTarget = (value: unknown): 'desktop' | 'ink' => {
    if (value !== 'desktop' && value !== 'ink') throw Error('Unknown voice output')
    return value
  }
  ipcMain.handle('codepulse:work-voice-set', (_event, target: unknown, value: unknown) => {
    const selected = voiceTarget(target)
    const settings = writeWorkVoiceTarget(
      join(app.getPath('userData'), 'work-voice-settings.json'),
      selected,
      value,
    )
    return workVoice!.configure(selected, settings[selected])
  })
  ipcMain.handle('codepulse:work-voice-test', (_event, target: unknown, locale: unknown) =>
    workVoice!.test(voiceTarget(target), locale === 'en' ? 'en' : 'zh'),
  )
  ipcMain.handle('codepulse:work-voice-stop', (_event, target: unknown) =>
    workVoice!.stopSpeaking(voiceTarget(target)),
  )
  ipcMain.handle('codepulse:get-notifications', () => notificationsEnabled)
  ipcMain.handle('codepulse:set-notifications', (_event, enabled: unknown) => {
    notificationsEnabled = writeNotificationsEnabled(notificationSettingsPath(), enabled)
    return notificationsEnabled
  })
  ipcMain.handle('codepulse:set-locale', (_event, locale: unknown) => setLocale(locale))
  ipcMain.handle('codepulse:set-window-theme', (event, theme: unknown) =>
    hudSurface?.owns(event.sender)
      ? hudSurface.setTheme(event.sender, theme)
      : setWindowTheme(theme, BrowserWindow.fromWebContents(event.sender)),
  )
  ipcMain.handle('codepulse:detect-agents', async (event) => {
    if (localServerStartup) await localServerStartup.catch(() => undefined)
    const agents = await refreshLocalAgents()
    return hudSurface?.owns(event.sender) ? hudSurface.agents(agents) : agents
  })
  ipcMain.handle('codepulse:get-update', () => {
    // Respect 24h "later" snooze even if a previous check still has cached info.
    if (isUpdateSnoozed(readUpdateSnoozeUntil())) {
      latestUpdate = null
      return null
    }
    return latestUpdate
  })
  ipcMain.handle('codepulse:dismiss-update', () => {
    dismissUpdateForSnooze()
    return true
  })
  ipcMain.handle('codepulse:install-update', () => installLatestUpdate())
  ipcMain.handle('codepulse:get-version', () => app.getVersion())
  /** Manual update check from Settings — bypasses the 24h dismiss snooze. */
  ipcMain.handle('codepulse:check-update', async () => {
    if (checkingUpdate) return latestUpdate
    checkingUpdate = true
    try {
      const update = await checkForUpdate(app.getVersion())
      latestUpdate = update
      if (update) broadcast('codepulse:update-available', update)
      return update
    } catch (err) {
      console.error('[codepulse] manual update check failed', err)
      throw err
    } finally {
      checkingUpdate = false
    }
  })
  ipcMain.handle('codepulse:get-usage', (_event, query?: Partial<UsageLedgerQuery>) =>
    getUsageSnapshot(query),
  )
  /** 渲染进程主动触发本机 CLI 会话扫盘（不依赖 hook / 用户发消息）。 */
  ipcMain.handle('codepulse:sync-sessions', async (event) => {
    await focusSync.schedule()
    return hudSurface?.owns(event.sender) ? hudSurface.snapshot() : hub.snapshot()
  })
  ipcMain.handle('codepulse:mimo-login-status', async () => Boolean(await readMimoCookie()))
  ipcMain.handle('codepulse:mimo-login', async () => {
    const loggedIn = await openMimoLogin(mainWindow)
    if (loggedIn) await server?.refreshMimoQuota()
    return loggedIn
  })
  ipcMain.handle('codepulse:mimo-logout', async () => {
    await logoutMimo()
    await server?.refreshMimoQuota({ clear: true })
    return false
  })
  ipcMain.handle('codepulse:get-device-provisioning', () => deviceProvisioning)
  ipcMain.handle('codepulse:start-device-scan', (event) => {
    if (shutdownStarted) return deviceProvisioning
    ensureDeviceUsb()
    trackDeviceView(event.sender)
    deviceLeases.start(event.sender.id)
    return deviceProvisioning
  })
  ipcMain.handle('codepulse:stop-device-scan', (event) => {
    deviceLeases.stop(event.sender.id)
    return deviceProvisioning
  })
  ipcMain.handle('codepulse:provision-device', async (event, input: unknown) => {
    const request = parseProvisioningRequest(input)
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const rawInput = input as Record<string, unknown>
      if (typeof rawInput['wifiPassword'] === 'string') rawInput['wifiPassword'] = ''
    }
    if (!request) {
      return updateDeviceProvisioning({ phase: 'error', errorCode: 'invalid_input' })
    }
    if (localServerStartup) await localServerStartup.catch(() => undefined)
    const usb = ensureDeviceUsb()
    if (!usb || !deviceServer) {
      return updateDeviceProvisioning({
        phase: 'error',
        errorCode: 'device_server_unavailable',
      })
    }

    trackDeviceView(event.sender)
    if (!deviceLeases.claim(event.sender.id)) return deviceProvisioning
    provisioningActive = true
    syncDisplayBrowser()
    updateDeviceProvisioning({
      scanning: false,
      phase: 'sending',
      activeDeviceId: request.deviceId,
      runtimeState: undefined,
      errorCode: undefined,
    })
    try {
      const result = await usb.provision(
        request,
        {
          serverId: deviceServer.serverId,
          deviceToken: deviceServer.authToken,
          fallbackHost: request.fallbackHost || preferredLanIpv4(),
          fallbackPort: deviceServer.port,
        },
        onDeviceProvisionProgress,
      )
      if (result.state === 'wifi_error') {
        return updateDeviceProvisioning({
          phase: 'wifi_error',
          runtimeState: 'wifi_error',
          errorCode: undefined,
        })
      }

      const snapshot = updateDeviceProvisioning({
        phase: 'ready',
        runtimeState: 'ready',
        errorCode: undefined,
      })
      postProvisionWaiters += 1
      syncDisplayBrowser()
      void (
        displayBrowser?.waitForDevice(result.deviceId, 15_000) ?? Promise.resolve(undefined)
      ).finally(() => {
        postProvisionWaiters = Math.max(0, postProvisionWaiters - 1)
        syncDisplayBrowser()
      })
      return snapshot
    } catch (error) {
      const errorCode = deviceProvisioningErrorCode(error)
      return updateDeviceProvisioning({
        phase: errorCode === 'cancelled' ? 'cancelled' : 'error',
        errorCode,
      })
    } finally {
      provisioningActive = false
      deviceLeases.finish(event.sender.id)
      syncDisplayBrowser()
    }
  })
  ipcMain.handle('codepulse:cancel-device-provisioning', (event) => {
    deviceLeases.cancelFor(event.sender.id)
    return deviceProvisioning
  })
}

function ensureDb(options?: { force?: boolean }): DB | null {
  if (db) return db
  if (!options?.force && Date.now() < dbRetryAfter) return null
  const dbPath = join(app.getPath('userData'), 'codepulse.sqlite')
  const detail = startupTimer.enabled ? formatSqliteSizeDetail(dbPath) : undefined
  startupTimer.measure(
    'db-open',
    () => {
      try {
        const opened = openDb(dbPath)
        db = opened.db
        dbRetryAfter = 0
        usageScanner = createUsageScanner(opened.sqlite)
        console.log(`[codepulse] SQLite ready at ${dbPath}`)
        if (pendingDbEvents.length > 0) {
          const queued = pendingDbEvents.splice(0)
          for (const event of queued) {
            try {
              persistEvent(db, event)
            } catch (err) {
              console.error('[codepulse] failed to persist buffered event', err)
            }
          }
        }
        if (deferredInitStarted && !usageScanTimer && !firstUsageScanTimer) {
          startUsageScans()
        }
      } catch (err) {
        db = null
        dbRetryAfter = Date.now() + DB_RETRY_COOLDOWN_MS
        console.error('[codepulse] SQLite unavailable - running without persistence', err)
        console.error(
          '[codepulse] Live dashboard still works; the Usage page stays empty until SQLite loads.',
        )
      }
    },
    detail,
  )
  return db
}

function ensureAmbientRuntime(): ReturnType<typeof createAmbientRuntime> {
  if (ambientRuntime) return ambientRuntime
  return startupTimer.measure('ambient-init', () => {
    const runtime = createAmbientRuntime(app.getPath('userData'), {
      pluginsChanged: () => broadcast('plugins:changed', undefined),
      status: () => hudSurface?.snapshot() ?? hub.snapshot(),
      automaticAllowed: () => inkAllowsAmbient(productShell!.snapshot().inkPlan, Date.now()),
      plan: () => productShell!.snapshot().inkPlan,
      changed: () => {
        if (inkUpdateBatch) return
        if (ambientRuntime) broadcast('codepulse:ambient-status', ambientRuntime.service.snapshot())
        notifyInkDisplayChanged()
      },
    })
    ambientRuntime = runtime
    const initialPlan = productShell!.snapshot().inkPlan
    const ambientConfig = runtime.service.getConfig()
    const initialEnabled = initialPlan.mode === 'cycle' && initialPlan.items.includes('ambient')
    if (
      ambientConfig.enabled !== initialEnabled ||
      ambientConfig.displayMinutes !== initialPlan.intervalMinutes
    ) {
      try {
        runtime.service.configure({
          ...ambientConfig,
          enabled: initialEnabled,
          displayMinutes: initialPlan.intervalMinutes,
        })
      } catch {
        console.warn('[codepulse] saved ambient settings could not follow the playlist')
      }
    }
    if (!shutdownStarted) runtime.service.start()
    return runtime
  })
}

function ensureAssistantRuntime(): ReturnType<typeof createAssistantRuntime> | undefined {
  if (assistantRuntime || assistantInitAttempted) return assistantRuntime
  assistantInitAttempted = true
  return startupTimer.measure('assistant-init', () => {
    try {
      const runtime = createAssistantRuntime(app.getPath('userData'), {
        automaticAllowed: () =>
          inkFeatureAt(productShell!.snapshot().inkPlan, Date.now()) === 'todos',
        pinned: () => {
          const plan = productShell!.snapshot().inkPlan
          return plan.mode === 'single' && plan.fixed === 'todos'
        },
        changed: () => {
          if (inkUpdateBatch) return
          if (assistantRuntime)
            broadcast('codepulse:assistant-status', assistantRuntime.service.snapshot())
          notifyInkDisplayChanged()
        },
        notify: (title) => {
          if (!Notification.isSupported()) return false
          const notification = new Notification({
            title: 'CodePulse · 待办提醒',
            body: title,
            silent: true,
          })
          notification.on('click', () => {
            productShell?.navigate('assistant')
            showWindow()
          })
          notification.show()
          return true
        },
      })
      assistantRuntime = runtime
      if (!shutdownStarted) runtime.service.start()
    } catch {
      console.error(
        '[codepulse] local assistant storage unavailable; existing work and usage remain available',
      )
    }
    return assistantRuntime
  })
}

function ensureDeviceUsb(): DeviceUsbManager {
  if (!deviceUsb) {
    deviceUsb = new DeviceUsbManager({
      onDevices: (devices) => updateDeviceProvisioning({ devices }),
    })
  }
  return deviceUsb
}

function syncDisplayBrowser(): void {
  const needed =
    !shutdownStarted &&
    (deviceScanActive ||
      provisioningActive ||
      postProvisionWaiters > 0 ||
      Boolean(screenWorkbench?.isOpen()))
  if (needed) {
    if (displayBrowser) return
    try {
      const browser = new DisplayDeviceBrowser({
        onUpdate: (displays) => updateDeviceProvisioning({ displays }),
        onError: (message) => console.warn(`[codepulse] display discovery: ${message}`),
      })
      browser.start()
      displayBrowser = browser
    } catch (error) {
      displayBrowser = null
      console.warn(`[codepulse] display discovery unavailable: ${safeErrorMessage(error)}`)
    }
    return
  }
  if (!displayBrowser) return
  const active = displayBrowser
  displayBrowser = null
  void active.close().catch(() => undefined)
}

function scheduleDeferredInit(): void {
  if (deferredInitStarted || shutdownStarted) return
  deferredInitStarted = true
  if (deferredInitTimer) {
    clearTimeout(deferredInitTimer)
    deferredInitTimer = null
  }
  // Yield one tick after ready-to-show so Chromium paints the first frame before secondary init.
  setImmediate(() => {
    if (shutdownStarted) return
    startupTimer.measure('deferred-init', () => {
      ensureDb()
      ensureAmbientRuntime()
      ensureAssistantRuntime()
      inkStatusRuntime?.refresh()
      startMaintenanceTimers()
    })
  })
}

async function startLocalAndDeviceServers(): Promise<void> {
  await startupTimer.measureAsync('local-server', async () => {
    try {
      // Binding/authentication must finish before hooks or LAN startup. Historical
      // hydration continues through Hub events and must not keep the UI/LAN offline.
      server = await startLocalServer({
        hub,
        mimoCookieProvider: provideMimoCookie,
        waitForInitialSync: false,
      })
      localServerReady = true
      console.log(`[codepulse] local server listening on ${server.url}`)
      console.log(
        `[codepulse] session-sync loading in background: ${hub.snapshot().agents.length} current agent slot(s)`,
      )
    } catch (err) {
      localServerReady = false
      server = null
      console.error('[codepulse] failed to start local server — hooks will NOT be configured', err)
    }
  })

  if (shutdownStarted) return

  hub.startWatchdog()

  // Wake from sleep / lid open: CLI may have advanced while we were frozen.
  try {
    powerMonitor.on('resume', () => {
      void server?.syncSessions()
    })
  } catch {
    // powerMonitor unavailable in some environments
  }

  // Only wire CLI hooks when our loopback server owns the port.
  if (localServerReady) {
    void refreshLocalAgents()
  } else {
    console.warn(
      '[codepulse] skipped agent hook configuration because local server is not listening',
    )
  }

  const deviceConfig = readDeviceServerConfig()
  if (deviceConfig.enabled) {
    const assistant = ensureAssistantRuntime()
    await startupTimer.measureAsync('device-server', async () => {
      try {
        deviceServer = await startDeviceServer({
          hub,
          registerWorkVoiceRoutes: (app) => registerWorkVoiceRoutes(app, workVoice!.delivery),
          registerAssistantRoutes: assistant
            ? (app) => registerAssistantRoutes(app, assistant.service)
            : undefined,
          projectStatus: projectDeviceDisplay,
          getDisplayConfig: () =>
            readDeviceDisplayConfig(join(app.getPath('userData'), 'device-display.json')),
          onStatusRead: () => {
            inkLastSeenAt = Date.now()
            inkStatusRuntime?.statusRead(inkLastSeenAt)
          },
          host: deviceConfig.host,
          port: deviceConfig.port,
          authToken: deviceConfig.authToken,
          onMdnsError: (message) => console.warn(`[codepulse] device mDNS: ${message}`),
        })
        console.log(`[codepulse] LAN device server listening on ${deviceServer.url}`)
        updateDeviceProvisioning({
          serverAvailable: true,
          serverId: deviceServer.serverId,
          serverPort: deviceServer.port,
        })
        inkStatusRuntime?.refresh()
        console.log(
          deviceServer.authTokenPath
            ? `[codepulse] device token stored at ${deviceServer.authTokenPath}`
            : '[codepulse] device token loaded from CODEPULSE_DEVICE_TOKEN',
        )
      } catch (err) {
        deviceServer = null
        console.error(
          `[codepulse] failed to start LAN device server (default token path: ${defaultDeviceAuthPath()})`,
          err,
        )
      }
    })
  }
}

async function bootstrap(): Promise<void> {
  startupTimer.setLogFile(join(app.getPath('userData'), 'startup-timing.log'))
  startupTimer.mark('app-ready')

  startupTimer.measure('core-init', () => {
    Menu.setApplicationMenu(null)
    notificationsEnabled = readNotificationsEnabled(notificationSettingsPath())
    workVoice = new WorkVoiceRuntime(
      readWorkVoiceTargets(join(app.getPath('userData'), 'work-voice-settings.json')),
      (snapshot) => broadcast('codepulse:work-voice', snapshot),
    )

    // Both presentations ship with this host, in development and inside app.asar.
    hudSurface = new HudSurface(
      hub,
      join(__dirname, '../hud'),
      join(app.getPath('userData'), 'hud-workspaces.json'),
      () => {
        if (!shutdownStarted) productShell?.refresh()
      },
      () => {
        if (shutdownStarted) return
        notifyInkDisplayChanged()
      },
      (orbPosition) => {
        if (!shutdownStarted) productShell?.setHudSettings({ orbPosition })
      },
    )
    hudSurface.registerIpc()
    screenWorkbench = new ScreenWorkbenchWindow({
      preload: join(__dirname, '../preload/index.js'),
      renderer: join(__dirname, '../renderer/index.html'),
      icon: appIconPath(),
      devUrl: process.env.ELECTRON_RENDERER_URL,
      onOpenChanged: () => syncDisplayBrowser(),
    })
    const shellStore = shellPreferenceStore(join(app.getPath('userData'), 'product-shell.json'))
    productShell = new ProductShell(
      shellStore.read(),
      shellStore.write,
      {
        hudAvailable: () => Boolean(hudSurface),
        hudVisible: () => hudSurface?.isVisible() ?? false,
        standard: showWindow,
        hud: () =>
          hudSurface?.open(
            mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : undefined,
          ),
        screen: () => screenWorkbench?.open(),
        hideStandard: () => {
          standardVisible = false
          mainWindow?.hide()
        },
        hideHud: () => hudSurface?.hide(),
        hudSettingsChanged: (settings) => hudSurface?.syncSettings(settings),
      },
      (state) => {
        if (inkUpdateBatch) return
        broadcast('codepulse:shell-status', state)
        ambientRuntime?.service.tick()
        notifyInkDisplayChanged()
      },
    )
    hudSurface.syncSettings(productShell.snapshot().hudSettings)

    inkStatusRuntime = new InkStatusRuntime({
      read: inkStatusInput,
      publish: (status) => broadcast('codepulse:ink-status', status),
      advance: () => {
        inkUpdateBatch++
        try {
          ambientRuntime?.service.tick()
        } finally {
          inkUpdateBatch--
        }
        if (ambientRuntime) broadcast('codepulse:ambient-status', ambientRuntime.service.snapshot())
        deviceServer?.notifyChanged()
        broadcast('codepulse:device-display', deviceDisplaySnapshot())
      },
    })
    initDeviceProvisioningState()
    wireHub()
    registerIpc()

    tray = new TrayController({
      onOpen: () => productShell?.restore(),
      onRestoreConfigsAndQuit: () => {
        void restoreConfigsAndQuit()
      },
      onQuit: () => {
        app.quit()
      },
    })
    // Until the dashboard restores the user's saved choice: Chinese on a Chinese
    // system, English elsewhere (including the POSIX C locale).
    setLocale(app.getLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en')
  })

  // Open the window immediately so Chromium boots in parallel with local-server startup.
  productShell!.restore()
  startupTimer.mark('bootstrap-window-requested')

  // Guarantee deferred services still start even if ready-to-show is delayed.
  deferredInitTimer = setTimeout(() => {
    deferredInitTimer = null
    scheduleDeferredInit()
  }, DEFERRED_INIT_FALLBACK_MS)
  deferredInitTimer.unref?.()

  localServerStartup = startLocalAndDeviceServers().finally(() => {
    localServerStartup = null
  })
  await localServerStartup
}

function initDeviceProvisioningState(): void {
  const fallbackHost = preferredLanIpv4()
  deviceProvisioning = {
    serverAvailable: deviceServer !== null,
    ...(deviceServer ? { serverId: deviceServer.serverId, serverPort: deviceServer.port } : {}),
    ...(fallbackHost ? { fallbackHost } : {}),
    scanning: false,
    devices: [],
    displays: [],
    phase: 'idle',
    updatedAt: Date.now(),
  }
}

function onDeviceProvisionProgress(progress: DeviceProvisionProgress): void {
  updateDeviceProvisioning({
    activeDeviceId: progress.deviceId,
    phase: progress.state,
    ...(progress.state === 'sending' ? {} : { runtimeState: progress.state }),
    errorCode: undefined,
  })
}

function preferredLanIpv4(): string | undefined {
  const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
  const ipv4 = addresses.filter(
    (address) => address.family === 'IPv4' && !address.internal && address.address !== '0.0.0.0',
  )
  return (
    ipv4.find((address) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address.address))
      ?.address ?? ipv4[0]?.address
  )
}

function parseProvisioningRequest(value: unknown): DeviceProvisioningRequest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (
    typeof input['path'] !== 'string' ||
    typeof input['deviceId'] !== 'string' ||
    typeof input['wifiSsid'] !== 'string' ||
    typeof input['wifiPassword'] !== 'string' ||
    (input['fallbackHost'] !== undefined && typeof input['fallbackHost'] !== 'string') ||
    (input['fallbackPort'] !== undefined && typeof input['fallbackPort'] !== 'number')
  ) {
    return undefined
  }
  return {
    path: input['path'],
    deviceId: input['deviceId'],
    wifiSsid: input['wifiSsid'],
    wifiPassword: input['wifiPassword'],
    ...(typeof input['fallbackHost'] === 'string' ? { fallbackHost: input['fallbackHost'] } : {}),
    ...(typeof input['fallbackPort'] === 'number' ? { fallbackPort: input['fallbackPort'] } : {}),
  }
}

function deviceProvisioningErrorCode(error: unknown): DeviceProvisioningErrorCode {
  return error instanceof DeviceProvisioningFailure ? error.code : 'unknown'
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}

function startMaintenanceTimers(): void {
  startUsageScans()

  if (firstPruneTimer) clearTimeout(firstPruneTimer)
  firstPruneTimer = setTimeout(() => {
    firstPruneTimer = null
    prunePersistedEvents(true)
  }, EVENT_FIRST_PRUNE_DELAY_MS)
  firstPruneTimer.unref?.()

  if (pruneTimer) clearInterval(pruneTimer)
  pruneTimer = setInterval(() => prunePersistedEvents(false), EVENT_PRUNE_INTERVAL_MS)
  pruneTimer.unref?.()

  if (firstUpdateTimer) clearTimeout(firstUpdateTimer)
  firstUpdateTimer = setTimeout(() => {
    firstUpdateTimer = null
    void checkForUpdatesOnce()
  }, UPDATE_FIRST_CHECK_DELAY_MS)
  firstUpdateTimer.unref?.()

  if (updateTimer) clearInterval(updateTimer)
  updateTimer = setInterval(() => {
    void checkForUpdatesOnce()
  }, UPDATE_CHECK_INTERVAL_MS)
  updateTimer.unref?.()
}

async function shutdownRuntime(): Promise<void> {
  workVoice?.close()
  inkStatusRuntime?.stop()
  assistantRuntime?.service.stop()
  screenWorkbench?.destroy()
  ambientRuntime?.service.stop()
  focusSync.cancel()
  hub.stopWatchdog()
  stopMaintenanceTimers()
  tray?.destroy()

  const cleanup = Promise.allSettled([
    deviceUsb?.close(),
    displayBrowser?.close(),
    server?.close(),
    deviceServer?.close(),
  ])
  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      cleanup,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 2_000)
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
    assistantRuntime?.close()
  }
}

function stopMaintenanceTimers(): void {
  if (deferredInitTimer) clearTimeout(deferredInitTimer)
  if (firstPruneTimer) clearTimeout(firstPruneTimer)
  if (pruneTimer) clearInterval(pruneTimer)
  if (firstUpdateTimer) clearTimeout(firstUpdateTimer)
  if (updateTimer) clearInterval(updateTimer)
  if (firstUsageScanTimer) clearTimeout(firstUsageScanTimer)
  if (usageScanTimer) clearInterval(usageScanTimer)
  deferredInitTimer = null
  firstPruneTimer = null
  pruneTimer = null
  firstUpdateTimer = null
  updateTimer = null
  firstUsageScanTimer = null
  usageScanTimer = null
}

/** Background rescans keep the ledger current; the dashboard also rescans on open. */
const USAGE_SCAN_INTERVAL_MS = 60_000
const USAGE_IDLE_SCAN_INTERVAL_MS = 5 * 60_000
const USAGE_FIRST_SCAN_DELAY_MS = 15_000

function createUsageScanner(
  sqlite: ConstructorParameters<typeof UsageScanner>[0]['sqlite'],
): UsageScanner {
  const home = homedir()
  const claudeHome = process.env['CLAUDE_HOME'] ?? join(home, '.claude')
  const codexHome = process.env['CODEX_HOME'] ?? join(home, '.codex')
  const opencodeHome = process.env['OPENCODE_DATA_DIR'] ?? join(home, '.local', 'share', 'opencode')
  return new UsageScanner({
    sqlite,
    claudeProjectsDir: join(claudeHome, 'projects'),
    codexSessionsDir: join(codexHome, 'sessions'),
    readOpencodeTotals: () => readOpencodeUsageTotals(opencodeHome),
  })
}

function runUsageScan(): Promise<void> {
  if (!usageScanner) return Promise.resolve()
  usageDirty = false
  return usageScanner.scan().then(
    (result) => {
      if (result.changedFiles > 0) {
        console.log(
          `[codepulse] usage scan: ${result.changedFiles}/${result.files} files, ` +
            `${result.records} requests, ${result.prompts} prompts in ${result.durationMs}ms`,
        )
      }
    },
    (err) => {
      usageDirty = true
      console.error('[codepulse] usage scan failed', err)
    },
  )
}

function startUsageScans(): void {
  if (!usageScanner) return
  if (firstUsageScanTimer) clearTimeout(firstUsageScanTimer)
  firstUsageScanTimer = setTimeout(() => {
    firstUsageScanTimer = null
    void runUsageScan()
  }, USAGE_FIRST_SCAN_DELAY_MS)
  firstUsageScanTimer.unref?.()
  if (usageScanTimer) clearInterval(usageScanTimer)
  usageScanTimer = setInterval(() => {
    if (!usageScanner) return
    const lastScan = usageScanner.lastScanAt
    if (
      !usageDirty &&
      lastScan !== undefined &&
      Date.now() - lastScan < USAGE_IDLE_SCAN_INTERVAL_MS
    ) {
      return
    }
    void runUsageScan()
  }, USAGE_SCAN_INTERVAL_MS)
  usageScanTimer.unref?.()
}

async function getUsageSnapshot(
  query: Partial<UsageLedgerQuery> | undefined,
): Promise<UsageLedgerSnapshot | null> {
  ensureDb({ force: true })
  const sqlite = usageScanner?.options.sqlite
  if (!sqlite) return null
  await runUsageScan()
  const range = query?.range === 'today' || query?.range === '30d' ? query.range : '7d'
  const granularity =
    query?.granularity === 'week' || query?.granularity === 'month' ? query.granularity : 'day'
  return {
    ...queryUsageLedger(sqlite, { range, granularity }),
    scannedAt: usageScanner?.lastScanAt,
  }
}

function prunePersistedEvents(measureStartup = false): void {
  if (!db) return
  const run = (): void => {
    try {
      pruneEventsBefore(db!, Date.now() - EVENT_RETENTION_MS)
    } catch (err) {
      console.error('[codepulse] failed to prune old events', err)
    }
  }
  if (!measureStartup) {
    run()
    return
  }
  const detail = startupTimer.enabled
    ? formatSqliteSizeDetail(join(app.getPath('userData'), 'codepulse.sqlite'))
    : undefined
  startupTimer.measure('db-prune-events', run, detail)
}

function updateTrayIfChanged(snapshot: StatusSnapshot): void {
  const key = trayStatusKey(snapshot)
  if (key === lastTrayStatusKey) return
  lastTrayStatusKey = key
  tray?.update(snapshot)
}

async function checkForUpdatesOnce(): Promise<UpdateInfo | null> {
  if (!shouldCheckForUpdates() || checkingUpdate) return latestUpdate
  checkingUpdate = true
  try {
    const update = await checkForUpdate(app.getVersion())
    // Snooze may have been set while the network request was in flight.
    if (isUpdateSnoozed(readUpdateSnoozeUntil())) {
      latestUpdate = null
      return null
    }
    latestUpdate = update
    if (update) broadcast('codepulse:update-available', update)
    return update
  } catch (err) {
    console.error('[codepulse] failed to check for updates', err)
    return null
  } finally {
    checkingUpdate = false
  }
}

/** User chose not to update now — suppress checks + prompts for 24 hours. */
function dismissUpdateForSnooze(): void {
  latestUpdate = null
  writeUpdateSnoozeUntil(computeUpdateSnoozeUntil())
  console.log('[codepulse] update check snoozed for 24h after user dismiss')
}

function updateSnoozePath(): string {
  return join(app.getPath('userData'), 'update-snooze.json')
}

function readUpdateSnoozeUntil(): number | undefined {
  try {
    const raw = JSON.parse(readFileSync(updateSnoozePath(), 'utf8')) as { until?: unknown }
    return typeof raw.until === 'number' && Number.isFinite(raw.until) ? raw.until : undefined
  } catch {
    return undefined
  }
}

function writeUpdateSnoozeUntil(until: number): void {
  try {
    writeFileSync(
      updateSnoozePath(),
      `${JSON.stringify({ until, updatedAt: Date.now() }, null, 2)}\n`,
      'utf8',
    )
  } catch (err) {
    console.error('[codepulse] failed to write update snooze', err)
  }
}

function clearUpdateSnooze(): void {
  try {
    unlinkSync(updateSnoozePath())
  } catch {
    // missing file is fine
  }
}

async function installLatestUpdate(): Promise<UpdateInstallResult> {
  if (installingUpdate) return { ok: false, error: 'Update installation is already running.' }
  installingUpdate = true

  try {
    // Installing means the user is acting on an update — lift any prior snooze.
    clearUpdateSnooze()
    const update = latestUpdate ?? (await checkForUpdatesOnce())
    if (!update) return { ok: false, error: 'No update is available.' }

    if (!update.installable) {
      await shell.openExternal(update.releaseUrl)
      return { ok: true }
    }

    broadcastUpdateProgress({ phase: 'preparing', received: 0, percent: 0 })

    const installerPath = await downloadInstaller(
      update,
      join(app.getPath('temp'), 'CodePulse', 'updates', update.tag),
      (progress) =>
        broadcastUpdateProgress({
          phase: progress.phase ?? 'downloading',
          received: progress.received,
          total: progress.total,
          percent: progress.percent,
        }),
    )

    // Download finished — show install/launch progress before we quit.
    broadcastUpdateProgress({
      phase: 'launching',
      received: 0,
      percent: 100,
    })
    // Give the renderer a beat to paint the install progress bar.
    await sleep(350)

    // Hide the modal window first so Windows UAC / NSIS UI is not covered.
    try {
      mainWindow?.setAlwaysOnTop(false)
      mainWindow?.hide()
    } catch {
      // ignore window hide failures
    }

    // Detached spawn: shell.openPath can block on UAC and leave the UI stuck on
    // "installing". Wait for spawn confirmation before quitting so a failed
    // launch restores the window and reports an error instead of exiting silently.
    await launchInstallerDetached(installerPath)

    // Exit ASAP so the installer can replace files; delay only enough for IPC to flush.
    setTimeout(() => {
      app.exit(0)
    }, 200).unref?.()
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('[codepulse] failed to install update', err)
    // Restore window if download or installer launch failed after hide.
    try {
      mainWindow?.show()
    } catch {
      // ignore
    }
    // Offer the release page so users can install manually when GitHub is unreachable.
    try {
      const releaseUrl = latestUpdate?.releaseUrl
      if (releaseUrl && /timed out|All download sources failed|ENOTFOUND|ECONN/i.test(message)) {
        await shell.openExternal(releaseUrl)
      }
    } catch {
      // ignore
    }
    return { ok: false, error: message }
  } finally {
    installingUpdate = false
  }
}

function broadcastUpdateProgress(progress: UpdateDownloadProgress): void {
  broadcast('codepulse:update-progress', progress)
}

/**
 * Launch the NSIS installer without waiting for it to finish (or for UAC),
 * but wait for OS process spawn confirmation so launch errors are surfaced.
 * Using detached+unref keeps the child alive after CodePulse exits.
 */
export function launchInstallerDetached(
  installerPath: string,
  spawnImpl: typeof spawn = spawn,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof spawn>
    try {
      child = spawnImpl(installerPath, [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
    } catch (err) {
      console.error('[codepulse] failed to launch installer', err)
      reject(err)
      return
    }
    child.once('error', (err) => {
      console.error('[codepulse] failed to launch installer', err)
      if (!settled) {
        settled = true
        reject(err)
      }
    })
    child.once('spawn', () => {
      if (!settled) {
        settled = true
        child.unref()
        resolve()
      }
    })
  })
}

function shouldCheckForUpdates(): boolean {
  if (process.env[DISABLE_UPDATE_CHECK_ENV] === '1') return false
  // User tapped "later" — no network poll and no modal for 24h.
  if (isUpdateSnoozed(readUpdateSnoozeUntil())) return false
  return true
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Tray menus should rebuild only when labels/state change — not on every
 * token % / lastEventAt tick (tool storms used to rebuild the menu constantly).
 */
function trayStatusKey(snapshot: StatusSnapshot): string {
  return JSON.stringify({
    overall: snapshot.overall,
    agents: snapshot.agents
      .filter((agent) => !agent.taskHidden)
      .map((agent) => ({
        t: agent.agentType,
        s: agent.state,
        u: agent.unread,
        w: agent.workspacePath ?? '',
        m: agent.model ?? '',
      })),
  })
}

/** Set once CLI configs were restored, so nothing re-adds hooks before quitting. */
let agentConfigsRestored = false

async function configureLocalAgents(): Promise<void> {
  if (agentConfigsRestored) return
  // Prefer the token the local server is actually enforcing; fall back to disk.
  const localAuthToken = server?.authToken
  const result = await configureAgents({
    hookBinDir: hookBinDir(),
    ...(localAuthToken ? { localAuthToken } : {}),
  })
  for (const [agent, status] of Object.entries(result)) {
    if (status.error) {
      console.error(`[codepulse] failed to configure ${agent}`, status.error)
      continue
    }
    if (status.changed) console.log(`[codepulse] configured ${agent} hooks at ${status.path}`)
  }
}

async function cleanupLocalAgents(): Promise<void> {
  const result = await cleanupAgents({ hookBinDir: hookBinDir() })
  for (const [agent, status] of Object.entries(result)) {
    if (status.error) {
      console.error(`[codepulse] failed to clean ${agent}`, status.error)
      continue
    }
    if (status.changed) console.log(`[codepulse] cleaned ${agent} hooks at ${status.path}`)
  }
}

/**
 * Uninstall helper for macOS / Linux, where removing the app runs no uninstaller:
 * restore the CLI configs CodePulse changed, then quit.
 */
async function restoreConfigsAndQuit(): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'question',
    buttons: ['还原并退出 / Restore & Quit', '取消 / Cancel'],
    defaultId: 0,
    cancelId: 1,
    title: 'CodePulse',
    message: '还原 Claude Code / Codex / Grok / Kimi 的配置？\nRestore CLI configs?',
    detail:
      '将 CLI 配置恢复到安装 CodePulse 之前的状态，然后退出。之后可直接删除应用；再次启动 CodePulse 会重新接入。\n' +
      'Puts CLI configs back to how they were before CodePulse, then quits. You can then delete the app; launching CodePulse again re-enables it.',
  })
  if (response !== 0) return
  agentConfigsRestored = true
  try {
    await cleanupLocalAgents()
  } catch (err) {
    console.error('[codepulse] restore failed', err)
  }
  app.quit()
}

function refreshLocalAgents(): Promise<Agent[]> {
  return agentRefresh.refresh(localServerReady)
}

startupTimer.mark('module-loaded')
app.setName('CodePulse')
if (process.platform === 'win32') {
  app.setAppUserModelId('CodePulse')
}

const cleanupMode = process.argv.includes('--cleanup-config')
if (cleanupMode) {
  app
    .whenReady()
    .then(async () => {
      await cleanupLocalAgents()
      app.quit()
    })
    .catch((err) => {
      console.error('[codepulse] cleanup failed', err)
      app.exit(1)
    })
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // Background sync, watchers and timers must never take the tray app down or
  // surface Electron's "JavaScript error in the main process" dialog.
  process.on('uncaughtException', (err) => {
    console.error('[codepulse] uncaught exception', err)
  })
  process.on('unhandledRejection', (reason) => {
    console.error('[codepulse] unhandled rejection', reason)
  })

  app.on('second-instance', () => productShell?.restore())

  app
    .whenReady()
    .then(bootstrap)
    .catch((err) => {
      // Without a window or tray the process would linger invisibly and keep the
      // single-instance lock, so every later launch would silently exit.
      console.error('[codepulse] bootstrap failed', err)
      dialog.showErrorBox(
        'CodePulse',
        `CodePulse failed to start / 启动失败:
${err instanceof Error ? err.message : String(err)}`,
      )
      app.exit(1)
    })

  app.on('window-all-closed', () => {
    // Keep running in the system tray.
  })

  app.on('activate', () => {
    productShell?.restore()
  })

  app.on('before-quit', (event) => {
    if (shutdownStarted) return
    event.preventDefault()
    shutdownStarted = true
    hudSurface?.stop()
    void shutdownRuntime().finally(() => app.quit())
  })
}
