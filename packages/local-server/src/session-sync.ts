/**
 * 主动扫描本机 **当前打开的** CLI 会话，把项目/上下文/额度灌进 StatusHub。
 *
 * 只同步「用户正从这个项目开着 CLI」的槽位，不把磁盘上沉寂/历史项目拉出来：
 * - Grok：仅 `active_sessions.json` 且进程仍存活
 * - Codex：近期 rollout 提供元数据，真实轮次/token 进展才是工作证据；浏览写盘不是工作
 * - Claude：仅 `~/.claude/sessions/{pid}.json` 且 pid 仍存活；上下文从 projects transcript 尾部读取
 *
 * 其它：启动 await 首扫、稳态轮询、目录监听、指纹增量 ingest。
 *
 * @module local-server/session-sync

 */
import { watch, type FSWatcher } from 'node:fs'
import { createHash } from 'node:crypto'
import { access, readdir, readFile, stat, open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, posix as posixPath, win32 as win32Path } from 'node:path'
import {
  codexQuotaFamily,
  isActiveState,
  isCodexAuxiliarySession,
  type AgentEvent,
  type StatusSnapshot,
  type TokenPayload,
  type TurnTiming,
} from '@codepulse/shared'
import type { StatusHub } from '@codepulse/core'
import { commonBinDirectories } from './agent-detect.js'
import {
  asRecord,
  pickNumber,
  pickRateLimitId,
  pickRateLimitName,
  pickRateLimits,
} from '@codepulse/adapters'
import {
  readCodexQuotaObservationFromFile,
  readCodexRolloutSnapshotFromFile,
  type CodexQuotaObservation,
  type CodexRolloutSnapshot,
} from './quota-watcher.js'
import { codexModelCacheRevision } from './codex-model-cache.js'
import { CodexSessionTitles } from './codex-session-titles.js'
import {
  mergeClaudeContextWithQuota,
  resolveClaudeAccountQuota,
  type ClaudeQuotaSnapshot,
} from './claude-quota.js'
import { resolveKimiAccountQuota, type KimiQuotaSnapshot } from './kimi-quota.js'
import { WorkspacePathResolver } from './workspace-path.js'
import { readOpencodeSessions, type OpencodeSessionSnapshot } from './opencode-db.js'
import {
  resolveMimoTokenPlanQuota,
  type MimoCookieProvider,
  type MimoQuotaSnapshot,
} from './mimo-quota.js'

const MAX_CODEX_FILES = 80
/** Metadata candidates inspected before choosing the bounded deep-scan set. */
const MAX_CODEX_DISCOVERY_FILES = MAX_CODEX_FILES * 3
/** Hard limits for one Codex rollout discovery pass. */
export const CODEX_ROLLOUT_DISCOVERY_LIMITS = {
  directoryReads: 32,
  entryVisits: 2_048,
  fileStats: 512,
  fileStatsPerDirectory: 128,
} as const
/** Avoid opening hundreds of rollout headers at once on slower local disks. */
const CODEX_META_READ_CONCURRENCY = 8
const CODEX_META_HEAD = 512 * 1024
/** Rare oversized session headers are extended through their first JSONL row. */
const CODEX_META_FIRST_LINE_MAX = 4 * 1024 * 1024
/** Align with quota-watcher / hooks tails so token_count is not buried under tool noise. */
const CODEX_TAIL = 4 * 1024 * 1024
/**
 * Codex 无 active_sessions：用 rollout mtime 近似「CLI 仍活跃」。
 * 与 StatusHub 空闲 5 分钟剔除对齐——超过该窗口的 rollout 不再拉起项目卡片。
 * 仍要求本机有 codex 进程，避免把历史沉寂项目拉出来。

 */
const CODEX_LIVE_MS = 5 * 60_000
/** Kimi has no active-session registry; recent wire activity plus a live process is authoritative. */
const KIMI_LIVE_MS = 5 * 60_000
/** OpenCode rows count as live while their session keeps updating; matches hub idle expiry. */
const OPENCODE_LIVE_MS = 5 * 60_000
/** MiMo plan credits move per request; a minute keeps the bar current without hammering the console. */
const MIMO_QUOTA_REFRESH_MS = 60_000
/** Retry sooner while logged out or offline so a fresh login shows up promptly. */
const MIMO_QUOTA_RETRY_MS = 15_000
/** Kimi's account endpoint is independent of wire activity; avoid polling it every steady scan. */
const KIMI_QUOTA_REFRESH_MS = 30_000
/** Claude's OAuth endpoint is account-wide and must not run on every filesystem scan. */
const CLAUDE_QUOTA_REFRESH_MS = 30_000
/** Bound the parsed rollout cache while retaining two full live-scan generations. */
const MAX_CODEX_CACHE_ENTRIES = MAX_CODEX_FILES * 2
/** Maximum server reset-time jitter accepted as one canonical quota period. */
const QUOTA_RESET_TOLERANCE_MS = 60_000
/** 进程在线但完全无近期写入时，取最近一份 rollout 只刷新账号额度（不复活多项目卡片）。 */
const CODEX_QUOTA_FALLBACK_MS = 48 * 60 * 60_000
/** Fewer boot rescans → less mutex pile-up; 0 + 0.5s + 2s still catches late writers. */
const BOOT_OFFSETS_MS = [0, 500, 2_000] as const
/** Active fallback rescan interval while a visible task is running or awaiting input. */
export const ACTIVE_STEADY_INTERVAL_MS = 5_000
/** Idle fallback rescan interval when no task is active; hooks and fs.watch cover live changes. */
export const IDLE_STEADY_INTERVAL_MS = 30_000
/** Coalesce bursty multi-file writes without waiting half a second. */
const WATCH_DEBOUNCE_MS = 200
/** Cache process-list results across active steady scans and watch bursts without delaying idle fallback. */
export const CLI_ALIVE_CACHE_MS = 15_000
/** Cache filesystem-only CLI presence checks so uninstalled tools do not spawn process queries. */
export const CLI_INSTALL_CACHE_MS = 60_000
const CLI_ALIVE_TIMEOUT_MS = 1_000
/** Allows for Windows PowerShell startup plus the CIM process-tree query. */
const CLI_ALIVE_WINDOWS_TIMEOUT_MS = 3_000
/** Reuse stable root/target descendant classifications between process scans. */
export const CLI_CLASSIFICATION_CACHE_MS = 5 * 60_000
const GROK_BILLING_MSG = 'billing: fetched credits config'
const CLAUDE_TRANSCRIPT_TAIL = 512 * 1024
/** Claude transcript rows lack turn IDs, so start/duration matching stays deliberately tight. */
const CLAUDE_DURATION_START_MATCH_TOLERANCE_MS = 5_000
const DEFAULT_CLAUDE_CONTEXT_WINDOW = pickNumberEnv(process.env.CODEPULSE_CONTEXT_WINDOW) ?? 200_000

/** Testable process-list query options for {@link isCliProcessAlive}. */
export interface CliProcessAliveOptions {
  /** Process identifiers, or a live reader, for CodePulse background services. */
  excludedProcessIds?: Iterable<number> | (() => Iterable<number>)
  /** Target operating system; defaults to the current platform. */
  platform?: NodeJS.Platform
  /** Process-list command seam used by unit tests. */
  runCommand?: (command: string, args: readonly string[]) => Promise<string>
  /** Clock override used by cache-expiration tests. */
  now?: () => number
  /** Controls process-list caching; defaults to enabled unless `runCommand` is injected. */
  useCache?: boolean
  /** Re-queries when the cached result is `false`, preserving cached `true` hits. */
  bypassNegativeCache?: boolean
}

/** Options for filesystem-only CLI presence detection in {@link isCliToolInstalled}. */
export interface CliToolInstalledOptions {
  /** CLI data directory (for example `~/.codex` or `~/.kimi-code`). */
  cliHome: string
  /** User home directory used for common Unix bin locations. */
  userHome?: string
  /** Environment variables checked for `*_CLI_PATH` and `PATH`. */
  env?: NodeJS.ProcessEnv
  /** Target operating system; defaults to the current platform. */
  platform?: NodeJS.Platform
  /** Injectable filesystem existence probe for unit tests. */
  pathExists?: (path: string) => Promise<boolean>
}

/** One process-table row used to identify CodePulse-owned descendants. */
interface ProcessInfo {
  pid: number
  parentPid: number
}

/** Minimal directory entry contract used by rollout discovery and its tests. */
interface RolloutDirectoryEntry {
  name: string
  isDirectory(): boolean
  isFile(): boolean
}

/** Read-only filesystem seam for bounded rollout discovery tests. */
export interface CodexRolloutDiscoveryFs {
  /** Lists one directory with file-type metadata. */
  readdir(dir: string): Promise<RolloutDirectoryEntry[]>
  /** Reads the content/change revision fields used by discovery. */
  stat(path: string): Promise<{ mtimeMs: number; ctimeMs?: number; size: number }>
}

/** Mutable access counters shared by one bounded rollout walk. */
interface RolloutDiscoveryBudget {
  directoryReads: number
  entryVisits: number
  fileStats: number
}

/** Configures filesystem roots, timing, and test seams for {@link SessionSyncService}. */
export interface SessionSyncOptions {
  hub: StatusHub
  codexHome?: string
  grokHome?: string
  kimiHome?: string
  claudeHome?: string
  /** OpenCode 数据目录（默认 `~/.local/share/opencode`，可用 OPENCODE_DATA_DIR 覆盖）。 */
  opencodeHome?: string
  /**
   * 用户主目录（OAuth credentials + `~/.codepulse/claude-quota.json`）。
   * 测试传入临时目录以免读到本机真实额度缓存。

   */
  userHome?: string
  now?: () => number
  /** 测试时可关闭文件监听 */
  disableWatch?: boolean
  /** Creates a filesystem watcher; tests may provide deterministic change events. */
  watchFactory?: (
    root: string,
    onChange: (eventType?: string, filename?: string | Buffer | null) => void,
    options?: { recursive?: boolean },
  ) => Pick<FSWatcher, 'on' | 'close'>
  /** 测试注入：排除 CodePulse 自有 PID 后是否仍有 Codex CLI 进程。 */
  codexProcessAlive?: (excludedProcessIds: () => Iterable<number>) => boolean | Promise<boolean>
  /** Returns CodePulse-owned Codex PIDs that liveness detection must ignore. */
  excludedCodexProcessIds?: () => Iterable<number>
  /** Test seam for Kimi's process-level active-session guard. */
  kimiProcessAlive?: () => boolean | Promise<boolean>
  /** Test seam for Kimi's managed account-usage endpoint. */
  kimiQuotaResolver?: () => Promise<KimiQuotaSnapshot | undefined>
  /** Supplies the MiMo console cookie (desktop login window); omitted means no MiMo quota. */
  mimoCookieProvider?: MimoCookieProvider
  /** Test seam for the MiMo Token Plan quota resolver. */
  mimoQuotaResolver?: () => Promise<MimoQuotaSnapshot | undefined>
  /** Test seam for Claude's OAuth/cache account-usage resolver. */
  claudeQuotaResolver?: () => Promise<ClaudeQuotaSnapshot | undefined>
  /** Test seam for parsing a Codex rollout tail. */
  codexRolloutReader?: (
    sourcePath: string,
    options?: { expectedTerminalTurnId?: string },
  ) => Promise<CodexRolloutSnapshot>
  /** Test seam for the lightweight account-quota fallback reader. */
  codexQuotaRolloutReader?: (sourcePath: string) => Promise<CodexQuotaObservation>
  /** Test seam for reading OpenCode sessions from its local database. */
  opencodeSessionReader?: (
    opencodeHome: string,
  ) => Promise<OpencodeSessionSnapshot[]> | OpencodeSessionSnapshot[]
  /** Whether Codex App Server owns account quota instead of rollout JSONL. */
  isCodexQuotaAuthoritative?: () => boolean
  /** 测试注入：Grok/Claude session 的 pid 是否存活 */
  isPidAlive?: (pid: number) => boolean
  /** 测试/嵌入时可替换 realpath 解析器。 */
  workspacePathResolver?: Pick<WorkspacePathResolver, 'resolve'>
  /** Fallback rescan interval while a visible task is active (defaults to {@link ACTIVE_STEADY_INTERVAL_MS}). */
  activeSteadyIntervalMs?: number
  /** Fallback rescan interval when no visible task is active (defaults to {@link IDLE_STEADY_INTERVAL_MS}). */
  idleSteadyIntervalMs?: number
  /** Optional seam overriding local CLI installation detection for Codex/Kimi liveness guards. */
  isCliInstalled?: (kind: 'codex' | 'kimi') => boolean | Promise<boolean>
}

/** A CLI source that can be scanned independently after a filesystem change. */
export type SessionSyncSource = 'codex' | 'grok' | 'claude_code' | 'kimi' | 'opencode'

/** Full-scan source set used for boot, steady polling, and explicit refreshes. */
const ALL_SYNC_SOURCES: readonly SessionSyncSource[] = [
  'codex',
  'grok',
  'claude_code',
  'kimi',
  'opencode',
]

/**
 * Filters filesystem watcher notifications so SQLite sidecars (`-shm`, `-wal`,
 * `-journal`) and unrelated OpenCode data files never trigger self-loop rescans.
 *
 * @param source CLI source owning the watched path.
 * @param filename Optional relative path reported by `fs.watch`.
 * @returns `true` when the change should schedule a debounced source scan.
 */
export function shouldTriggerWatchSync(
  source: SessionSyncSource,
  filename?: string | Buffer | null,
): boolean {
  if (filename == null) return true
  const raw = (typeof filename === 'string' ? filename : filename.toString('utf8'))
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()
    .toLowerCase()
  if (!raw) return true
  if (source === 'opencode') {
    return raw === 'opencode.db'
  }
  if (raw.endsWith('-shm') || raw.endsWith('-wal') || raw.endsWith('-journal')) {
    return false
  }
  return true
}

/** Hydrates live CLI sessions into StatusHub from disk while avoiding historical sessions. */
export class SessionSyncService {
  private readonly hub: StatusHub
  private readonly codexHome: string
  private readonly codexTitles: CodexSessionTitles
  private readonly grokHome: string
  private readonly kimiHome: string
  private readonly claudeHome: string
  private readonly opencodeHome: string
  private readonly userHome: string
  private readonly now: () => number
  private readonly disableWatch: boolean
  private readonly watchFactory: NonNullable<SessionSyncOptions['watchFactory']>
  private readonly codexProcessAlive: (
    excludedProcessIds: () => Iterable<number>,
  ) => boolean | Promise<boolean>
  private readonly excludedCodexProcessIds: () => Iterable<number>
  private readonly kimiProcessAlive: () => boolean | Promise<boolean>
  private readonly kimiQuotaResolver: () => Promise<KimiQuotaSnapshot | undefined>
  private readonly mimoQuotaResolver: () => Promise<MimoQuotaSnapshot | undefined>
  private readonly opencodeSessionReader: (
    opencodeHome: string,
  ) => Promise<OpencodeSessionSnapshot[]> | OpencodeSessionSnapshot[]
  private readonly claudeQuotaResolver: () => Promise<ClaudeQuotaSnapshot | undefined>
  private readonly codexRolloutReader: (
    sourcePath: string,
    options?: { expectedTerminalTurnId?: string },
  ) => Promise<CodexRolloutSnapshot>
  private readonly codexQuotaRolloutReader: (sourcePath: string) => Promise<CodexQuotaObservation>
  private readonly isCodexQuotaAuthoritative: () => boolean
  private readonly pidAlive: (pid: number) => boolean
  /** Canonicalizes aliases before dedupe keys and fingerprints are calculated. */
  private readonly workspacePaths: Pick<WorkspacePathResolver, 'resolve'>
  private readonly activeSteadyIntervalMs: number
  private readonly idleSteadyIntervalMs: number
  private readonly customCliInstalled?: (kind: 'codex' | 'kimi') => boolean | Promise<boolean>
  private readonly gateCodexByInstall: boolean
  private readonly gateKimiByInstall: boolean
  private readonly installedCache = new Map<'codex' | 'kimi', { value: boolean; at: number }>()
  private timers: NodeJS.Timeout[] = []
  private steady?: NodeJS.Timeout
  private steadyDueAt?: number
  private steadyInFlight?: Promise<void>
  private lastSteadyScanAt?: number
  private lastHubActive = false
  private watchDebounce?: NodeJS.Timeout
  private readonly customOpencodeReader: boolean
  private opencodeReadInFlight = false
  private opencodeDbCache?: { revision: string; snapshots: OpencodeSessionSnapshot[] }
  private readonly onHubStatus = (snapshot: StatusSnapshot): void => {
    this.handleHubStatus(snapshot)
  }
  private readonly onHubEvent = (event: AgentEvent): void => {
    this.handleHubEvent(event)
  }
  /**
   * CLI families with a Hub runtime row, seeded from one snapshot and then kept
   * current from Hub events so install rechecks never rebuild a full snapshot.
   */
  private hubCliKinds?: Set<'codex' | 'kimi'>
  private readonly onHubCliKindEvent = (event: AgentEvent): void => {
    if (event.source === 'codex' || event.source === 'kimi') this.hubCliKinds?.add(event.source)
  }
  private watchers: Array<Pick<FSWatcher, 'on' | 'close'>> = []
  /** Sources touched by fs.watch since the last debounced, source-scoped watch scan. */
  private dirtySources = new Set<SessionSyncSource>()
  /** Sources requested while a scan is active; drained as a coalesced trailing generation. */
  private pendingSyncSources = new Set<SessionSyncSource>()
  /** Trigger labels coalesced with {@link pendingSyncSources} for diagnostics. */
  private pendingSyncReasons = new Set<string>()
  /** Callers waiting for the next coalesced generation rather than the active one. */
  private pendingSyncWaiters: Array<() => void> = []
  /** Callers waiting for an active generation that stop must also release. */
  private activeSyncWaiters = new Set<() => void>()
  private pendingSyncQueuedAt?: number
  private activeSync?: Promise<void>
  private stopped = false
  private lastLogAt = 0
  private kimiQuota?: KimiQuotaSnapshot
  private nextKimiQuotaRefreshAt = 0
  private mimoQuota?: MimoQuotaSnapshot
  private nextMimoQuotaRefreshAt = 0
  private claudeQuota?: ClaudeQuotaSnapshot
  private claudeQuotaRefresh?: Promise<ClaudeQuotaSnapshot | undefined>
  private nextClaudeQuotaRefreshAt = 0
  /** Account-wide Codex quota snapshots retained across transient rollout-set changes. */
  private codexAccountQuotaFamilies: CodexAccountQuotaFamilies = {}
  /** Parsed rollout data keyed by path and invalidated by size, mtime, or quota reset. */
  private codexRolloutCache = new Map<string, CodexRolloutCacheEntry>()
  /** Lightweight rollout headers retained for metadata-first deep-scan selection. */
  private codexRolloutMetaCache = new Map<string, CodexRolloutMetaCacheEntry>()
  /** sessionKey → full fingerprint (activity + quota) of last ingested payload */
  private fingerprints = new Map<string, string>()
  /** sessionKey → activity-only fingerprint (mtime/context; excludes rate limits) */
  private activityFingerprints = new Map<string, string>()
  private codexWorkFingerprints = new Map<string, string>()
  /** Monotonic suffix used only for fresh resolver observations without native identity. */
  private quotaObservationSequence = 0
  private firstSync: Promise<void>
  private resolveFirstSync!: () => void
  private firstSyncDone = false

  /**
   * Creates a session synchronizer without starting scans or filesystem watchers.
   *
   * @param options Filesystem roots, lifecycle callbacks, and test seams.

   */
  constructor(options: SessionSyncOptions) {
    this.hub = options.hub
    this.userHome = options.userHome ?? homedir()
    this.codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(this.userHome, '.codex')
    this.codexTitles = new CodexSessionTitles(this.codexHome)
    this.grokHome = options.grokHome ?? process.env.GROK_HOME ?? join(this.userHome, '.grok')
    this.kimiHome =
      options.kimiHome ?? process.env.KIMI_CODE_HOME ?? join(this.userHome, '.kimi-code')
    this.claudeHome =
      options.claudeHome ?? process.env.CLAUDE_HOME ?? join(this.userHome, '.claude')
    this.opencodeHome =
      options.opencodeHome ??
      process.env.OPENCODE_DATA_DIR ??
      join(this.userHome, '.local', 'share', 'opencode')
    this.now = options.now ?? Date.now
    this.disableWatch = options.disableWatch ?? false
    this.watchFactory =
      options.watchFactory ??
      ((root, onChange, watchOptions) =>
        watch(root, { recursive: watchOptions?.recursive ?? true }, (eventType, filename) =>
          onChange(eventType, filename),
        ))
    this.excludedCodexProcessIds = options.excludedCodexProcessIds ?? (() => [])
    this.activeSteadyIntervalMs = Math.max(
      1,
      options.activeSteadyIntervalMs ?? ACTIVE_STEADY_INTERVAL_MS,
    )
    this.idleSteadyIntervalMs = Math.max(
      this.activeSteadyIntervalMs,
      options.idleSteadyIntervalMs ?? IDLE_STEADY_INTERVAL_MS,
    )
    this.customCliInstalled = options.isCliInstalled
    this.gateCodexByInstall = Boolean(options.isCliInstalled) || !options.codexProcessAlive
    this.gateKimiByInstall = Boolean(options.isCliInstalled) || !options.kimiProcessAlive
    this.codexProcessAlive =
      options.codexProcessAlive ??
      ((excludedProcessIds) =>
        isCliProcessAlive('codex', {
          excludedProcessIds,
          now: () => this.now(),
        }))
    this.kimiProcessAlive =
      options.kimiProcessAlive ??
      (() =>
        isCliProcessAlive('kimi', {
          now: () => this.now(),
        }))
    this.kimiQuotaResolver =
      options.kimiQuotaResolver ??
      (() =>
        resolveKimiAccountQuota({
          kimiHome: this.kimiHome,
          userHome: this.userHome,
          now: () => this.now(),
          timeoutMs: 1_200,
        }))
    this.claudeQuotaResolver =
      options.claudeQuotaResolver ??
      (() =>
        resolveClaudeAccountQuota({
          home: this.userHome,
          now: () => this.now(),
          timeoutMs: 1_200,
        }))
    this.customOpencodeReader = Boolean(options.opencodeSessionReader)
    this.opencodeSessionReader =
      options.opencodeSessionReader ?? ((opencodeHome) => readOpencodeSessions(opencodeHome))
    const mimoCookieProvider = options.mimoCookieProvider
    this.mimoQuotaResolver =
      options.mimoQuotaResolver ??
      (mimoCookieProvider
        ? () =>
            resolveMimoTokenPlanQuota({
              cookieProvider: mimoCookieProvider,
              now: () => this.now(),
            })
        : async () => undefined)
    this.isCodexQuotaAuthoritative = options.isCodexQuotaAuthoritative ?? (() => false)
    this.codexRolloutReader =
      options.codexRolloutReader ??
      ((sourcePath, readOptions) =>
        readCodexRolloutSnapshotFromFile(sourcePath, {
          codexHome: this.codexHome,
          includeQuota: !this.isCodexQuotaAuthoritative(),
          expectedTerminalTurnId: readOptions?.expectedTerminalTurnId,
        }))
    this.codexQuotaRolloutReader =
      options.codexQuotaRolloutReader ??
      ((sourcePath) => readCodexQuotaObservationFromFile(sourcePath, { codexHome: this.codexHome }))
    this.pidAlive = options.isPidAlive ?? isPidAlive
    this.workspacePaths = options.workspacePathResolver ?? new WorkspacePathResolver()
    this.firstSync = new Promise<void>((resolve) => {
      this.resolveFirstSync = resolve
    })
  }

  /**
   * 启动主动同步：立刻首扫 + 启动期补扫 + 稳态轮询 + 目录监听。
   * 返回值在**首扫完成**后 resolve，便于 bootstrap 等 hub 有数据再开窗。


   * @returns Promise resolved after the initial disk hydration completes.
  */
  start(): Promise<void> {
    this.stopped = false
    this.lastHubActive = this.hasActiveSessions()
    this.lastSteadyScanAt = this.now()
    this.hub.on('status', this.onHubStatus)
    this.hub.on('event', this.onHubEvent)
    void this.syncOnce('boot').finally(() => {
      if (!this.firstSyncDone) {
        this.firstSyncDone = true
        this.resolveFirstSync()
      }
    })

    for (const offset of BOOT_OFFSETS_MS) {
      if (offset === 0) continue
      const t = setTimeout(() => {
        void this.syncOnce('boot')
      }, offset)
      t.unref?.()
      this.timers.push(t)
    }

    this.scheduleSteadyScan()

    if (!this.disableWatch) this.startWatchers()
    return this.firstSync
  }

  /** 等待首扫结束（若 start 未调用则立即返回）。


   * @returns Promise resolved after the first synchronization attempt.
  */
  whenReady(): Promise<void> {
    return this.firstSync
  }

  /** Resolves once any in-flight scan and its steady-timer rescheduling settle. */
  async whenIdle(): Promise<void> {
    while (!this.stopped && (this.activeSync || this.steadyInFlight)) {
      if (this.activeSync) await this.waitForGenerationOrStop(this.activeSync)
      if (this.steadyInFlight) await this.steadyInFlight
      await Promise.resolve()
    }
  }

  /** Stops scheduling new scans and releases every caller waiting for scan work. */
  stop(): void {
    this.stopped = true
    this.hub.off('status', this.onHubStatus)
    this.hub.off('event', this.onHubEvent)
    this.hub.off('event', this.onHubCliKindEvent)
    this.hubCliKinds = undefined
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    if (this.steady) clearTimeout(this.steady)
    this.steady = undefined
    this.steadyDueAt = undefined
    this.steadyInFlight = undefined
    if (this.watchDebounce) clearTimeout(this.watchDebounce)
    this.watchDebounce = undefined
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore
      }
    }
    this.watchers = []
    this.dirtySources.clear()
    this.pendingSyncSources.clear()
    this.pendingSyncReasons.clear()
    this.pendingSyncQueuedAt = undefined
    for (const resolve of this.pendingSyncWaiters.splice(0)) resolve()
    for (const resolve of [...this.activeSyncWaiters]) resolve()
    if (!this.firstSyncDone) {
      this.firstSyncDone = true
      this.resolveFirstSync()
    }
  }

  /**
   * Drops account-bound Codex caches after App Server reports an identity change.
   *
   * Per-project fingerprints remain intact so lifecycle and context hydration do
   * not churn. The next rollout revision is reparsed, while account quota comes
   * only from the new App Server generation.
   *
   * @returns Nothing.

   */
  resetCodexAccountState(): void {
    this.codexAccountQuotaFamilies = {}
    this.codexRolloutCache.clear()
  }

  /**
   * Runs an immediate scan for the requested CLI sources.
   *
   * Duplicate sources are removed and an empty list is a no-op. Scan failures
   * are logged by the serialized scan path so background timers and IPC callers
   * can continue returning the latest StatusHub snapshot.
   *
   * @param sources CLI sources to scan; omit for a full safety-net scan.
   * @returns A promise that resolves after the requested scan attempt finishes.

   */
  async syncNow(sources: readonly SessionSyncSource[] = ALL_SYNC_SOURCES): Promise<void> {
    for (const source of sources) {
      if (source === 'codex' || source === 'kimi') {
        this.invalidateNegativePresence(source)
      }
    }
    await this.syncOnce('manual', sources)
  }

  /** Returns whether any visible session in StatusHub is running or awaiting user input. */
  private hasActiveSessions(snapshot: StatusSnapshot = this.hub.snapshot()): boolean {
    return snapshot.agents.some((agent) => !agent.taskHidden && isActiveState(agent.state))
  }

  /** Selects the faster fallback cadence during active work and slower cadence when idle. */
  private currentSteadyIntervalMs(): number {
    return this.hasActiveSessions() ? this.activeSteadyIntervalMs : this.idleSteadyIntervalMs
  }

  /** Schedules the next single-shot steady fallback rescan without overlapping active scans. */
  private scheduleSteadyScan(delayMs = this.currentSteadyIntervalMs()): void {
    if (this.stopped) return
    if (this.steady) clearTimeout(this.steady)
    const boundedDelay = Math.max(0, delayMs)
    this.steadyDueAt = this.now() + boundedDelay
    this.steady = setTimeout(() => {
      this.steady = undefined
      this.steadyDueAt = undefined
      if (this.stopped) return
      this.lastSteadyScanAt = this.now()
      const run = this.syncOnce('steady').finally(() => {
        if (this.steadyInFlight === run) this.steadyInFlight = undefined
        this.scheduleSteadyScan()
      })
      this.steadyInFlight = run
    }, boundedDelay)
    this.steady.unref?.()
  }

  /** Adapts the pending steady timer immediately when Hub transitions between idle and active. */
  private handleHubStatus(snapshot: StatusSnapshot): void {
    if (this.stopped) return
    const active = this.hasActiveSessions(snapshot)
    if (active === this.lastHubActive) return
    this.lastHubActive = active
    if (!this.steady || this.steadyDueAt === undefined) return

    const now = this.now()
    if (active) {
      if (this.steadyDueAt - now > this.activeSteadyIntervalMs) {
        this.scheduleSteadyScan(this.activeSteadyIntervalMs)
      }
      return
    }

    const base = this.lastSteadyScanAt ?? now
    const targetDelay = Math.max(
      this.activeSteadyIntervalMs,
      this.idleSteadyIntervalMs - Math.max(0, now - base),
    )
    this.scheduleSteadyScan(targetDelay)
  }

  /** Clears negative presence caches when a live hook event arrives for Codex or Kimi. */
  private handleHubEvent(event: AgentEvent): void {
    if (this.stopped || event.internal?.sessionSync || event.internal?.quotaRefresh) return
    if (event.source === 'codex' || event.source === 'kimi') {
      this.invalidateNegativePresence(event.source)
    }
  }

  /** Drops cached `false` install/liveness entries so fresh CLI launches are noticed immediately. */
  private invalidateNegativePresence(kind: 'codex' | 'kimi'): void {
    const cachedInstall = this.installedCache.get(kind)
    if (cachedInstall && !cachedInstall.value) this.installedCache.delete(kind)
    invalidateCliAliveNegativeCache(kind)
  }

  /** Checks whether a CLI is installed on this host (cached via filesystem probes, no subprocesses). */
  private async isCliInstalled(kind: 'codex' | 'kimi'): Promise<boolean> {
    const now = this.now()
    const cached = this.installedCache.get(kind)
    if (cached && now - cached.at < CLI_INSTALL_CACHE_MS) return cached.value

    if (this.hubHasCliKind(kind)) {
      this.installedCache.set(kind, { value: true, at: now })
      return true
    }

    const installed = this.customCliInstalled
      ? await this.customCliInstalled(kind)
      : await isCliToolInstalled(kind, {
          cliHome: kind === 'codex' ? this.codexHome : this.kimiHome,
          userHome: this.userHome,
        })
    this.installedCache.set(kind, { value: installed, at: now })
    return installed
  }

  /**
   * Reports whether Hub has ever held a runtime row for this CLI family since
   * tracking began. The first call reads one snapshot; later calls (including
   * rechecks after negative-cache invalidation) use event-maintained state.
   */
  private hubHasCliKind(kind: 'codex' | 'kimi'): boolean {
    if (!this.hubCliKinds) {
      const kinds = new Set<'codex' | 'kimi'>()
      for (const agent of this.hub.snapshot().agents) {
        if (agent.agentType === 'codex' || agent.agentType === 'kimi') kinds.add(agent.agentType)
      }
      if (this.stopped) return kinds.has(kind)
      this.hubCliKinds = kinds
      this.hub.on('event', this.onHubCliKindEvent)
    }
    return this.hubCliKinds.has(kind)
  }

  /**
   * Associates each watched filesystem root with the CLI source it can affect.
   *
   * Watchers are only low-latency hints; the steady timer still performs a full
   * scan when a platform cannot watch recursively or drops an event.

   */
  private startWatchers(): void {
    const roots: Array<{ root: string; source: SessionSyncSource; recursive: boolean }> = [
      { root: join(this.codexHome, 'sessions'), source: 'codex', recursive: true },
      { root: join(this.grokHome, 'sessions'), source: 'grok', recursive: true },
      { root: join(this.grokHome, 'active_sessions.json'), source: 'grok', recursive: false },
      { root: join(this.grokHome, 'logs'), source: 'grok', recursive: true },
      { root: join(this.kimiHome, 'sessions'), source: 'kimi', recursive: true },
      { root: join(this.kimiHome, 'session_index.jsonl'), source: 'kimi', recursive: false },
      { root: join(this.claudeHome, 'sessions'), source: 'claude_code', recursive: true },
      { root: join(this.claudeHome, 'projects'), source: 'claude_code', recursive: true },
      // opencode.db lives directly in opencodeHome; avoid watching logs/storage subtrees.
      { root: this.opencodeHome, source: 'opencode', recursive: false },
    ]
    for (const { root, source, recursive } of roots) {
      try {
        const w = this.watchFactory(
          root,
          (_eventType, filename) => this.handleWatchEvent(source, filename),
          { recursive },
        )
        w.on('error', () => {
          // Directory may not exist yet; ignore.
        })
        this.watchers.push(w)
      } catch {
        // Missing path — polling still covers it.
      }
    }
  }

  private handleWatchEvent(source: SessionSyncSource, filename?: string | Buffer | null): void {
    if (this.stopped) return
    if (!shouldTriggerWatchSync(source, filename)) return
    if (source === 'opencode' && filename == null && this.opencodeReadInFlight) return
    this.scheduleWatchSync(source)
  }

  /**
   * Collects source changes inside a bounded window before scanning only them.
   *
   * Later writes join the batch without postponing its deadline, so a continuous
   * stream of tool output cannot starve low-latency context synchronization.
   *
   * @param source CLI source associated with the filesystem notification.

   */
  private scheduleWatchSync(source: SessionSyncSource): void {
    if (this.stopped) return
    if (source === 'codex' || source === 'kimi') {
      this.invalidateNegativePresence(source)
    }
    this.dirtySources.add(source)
    if (this.watchDebounce) return
    this.watchDebounce = setTimeout(() => {
      this.watchDebounce = undefined
      const sources = [...this.dirtySources]
      this.dirtySources.clear()
      void this.syncOnce('watch', sources)
    }, WATCH_DEBOUNCE_MS)
    this.watchDebounce.unref?.()
  }

  /**
   * Coalesces boot, watch, steady, and manual requests into serialized scan generations.
   *
   * @param reason Trigger label used for diagnostics.
   * @param requestedSources Sources selected for this attempt.


   * @returns Promise resolved after the requested scan generation settles.
  */
  private async syncOnce(
    reason: string,
    requestedSources: readonly SessionSyncSource[] = ALL_SYNC_SOURCES,
  ): Promise<void> {
    if (this.stopped) return
    const sources = [...new Set(requestedSources)]
    if (sources.length === 0) return
    if (!this.activeSync) {
      await this.startSyncGeneration(reason, sources, this.now())
      return
    }

    for (const source of sources) this.pendingSyncSources.add(source)
    this.pendingSyncReasons.add(reason)
    this.pendingSyncQueuedAt ??= this.now()
    await new Promise<void>((resolve) => this.pendingSyncWaiters.push(resolve))
  }

  /**
   * Starts one scan generation and schedules at most one coalesced successor.
   *
   * The returned promise covers only this generation, so boot/manual callers are
   * not delayed indefinitely by a continuous stream of filesystem notifications.
   *
   * @param reason Coalesced trigger label used for diagnostics.
   * @param sources CLI sources included in this generation.
   * @param queuedAt Epoch milliseconds when the generation was first requested.
   * @returns Promise resolved after this generation completes.

   */
  private startSyncGeneration(
    reason: string,
    sources: readonly SessionSyncSource[],
    queuedAt: number,
  ): Promise<void> {
    const task = Promise.resolve().then(() => {
      if (!this.stopped) return this.runSyncScan(reason, sources, queuedAt)
    })
    this.activeSync = task
    void task.finally(() => {
      this.activeSync = undefined
      if (this.stopped || this.pendingSyncSources.size === 0) return

      const nextSources = [...this.pendingSyncSources]
      const nextReason = [...this.pendingSyncReasons].join('+') || 'queued'
      const nextQueuedAt = this.pendingSyncQueuedAt ?? this.now()
      const waiters = this.pendingSyncWaiters.splice(0)
      this.pendingSyncSources.clear()
      this.pendingSyncReasons.clear()
      this.pendingSyncQueuedAt = undefined
      const next = this.startSyncGeneration(nextReason, nextSources, nextQueuedAt)
      void next.finally(() => {
        for (const resolve of waiters) resolve()
      })
    })
    return this.waitForGenerationOrStop(task)
  }

  /**
   * Resolves a generation caller when its scan settles or the service stops.
   *
   * The underlying scan remains serialized and is allowed to finish naturally;
   * only the caller-facing wait is released during shutdown. Registering the
   * waiter before the final stopped check closes the stop/registration race.
   *
   * @param task Active scan generation to observe.
   * @returns Promise resolved by scan completion or service shutdown.

   */
  private waitForGenerationOrStop(task: Promise<void>): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      /** Resolves this caller once and removes its shutdown registration. */
      const finish = (): void => {
        if (settled) return
        settled = true
        this.activeSyncWaiters.delete(finish)
        resolve()
      }
      this.activeSyncWaiters.add(finish)
      void task.then(finish, finish)
      if (this.stopped) finish()
    })
  }

  /**
   * Executes one source-union scan and records its result without rejecting timers.
   *
   * @param reason Coalesced trigger label used for diagnostics.
   * @param sources CLI sources included in this generation.
   * @param queuedAt Epoch milliseconds when the current drain started.


   * @returns Promise resolved after every selected source finishes scanning.
  */
  private async runSyncScan(
    reason: string,
    sources: readonly SessionSyncSource[],
    queuedAt: number,
  ): Promise<void> {
    const t0 = this.now()
    try {
      const counts: Record<SessionSyncSource, number> = {
        codex: 0,
        grok: 0,
        claude_code: 0,
        kimi: 0,
        opencode: 0,
      }
      const results = await Promise.allSettled(
        sources.map(async (source) => {
          if (source === 'codex') counts.codex = await this.syncCodex()
          else if (source === 'grok') counts.grok = await this.syncGrok()
          else if (source === 'kimi') counts.kimi = await this.syncKimi()
          else if (source === 'opencode') counts.opencode = await this.syncOpencode()
          else counts.claude_code = await this.syncClaude()
        }),
      )
      for (let index = 0; index < results.length; index += 1) {
        const result = results[index]!
        if (result.status === 'rejected') {
          console.error(`[codepulse] session sync (${sources[index]}) failed`, result.reason)
        }
      }
      const elapsed = this.now() - t0
      if (reason !== 'steady' || this.now() - this.lastLogAt > 60_000) {
        console.log(
          `[codepulse] session-sync (${reason}; ${sources.join(',')}): codex=${counts.codex} grok=${counts.grok} claude=${counts.claude_code} kimi=${counts.kimi} opencode=${counts.opencode} in ${elapsed}ms (queued ${Math.max(0, t0 - queuedAt)}ms)`,
        )
        this.lastLogAt = this.now()
      }
    } catch (err) {
      console.error('[codepulse] session sync failed', err)
    }
  }

  /**
   * Synchronizes live Codex projects and their account-level quota observation.
   *
   * @returns Number of project or quota observations published in this scan.

   */
  private async syncCodex(): Promise<number> {
    if (this.gateCodexByInstall && !(await this.isCliInstalled('codex'))) return 0
    // No running Codex CLI → never resurrect historical projects from disk.
    if (!(await this.codexProcessAlive(this.excludedCodexProcessIds))) return 0
    const titles = await this.codexTitles.read()
    this.hub.updateSessionTitles('codex', titles)

    const sessionsRoot = join(this.codexHome, 'sessions')
    const now = this.now()
    const modelCacheRevision = await codexModelCacheRevision({ codexHome: this.codexHome })
    const discoveredFiles = await listLiveCodexRollouts(sessionsRoot, now, CODEX_LIVE_MS)
    const files = await this.selectCodexRolloutsForDeepScan(discoveredFiles)
    // No recently-active projects: still refresh account quota from the freshest
    // rollout, but do not resurrect multi-project cards from hours-old sessions.
    if (files.length === 0) {
      // App Server publishes a pathless account observation independently. Once
      // available, never revive quota from an old rollout owned by another login.
      if (this.isCodexQuotaAuthoritative()) return 0
      const fallback = await listLiveCodexRollouts(
        sessionsRoot,
        now,
        CODEX_QUOTA_FALLBACK_MS,
        MAX_CODEX_FILES,
      )
      const quotaRows: CodexQuotaRow[] = []
      for (const file of fallback) {
        try {
          const observation = await this.codexQuotaRolloutReader(file.path)
          const token = observation.token
          if (!token?.rateLimits) continue
          quotaRows.push({
            file,
            token,
            quotaObservationIdentity: observation.observationIdentity,
          })
          // Main Codex weekly is the quota-only panel's preferred family. Stop
          // once found; Spark-only rows remain a fallback when no main row exists.
          if (codexQuotaFamily(token.rateLimitId, token.rateLimitName) === 'main') break
        } catch (err) {
          console.error('[codepulse] session-sync codex quota fallback failed', file.path, err)
        }
      }
      if (this.isCodexQuotaAuthoritative()) return 0
      const accountFamilies = this.rememberCodexAccountQuotaFamilies(
        pickSharedCodexAccountQuotaFamilies(quotaRows),
      )
      const accountPrimary = accountFamilies.main ?? accountFamilies.spark
      const token = withSharedCodexAccountQuota(
        { accuracy: 'exact' },
        accountFamilies.main,
        accountFamilies.spark,
      )
      const quotaUsageSampleIds = codexQuotaUsageSampleIds(accountFamilies)
      const usageSampleId =
        quotaUsageSampleIds.topLevel ??
        this.quotaSampleId('codex', token, accountPrimary?.observationIdentity)
      return this.publishAccountQuotaObservation(
        'codex',
        token,
        now,
        usageSampleId,
        accountPrimary?.path,
        undefined,
        quotaUsageSampleIds,
      )
        ? 1
        : 0
    }

    let count = 0
    // Group by native root session: user tasks sharing a workspace remain distinct.
    const bySession = new Map<string, CodexSessionCandidate>()
    // Account limits are independent of session grouping. A newer parallel
    // rollout may have model/context data before its first rate_limits row.
    const quotaRows: CodexQuotaRow[] = []

    for (const file of files) {
      try {
        const rollout = await this.readCodexRollout(file, true, modelCacheRevision)
        const token = rollout.snapshot.token
        if (token?.rateLimits) {
          quotaRows.push({
            file,
            token,
            quotaObservationIdentity: rollout.snapshot.quotaObservationIdentity,
          })
        }

        const meta = rollout.meta ?? {}
        if (meta.isAuxiliary) {
          // A helper header can carry its parent session_id. Exclude only the
          // helper thread id, never the parent user session or entire workspace.
          this.hub.excludeAuxiliarySession(
            'codex',
            meta.threadId ?? sessionIdFromRolloutName(file.path),
          )
          continue
        }
        let cwd = meta.cwd
        if (!cwd) cwd = await findCwdInTail(file.path)
        if (!cwd) continue
        // Resolve workspace aliases without combining distinct native user sessions.
        cwd = await this.workspacePaths.resolve(cwd)

        const modelConfig = rollout.snapshot.model
          ? {
              model: rollout.snapshot.model,
              reasoningEffort: rollout.snapshot.reasoningEffort,
              // JSONL envelopes normally carry ISO timestamps. File mtime is only
              // a stable fallback for legacy envelopes that omit one.
              modelObservedAt: rollout.snapshot.modelObservedAt ?? Math.floor(file.mtimeMs),
            }
          : {}

        const key = meta.sessionId ?? sessionIdFromRolloutName(file.path)
        const prev = bySession.get(key)
        const candidate: CodexSessionCandidate = {
          file,
          meta: { ...meta, cwd, ...modelConfig },
          token,
          quotaObservationIdentity: rollout.snapshot.quotaObservationIdentity,
          // A subagent rollout is a child task inside the visible user turn.
          // Its completion may refresh liveness, but must never close the card.
          turnTiming: meta.isSubagent ? undefined : rollout.snapshot.turnTiming,
          activityMtimeMs: file.mtimeMs,
        }
        if (!prev) {
          bySession.set(key, candidate)
        } else {
          const preferred = shouldPreferCodexSessionCandidate(candidate, prev) ? candidate : prev
          bySession.set(key, {
            ...preferred,
            // Child rollouts can keep writing while their root waits.
            // Fold only the same root session heartbeat, never a sibling task.
            activityMtimeMs: Math.max(prev.activityMtimeMs, candidate.activityMtimeMs),
          })
        }
      } catch (err) {
        console.error('[codepulse] session-sync codex file failed', file.path, err)
      }
    }

    // Account weekly/5h quotas are global — pick best main + Spark separately.
    // Re-check after asynchronous disk reads. App Server may have established
    // authority while this scan was in flight; no stale rollout quota may cross
    // that account boundary after the official snapshot cleared Hub state.
    const appServerQuota = this.isCodexQuotaAuthoritative()
    const accountFamilies = appServerQuota
      ? {}
      : this.rememberCodexAccountQuotaFamilies(pickSharedCodexAccountQuotaFamilies(quotaRows))
    const accountPrimary = accountFamilies.main ?? accountFamilies.spark
    const accountToken = withSharedCodexAccountQuota(
      { accuracy: 'exact' },
      accountFamilies.main,
      accountFamilies.spark,
    )
    const quotaUsageSampleIds = codexQuotaUsageSampleIds(accountFamilies)
    const usageSampleId =
      quotaUsageSampleIds.topLevel ??
      this.quotaSampleId('codex', accountToken, accountPrimary?.observationIdentity)

    for (const {
      file,
      meta,
      token,
      turnTiming,
      activityMtimeMs,
      quotaObservationIdentity,
    } of bySession.values()) {
      const sessionId = meta.sessionId ?? sessionIdFromRolloutName(file.path)
      const cwd = meta.cwd!
      const nativeToken = markUnknownCodexContext(
        (appServerQuota ? withoutAccountQuota(token) : token) ?? {
          accuracy: 'unknown' as const,
        },
        meta,
        currentCodexSession(this.hub, sessionId, cwd),
      )
      const payloadToken = withSharedCodexAccountQuota(
        nativeToken,
        accountFamilies.main,
        accountFamilies.spark,
      )
      const nativeFamily = codexQuotaFamily(nativeToken.rateLimitId, nativeToken.rateLimitName)
      const dedicatedQuota =
        Boolean(nativeToken.rateLimits) && nativeFamily !== 'main' && nativeFamily !== 'spark'
      const nativeSampleId = dedicatedQuota
        ? quotaObservationIdentity
          ? `codex-rollout:${file.path}:${quotaObservationIdentity}`
          : this.quotaSampleId('codex', nativeToken, file.path)
        : usageSampleId
      const projectSampleIds = dedicatedQuota
        ? {
            topLevel: nativeSampleId,
            buckets: {
              ...quotaUsageSampleIds.buckets,
              [nativeToken.rateLimitId?.trim() || nativeToken.rateLimitName?.trim() || 'default']:
                nativeSampleId,
            },
          }
        : quotaUsageSampleIds
      const preferPath = dedicatedQuota
        ? file.path
        : ((modelLooksLikeSpark(meta.model)
            ? accountFamilies.spark?.path
            : accountFamilies.main?.path) ??
          accountPrimary?.path ??
          file.path)
      const mapKey = `codex:${sessionId}`
      const skip = this.classifyUnchanged(
        mapKey,
        'codex',
        sessionId,
        cwd,
        activityMtimeMs,
        payloadToken,
        meta.model,
        meta.reasoningEffort,
        meta.modelObservedAt,
        turnTiming,
        preferPath,
      )
      if (skip === 'skip') continue

      this.ingestHydrate({
        source: 'codex',
        sessionId,
        cwd,
        taskTitle: titles.get(sessionId),
        model: meta.model,
        reasoningEffort: meta.reasoningEffort,
        modelObservedAt: meta.modelObservedAt,
        turnTiming,
        token: payloadToken,
        tokenSourcePath: preferPath,
        now,
        usageSampleId: nativeSampleId,
        quotaUsageSampleIds: projectSampleIds,
        // Quota-only churn must not refresh lastEventAt or unhide idle project cards.
        quotaOnly: skip === 'quota',
        activityRefresh: skip === 'activity',
      })
      count += 1
    }
    const firstCodex = bySession.values().next().value as CodexSessionCandidate | undefined
    const publishedQuota = this.publishAccountQuotaObservation(
      'codex',
      accountToken,
      now,
      usageSampleId,
      accountPrimary?.path,
      firstCodex
        ? {
            sessionId: firstCodex.meta.sessionId ?? sessionIdFromRolloutName(firstCodex.file.path),
            cwd: firstCodex.meta.cwd,
          }
        : undefined,
      quotaUsageSampleIds,
    )
    return count === 0 && publishedQuota ? 1 : count
  }

  /**
   * Chooses the bounded deep-scan set after reading lightweight rollout headers.
   *
   * Header reads are concurrency-bounded and cached by filesystem revision. The
   * attached metadata is then reused by {@link readCodexRollout}, so selected
   * files are not opened a second time merely to recover workspace identity.
   *
   * @param files Newest rollout candidates discovered on disk.
   * @returns Fair root/workspace selection capped by {@link MAX_CODEX_FILES}.

   */
  private async selectCodexRolloutsForDeepScan(files: RolloutFile[]): Promise<RolloutFile[]> {
    const annotated: RolloutFile[] = []
    for (let offset = 0; offset < files.length; offset += CODEX_META_READ_CONCURRENCY) {
      const batch = await Promise.all(
        files
          .slice(offset, offset + CODEX_META_READ_CONCURRENCY)
          .map((file) => this.attachCodexRolloutMeta(file)),
      )
      for (const file of batch) {
        if (file) annotated.push(file)
      }
    }
    this.trimCodexRolloutMetaCache()
    return prioritizeCodexRollouts(annotated, MAX_CODEX_FILES)
  }

  /**
   * Reads or reuses one rollout header for metadata-first selection.
   *
   * @param file Rollout path and filesystem revision.
   * @returns Rollout with attached metadata, or `undefined` when the header vanished.

   */
  private async attachCodexRolloutMeta(file: RolloutFile): Promise<RolloutFile | undefined> {
    if (file.meta) return file

    const parsed = this.codexRolloutCache.get(file.path)
    const parsedHeaderStillValid =
      parsed?.meta?.headerComplete === true &&
      ((parsed.mtimeMs === file.mtimeMs && parsed.size === file.size) || file.size > parsed.size)
    if (parsedHeaderStillValid) {
      return { ...file, meta: parsed.meta }
    }

    const cached = this.codexRolloutMetaCache.get(file.path)
    const cachedHeaderStillValid =
      cached &&
      ((cached.mtimeMs === file.mtimeMs && cached.size === file.size) ||
        (cached.headerComplete && file.size > cached.size))
    if (cachedHeaderStillValid) {
      const refreshed = { ...cached, mtimeMs: file.mtimeMs, size: file.size }
      this.codexRolloutMetaCache.delete(file.path)
      this.codexRolloutMetaCache.set(file.path, refreshed)
      return { ...file, meta: refreshed.meta }
    }

    try {
      const meta = await readCodexRolloutMeta(file.path)
      this.codexRolloutMetaCache.delete(file.path)
      this.codexRolloutMetaCache.set(file.path, {
        mtimeMs: file.mtimeMs,
        size: file.size,
        meta,
        headerComplete: meta.headerComplete === true,
      })
      return { ...file, meta }
    } catch {
      return undefined
    }
  }

  /**
   * Removes least-recently used header entries beyond the discovery bound.
   *
   * @returns Nothing.

   */
  private trimCodexRolloutMetaCache(): void {
    while (this.codexRolloutMetaCache.size > MAX_CODEX_DISCOVERY_FILES) {
      const oldest = this.codexRolloutMetaCache.keys().next().value as string | undefined
      if (!oldest) return
      this.codexRolloutMetaCache.delete(oldest)
    }
  }

  /**
   * Reads one rollout once per stable filesystem revision.
   *
   * Quota parsing is time-sensitive at reset boundaries, so a cache entry also
   * expires when its nearest future reset arrives even if the file is unchanged.
   * Metadata is loaded lazily because quota-only fallback scans do not need it.
   *
   * @param file Rollout path and filesystem revision.
   * @param includeMeta Whether the session header is required by the caller.
   * @param modelCacheRevision Current `models_cache.json` filesystem revision.
   * @returns Cached or freshly parsed rollout data.

   */
  private async readCodexRollout(
    file: RolloutFile,
    includeMeta: boolean,
    modelCacheRevision: string,
  ): Promise<CodexRolloutCacheEntry> {
    const now = this.now()
    let cached = this.codexRolloutCache.get(file.path)
    const revisionMatches =
      cached?.mtimeMs === file.mtimeMs &&
      cached.size === file.size &&
      cached.modelCacheRevision === modelCacheRevision &&
      now < cached.refreshAt

    if (!cached || !revisionMatches) {
      const sessionId = file.meta?.sessionId ?? sessionIdFromRolloutName(file.path)
      const cwd = file.meta?.cwd
      const current = cwd ? currentCodexSession(this.hub, sessionId, cwd) : undefined
      let snapshot = await this.codexRolloutReader(file.path, {
        expectedTerminalTurnId: current?.terminal ? current.externalTurnId : undefined,
      })
      if (!snapshot.token) {
        const token = await readCodexTokenFallback(file.path)
        if (token) snapshot = { ...snapshot, token }
      }
      cached = {
        mtimeMs: file.mtimeMs,
        size: file.size,
        modelCacheRevision,
        snapshot,
        meta: file.meta,
        refreshAt: nextCodexSnapshotRefreshAt(snapshot, now),
      }
      this.codexRolloutCache.delete(file.path)
      this.codexRolloutCache.set(file.path, cached)
      this.trimCodexRolloutCache()
    }

    if (includeMeta && !cached.meta) {
      cached.meta = file.meta ?? (await readCodexRolloutMeta(file.path))
    }
    return cached
  }

  /** Removes least-recently parsed rollout entries beyond the fixed cache bound. */
  private trimCodexRolloutCache(): void {
    while (this.codexRolloutCache.size > MAX_CODEX_CACHE_ENTRIES) {
      const oldest = this.codexRolloutCache.keys().next().value as string | undefined
      if (!oldest) return
      this.codexRolloutCache.delete(oldest)
    }
  }

  /**
   * Retains the latest observed account families across transient rollout gaps.
   *
   * @param incoming Best main and Spark candidates from the current scan.
   * @returns Latest available account families shared by every live Codex project.

   */
  private rememberCodexAccountQuotaFamilies(
    incoming: CodexAccountQuotaFamilies,
  ): CodexAccountQuotaFamilies {
    this.codexAccountQuotaFamilies = {
      main: incoming.main ?? this.codexAccountQuotaFamilies.main,
      spark: incoming.spark ?? this.codexAccountQuotaFamilies.spark,
    }
    return this.codexAccountQuotaFamilies
  }

  /**
   * Hydrates Grok sessions whose native active-session processes are still live.
   *
   * @returns Number of project or account-quota observations published.

   */
  private async syncGrok(): Promise<number> {
    const now = this.now()
    const billing = await readGrokBillingQuota(this.grokHome, now)
    const usageSampleId = this.quotaSampleId('grok', billing.token, billing.sourcePath)
    // Only sessions the user currently has open (active_sessions + live pid).
    // Do NOT walk historical ~/.grok/sessions — that resurrects idle projects.
    const active = await readGrokActiveSessions(this.grokHome)
    const byCwd = new Map<string, { sessionId: string; cwd: string; mtimeMs: number }>()

    for (const row of active) {
      if (row.pid != null && !this.pidAlive(row.pid)) continue
      // Resolve before grouping active sessions by cwd to collapse symlink/junction aliases.
      const cwd = await this.workspacePaths.resolve(row.cwd)
      const key = normalizePathKey(cwd)
      // Active list is authoritative; last write wins if duplicates. Per-session
      // file mtimes are loaded below; wall-clock time must never become activity.
      byCwd.set(key, { sessionId: row.sessionId, cwd, mtimeMs: 0 })
    }

    let count = 0
    for (const row of byCwd.values()) {
      if (
        await this.ingestGrokSession(
          row.sessionId,
          row.cwd,
          now,
          billing,
          row.mtimeMs,
          usageSampleId,
        )
      ) {
        count += 1
      }
    }
    const firstGrok = byCwd.values().next().value as
      | { sessionId: string; cwd: string; mtimeMs: number }
      | undefined
    const publishedQuota = this.publishAccountQuotaObservation(
      'grok',
      billing.token,
      now,
      usageSampleId,
      billing.sourcePath,
      firstGrok,
    )

    return count === 0 && publishedQuota ? 1 : count
  }

  /**
   * Ingests grok session.
   * @param sessionId Session identifier.
   * @param cwd Working directory.
   * @param now Current epoch timestamp in milliseconds.
   * @param billing Grok billing quota associated with the session.
   * @param mtimeMs Mtime ms.
   * @param usageSampleId Usage sample id.
   * @returns Promise resolving to whether the Grok session was published.
   */
  private async ingestGrokSession(
    sessionId: string,
    cwd: string,
    now: number,
    billing: { token?: TokenPayload; sourcePath?: string },
    mtimeMs: number,
    usageSampleId: string,
  ): Promise<boolean> {
    try {
      const usage = await readGrokSessionUsage(this.grokHome, sessionId, cwd)
      const turnTiming = await readGrokTurnTiming(this.grokHome, sessionId, cwd)
      const activityMtimeMs = await readGrokSessionActivityMtime(
        this.grokHome,
        sessionId,
        cwd,
        mtimeMs,
      )
      const contextToken = grokUsageToToken(usage)
      const token = mergeGrokToken(contextToken, billing.token)
      const model = typeof usage.model === 'string' ? usage.model : undefined
      const sourcePath =
        typeof usage.usage_source_path === 'string' ? usage.usage_source_path : billing.sourcePath

      const payloadToken = token ?? { accuracy: 'unknown' as const }
      const mapKey = `grok:${sessionId}`
      const skip = this.classifyUnchanged(
        mapKey,
        'grok',
        sessionId,
        cwd,
        activityMtimeMs,
        payloadToken,
        model,
        undefined,
        undefined,
        turnTiming,
        sourcePath,
      )
      if (skip === 'skip') return false

      this.ingestHydrate({
        source: 'grok',
        sessionId,
        cwd,
        model,
        turnTiming,
        token: payloadToken,
        tokenSourcePath: sourcePath,
        now,
        usageSampleId,
        quotaOnly: skip === 'quota',
        activityRefresh: skip === 'activity',
      })
      return true
    } catch (err) {
      console.error('[codepulse] session-sync grok failed', sessionId, err)
      return false
    }
  }

  /**
   * Hydrates recently active Kimi Code sessions from their local wire logs.
   *
   * @returns Number of project or account-quota observations published.

   */
  private async syncKimi(): Promise<number> {
    if (this.gateKimiByInstall && !(await this.isCliInstalled('kimi'))) return 0
    if (!(await this.kimiProcessAlive())) return 0

    const now = this.now()
    const accountQuota = await this.getKimiAccountQuota(now)
    const usageSampleId = this.quotaSampleId(
      'kimi',
      mergeKimiContextWithQuota(undefined, accountQuota),
      accountQuota ? `${accountQuota.source}:${accountQuota.updatedAt}` : undefined,
    )
    const indexed = await readKimiSessionIndex(this.kimiHome)
    const byCwd = new Map<string, KimiSessionSnapshot>()
    for (const row of indexed.slice(-100)) {
      const snapshot = await readKimiSessionSnapshot(row)
      if (!snapshot || now - snapshot.mtimeMs > KIMI_LIVE_MS) continue
      snapshot.cwd = await this.workspacePaths.resolve(snapshot.cwd)
      const key = normalizePathKey(snapshot.cwd)
      const previous = byCwd.get(key)
      if (!previous || snapshot.mtimeMs >= previous.mtimeMs) byCwd.set(key, snapshot)
    }

    let count = 0
    for (const snapshot of byCwd.values()) {
      const payloadToken = mergeKimiContextWithQuota(snapshot.token, accountQuota)
      const mapKey = `kimi:${snapshot.sessionId}`
      const skip = this.classifyUnchanged(
        mapKey,
        'kimi',
        snapshot.sessionId,
        snapshot.cwd,
        snapshot.mtimeMs,
        payloadToken,
        snapshot.model,
        snapshot.reasoningEffort,
        snapshot.modelObservedAt,
        snapshot.turnTiming,
        snapshot.sourcePath,
      )
      if (skip === 'skip') continue

      this.ingestHydrate({
        source: 'kimi',
        sessionId: snapshot.sessionId,
        cwd: snapshot.cwd,
        model: snapshot.model,
        modelObservedAt: snapshot.modelObservedAt,
        reasoningEffort: snapshot.reasoningEffort,
        reasoningEffortObservedAt: snapshot.modelObservedAt,
        turnTiming: snapshot.turnTiming,
        token: payloadToken,
        tokenSourcePath: snapshot.sourcePath,
        now,
        usageSampleId,
        quotaOnly: skip === 'quota',
        activityRefresh: skip === 'activity',
      })
      count += 1
    }
    const firstKimi = byCwd.values().next().value
    const publishedQuota = this.publishAccountQuotaObservation(
      'kimi',
      mergeKimiContextWithQuota(undefined, accountQuota),
      now,
      usageSampleId,
      undefined,
      firstKimi ? { sessionId: firstKimi.sessionId, cwd: firstKimi.cwd } : undefined,
    )

    return count === 0 && publishedQuota ? 1 : count
  }

  /** Returns the cached Kimi quota and refreshes it at a bounded account-level cadence.

   * @param now Current epoch timestamp in milliseconds.
   * @returns Promise resolving to the latest cached or refreshed Kimi account quota.
  */
  private async getKimiAccountQuota(now: number): Promise<KimiQuotaSnapshot | undefined> {
    if (now < this.nextKimiQuotaRefreshAt) return this.kimiQuota
    this.nextKimiQuotaRefreshAt = now + KIMI_QUOTA_REFRESH_MS
    const refreshed = await this.kimiQuotaResolver().catch(() => undefined)
    if (refreshed) this.kimiQuota = refreshed
    return this.kimiQuota
  }

  /**
   * Hydrates recently active OpenCode sessions from its local session database.
   *
   * OpenCode persists cumulative token totals per session and does not stream
   * JSONL while running, so row recency replaces the live-process gate used by
   * the streaming CLIs. MiMo Token Plan quota is account-wide and is published
   * even when no session is live, like the Codex/Kimi quota panes.
   *
   * @returns Number of project or account-quota observations published in this scan.
   */
  private async syncOpencode(): Promise<number> {
    const now = this.now()
    const accountQuota = await this.getMimoAccountQuota(now)
    const usageSampleId = this.quotaSampleId(
      'opencode',
      mergeOpencodeContextWithQuota(undefined, accountQuota),
      accountQuota ? `mimo:${accountQuota.updatedAt}` : undefined,
    )
    let snapshots: OpencodeSessionSnapshot[] = []
    try {
      snapshots = await this.readOpencodeSnapshots()
    } catch (err) {
      // Missing or unreadable database simply means nothing to hydrate yet.
      console.warn('[codepulse] opencode session read failed', err)
    }

    const byCwd = new Map<string, OpencodeSessionSnapshot>()
    for (const snapshot of snapshots) {
      if (now - snapshot.mtimeMs > OPENCODE_LIVE_MS) continue
      snapshot.cwd = await this.workspacePaths.resolve(snapshot.cwd)
      const key = normalizePathKey(snapshot.cwd)
      const previous = byCwd.get(key)
      if (!previous || snapshot.mtimeMs >= previous.mtimeMs) byCwd.set(key, snapshot)
    }

    let count = 0
    for (const snapshot of byCwd.values()) {
      const token = mergeOpencodeContextWithQuota(snapshot.token, accountQuota)
      const mapKey = `opencode:${snapshot.sessionId}`
      const skip = this.classifyUnchanged(
        mapKey,
        'opencode',
        snapshot.sessionId,
        snapshot.cwd,
        snapshot.mtimeMs,
        token,
        snapshot.model,
        undefined,
        snapshot.modelObservedAt,
        undefined,
        snapshot.sourcePath,
      )
      if (skip === 'skip') continue

      this.ingestHydrate({
        source: 'opencode',
        sessionId: snapshot.sessionId,
        cwd: snapshot.cwd,
        model: snapshot.model,
        modelObservedAt: snapshot.modelObservedAt,
        token,
        tokenSourcePath: snapshot.sourcePath,
        now,
        usageSampleId,
        quotaOnly: skip === 'quota',
        activityRefresh: skip === 'activity',
      })
      count += 1
    }
    const firstOpencode = byCwd.values().next().value
    const publishedQuota = this.publishAccountQuotaObservation(
      'opencode',
      mergeOpencodeContextWithQuota(undefined, accountQuota),
      now,
      usageSampleId,
      undefined,
      firstOpencode ? { sessionId: firstOpencode.sessionId, cwd: firstOpencode.cwd } : undefined,
    )
    return count === 0 && publishedQuota ? 1 : count
  }

  /**
   * Reads OpenCode sessions while skipping redundant SQLite opens when neither
   * `opencode.db` nor its `-wal` journal changed since the previous scan.
   */
  private async readOpencodeSnapshots(): Promise<OpencodeSessionSnapshot[]> {
    if (this.customOpencodeReader) {
      this.opencodeReadInFlight = true
      try {
        return await this.opencodeSessionReader(this.opencodeHome)
      } finally {
        this.opencodeReadInFlight = false
      }
    }
    const dbPath = join(this.opencodeHome, 'opencode.db')
    const dbStat = await stat(dbPath).catch(() => undefined)
    if (!dbStat?.isFile()) {
      this.opencodeDbCache = undefined
      return []
    }
    const walStat = await stat(`${dbPath}-wal`).catch(() => undefined)
    const revision = `${dbStat.size}:${dbStat.mtimeMs}:${dbStat.ctimeMs}|${
      walStat?.isFile() ? `${walStat.size}:${walStat.mtimeMs}:${walStat.ctimeMs}` : 'none'
    }`
    const newestMtimeMs = Math.max(dbStat.mtimeMs, walStat?.isFile() ? walStat.mtimeMs : 0)
    if (
      this.opencodeDbCache &&
      this.opencodeDbCache.revision === revision &&
      Date.now() - newestMtimeMs > 50
    ) {
      return this.opencodeDbCache.snapshots.map((snapshot) => ({ ...snapshot }))
    }
    this.opencodeReadInFlight = true
    try {
      const snapshots = await this.opencodeSessionReader(this.opencodeHome)
      this.opencodeDbCache = {
        revision,
        snapshots: snapshots.map((snapshot) => ({ ...snapshot })),
      }
      return snapshots
    } finally {
      this.opencodeReadInFlight = false
    }
  }

  /**
   * Returns the cached MiMo Token Plan quota, refreshing it at a bounded cadence.
   *
   * @param now Current epoch timestamp in milliseconds.
   * @returns Latest cached or refreshed quota snapshot.
   */
  private async getMimoAccountQuota(now: number): Promise<MimoQuotaSnapshot | undefined> {
    if (now < this.nextMimoQuotaRefreshAt) return this.mimoQuota
    this.nextMimoQuotaRefreshAt = now + MIMO_QUOTA_RETRY_MS
    const refreshed = await this.mimoQuotaResolver().catch(() => undefined)
    if (refreshed) {
      this.mimoQuota = refreshed
      this.nextMimoQuotaRefreshAt = now + MIMO_QUOTA_REFRESH_MS
    }
    return this.mimoQuota
  }

  /**
   * Forces the next OpenCode scan to re-query MiMo quota (after login/logout).
   *
   * @param options `clear` drops the cached snapshot so a logout stops publishing it.
   */
  refreshMimoQuota(options: { clear?: boolean } = {}): void {
    if (options.clear) this.mimoQuota = undefined
    this.nextMimoQuotaRefreshAt = 0
  }

  /**
   * Hydrates live Claude Code sessions listed under `~/.claude/sessions`.
   *
   * Only entries whose process remains alive are accepted; context and timing
   * are recovered from the corresponding project transcript tail.
   *
   * @returns Number of project or account-quota observations published.

   */
  private async syncClaude(): Promise<number> {
    const now = this.now()
    // Account-wide quota (OAuth usage or statusline cache) — independent of transcripts.
    const quota = await this.getClaudeAccountQuota(now)
    const usageSampleId = this.quotaSampleId(
      'claude_code',
      mergeClaudeContextWithQuota(undefined, quota),
      quota ? `${quota.source}:${quota.updatedAt}` : undefined,
    )
    const thinkingConfig = await readClaudeThinkingConfig(this.claudeHome, now)

    const active = await readClaudeActiveSessions(this.claudeHome)
    let count = 0
    const byCwd = new Map<string, ClaudeActiveSession>()

    for (const row of active) {
      if (row.pid != null && !this.pidAlive(row.pid)) continue
      // Resolve before choosing the freshest project row so aliases do not create duplicate cards.
      const canonicalRow = { ...row, cwd: await this.workspacePaths.resolve(row.cwd) }
      // Prefer freshest session per project root.
      const key = normalizePathKey(canonicalRow.cwd)
      const prev = byCwd.get(key)
      if (!prev || canonicalRow.updatedAt >= prev.updatedAt) {
        byCwd.set(key, canonicalRow)
      }
    }

    for (const row of byCwd.values()) {
      if (
        await this.ingestClaudeSession(
          row.sessionId,
          row.cwd,
          now,
          row.updatedAt,
          row.status,
          quota,
          thinkingConfig,
          usageSampleId,
        )
      ) {
        count += 1
      }
    }
    const firstClaude = byCwd.values().next().value
    const publishedQuota = this.publishAccountQuotaObservation(
      'claude_code',
      mergeClaudeContextWithQuota(undefined, quota),
      now,
      usageSampleId,
      undefined,
      firstClaude ? { sessionId: firstClaude.sessionId, cwd: firstClaude.cwd } : undefined,
    )

    return count === 0 && publishedQuota ? 1 : count
  }

  /**
   * Returns Claude account quota at a bounded cadence with in-flight deduplication.
   *
   * @param now Current epoch milliseconds.
   * @returns The latest successful account-quota snapshot.

   */
  private async getClaudeAccountQuota(now: number): Promise<ClaudeQuotaSnapshot | undefined> {
    if (now < this.nextClaudeQuotaRefreshAt) return this.claudeQuota
    if (this.claudeQuotaRefresh) return this.claudeQuotaRefresh

    this.nextClaudeQuotaRefreshAt = now + CLAUDE_QUOTA_REFRESH_MS
    this.claudeQuotaRefresh = this.claudeQuotaResolver()
      .then((refreshed) => {
        if (refreshed) this.claudeQuota = refreshed
        return this.claudeQuota
      })
      .catch(() => this.claudeQuota)
      .finally(() => {
        this.claudeQuotaRefresh = undefined
      })
    return this.claudeQuotaRefresh
  }

  /**
   * Publishes one account-level quota observation for a synchronization scan.
   *
   * The same account payload may later be copied into many project events. A
   * shared sample identifier ensures those fan-out events count as one read in
   * the Hub's lower-usage confirmation streak.
   *
   * @param source CLI family that owns the quota.
   * @param token Token payload containing account rate limits.
   * @param now Synchronization scan timestamp.
   * @param usageSampleId Identifier shared by all quota copies from this scan.
   * @param tokenSourcePath Optional native file that supplied the quota.
   * @param target Existing live session that should retain the account quota.
   * @param quotaUsageSampleIds Optional per-family native observation IDs.
   * @returns Whether a quota observation was published.

   */
  private publishAccountQuotaObservation(
    source: SessionSyncSource,
    token: TokenPayload | undefined,
    now: number,
    usageSampleId: string,
    tokenSourcePath?: string,
    target?: { sessionId: string; cwd?: string },
    quotaUsageSampleIds?: NonNullable<AgentEvent['internal']>['quotaUsageSampleIds'],
  ): boolean {
    if (this.stopped) return false
    const quotaToken = accountQuotaOnlyToken(token)
    if (!quotaToken) return false
    return this.hub.observeQuota({
      id: `${usageSampleId}:account-quota`,
      source,
      eventType: 'token_snapshot',
      externalSessionId: target?.sessionId,
      cwd: target?.cwd,
      workspacePath: target?.cwd,
      token: quotaToken,
      tokenSourcePath,
      timestamp: now,
      internal: {
        sessionSync: true,
        quotaRefresh: true,
        usageSampleId,
        ...(quotaUsageSampleIds ? { quotaUsageSampleIds } : {}),
      },
    })
  }

  /**
   * Allocates one sample identifier shared by all quota fan-out in a source scan.
   *
   * @param source CLI family being synchronized.
   * @param now Synchronization timestamp.
   * @returns Process-unique sample identifier for this scan.

   */
  private nextUsageSampleId(source: SessionSyncSource, now: number): string {
    this.quotaObservationSequence += 1
    return `session-sync:${source}:${now}:${this.quotaObservationSequence}`
  }

  /**
   * Reuses one sample ID for identical native quota content.
   *
   * Filesystem rescans and cached account resolvers can replay the same quota
   * many times. Keying by normalized windows prevents those replays from being
   * miscounted as five independent lower observations; a changed native value,
   * reset period, bucket, or source identity receives a new sample ID.
   *
   * @param source CLI family that owns the quota.
   * @param token Normalized account quota payload.
   * @param sourceIdentity Native file or resolver revision, when available.
   * @returns Stable observation ID for this exact quota snapshot.

   */
  private quotaSampleId(
    source: SessionSyncSource,
    token: TokenPayload | undefined,
    sourceIdentity: string | undefined,
  ): string {
    const key = `${source}\0${sourceIdentity ?? ''}\0${stableQuotaSampleKey(token)}`
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 24)
    return `session-sync:${source}:quota:${digest}`
  }

  /**
   * Ingests claude session.
   * @param sessionId Session identifier.
   * @param cwd Working directory.
   * @param now Current epoch timestamp in milliseconds.
   * @param updatedAt Updated at.
   * @param status Native Claude session status.
   * @param accountQuota Account quota.
   * @param thinkingConfig Thinking config.
   * @param usageSampleId Usage sample id.
   * @returns Promise resolving to whether the Claude session was published.
   */
  private async ingestClaudeSession(
    sessionId: string,
    cwd: string,
    now: number,
    updatedAt: number,
    status: string | undefined,
    accountQuota?: Awaited<ReturnType<typeof resolveClaudeAccountQuota>>,
    thinkingConfig?: ClaudeThinkingConfig,
    usageSampleId?: string,
  ): Promise<boolean> {
    try {
      const transcript = await findClaudeTranscript(this.claudeHome, sessionId)
      const [usage, transcriptMtimeMs] = transcript
        ? await Promise.all([
            readClaudeTranscriptSnapshot(transcript, { status }),
            readFileMtime(transcript),
          ])
        : [undefined, undefined]
      const contextToken = claudeUsageToToken(usage)
      const model = usage?.model
      const reasoningEffort = thinkingConfig?.reasoningEffort
      const token = mergeClaudeContextWithQuota(contextToken, accountQuota, model)
      const mapKey = `claude_code:${sessionId}`
      const skip = this.classifyUnchanged(
        mapKey,
        'claude_code',
        sessionId,
        cwd,
        Math.max(updatedAt, transcriptMtimeMs ?? 0),
        token,
        model,
        reasoningEffort,
        undefined,
        usage?.turnTiming,
        transcript,
      )
      if (skip === 'skip') return false

      this.ingestHydrate({
        source: 'claude_code',
        sessionId,
        cwd,
        model,
        reasoningEffort,
        reasoningEffortObservedAt: thinkingConfig?.observedAt,
        turnTiming: usage?.turnTiming,
        token,
        tokenSourcePath: transcript,
        now,
        usageSampleId: usageSampleId ?? this.nextUsageSampleId('claude_code', now),
        // Quota-only churn (account %) must not refresh project idle clock.
        quotaOnly: skip === 'quota',
        activityRefresh: skip === 'activity',
      })
      return true
    } catch (err) {
      console.error('[codepulse] session-sync claude failed', sessionId, err)
      return false
    }
  }

  /**
   * Decide whether disk data needs re-ingest.
   * - skip: nothing changed
   * - activity: mtime/context/model changed (refresh recency, show project)
   * - quota: only rate-limit fields changed (keep lastEventAt / taskHidden)
   * - rehydrate: a previously pruned slot is still discoverable, but its local
   *   source did not change since the previous scan
   *
   * A static `active` record alone is not a heartbeat: only a native session,
   * transcript, or rollout update may reset the watchdog. This prevents stale
   * busy markers from being shown as processing forever.


   * @param mapKey Map key.
   * @param source CLI source family.
   * @param sessionId Session identifier.
   * @param cwd Working directory.
   * @param mtimeMs Mtime ms.
   * @param token Token payload to process.
   * @param model Model identifier.
   * @param reasoningEffort Reasoning effort.
   * @param modelObservedAt Model observed at.
   * @param turnTiming Turn timing.
   * @param tokenSourcePath Token source path.
   * @returns Fingerprint classification describing which fields changed.
  */
  private classifyUnchanged(
    mapKey: string,
    source: SessionSyncSource,
    sessionId: string,
    cwd: string,
    mtimeMs: number,
    token: TokenPayload,
    model: string | undefined,
    reasoningEffort?: string,
    modelObservedAt?: number,
    turnTiming?: TurnTiming,
    tokenSourcePath?: string,
  ): 'skip' | 'activity' | 'quota' | 'rehydrate' | 'discovery' | 'metadata' {
    const full = fingerprint(
      source,
      sessionId,
      cwd,
      mtimeMs,
      token,
      model,
      reasoningEffort,
      modelObservedAt,
      turnTiming,
      tokenSourcePath,
    )
    const activity = activityFingerprint(
      source,
      sessionId,
      cwd,
      mtimeMs,
      token,
      model,
      reasoningEffort,
      modelObservedAt,
      turnTiming,
    )
    const prevFull = this.fingerprints.get(mapKey)
    const prevActivity = this.activityFingerprints.get(mapKey)
    const inHub = this.hubHasSession(source, sessionId)

    this.fingerprints.set(mapKey, full)
    this.activityFingerprints.set(mapKey, activity)

    if (source === 'codex') {
      // Resume/view writes change mtime, settings and context metadata. Only real
      // turn or measured token progress may refresh liveness/recover a timeout.
      const work = JSON.stringify([
        turnTiming?.state,
        turnTiming?.externalTurnId,
        turnTiming?.startedAt,
        turnTiming?.elapsedMs,
        turnTiming?.observedAt,
        turnTiming?.outcome,
        token.input,
        token.cachedInput,
        token.output,
        token.reasoningOutput,
        token.total,
      ])
      const previousWork = this.codexWorkFingerprints.get(mapKey)
      this.codexWorkFingerprints.set(mapKey, work)
      if (previousWork !== undefined && previousWork !== work) return 'activity'
      if (prevActivity !== activity) {
        if (previousWork === undefined) return 'discovery'
        if (previousWork === work) return 'metadata'
      }
    }
    if (prevActivity !== activity) return 'activity'
    if (!inHub) return 'rehydrate'
    if (prevFull !== full) return 'quota'
    return 'skip'
  }

  /**
   * Computes hub has session.
   * @param source CLI source family.
   * @param sessionId Session identifier.
   * @returns Whether the Hub already contains the session.
   */
  private hubHasSession(source: SessionSyncSource, sessionId: string): boolean {
    return this.hub.findSession(source, sessionId) !== undefined
  }

  /**
   * First sighting: session_start + token_snapshot.
   * Later: token_snapshot only (avoids markContextStale on every poll).
   *
   * @param args Canonical session identity, activity, token, and quota metadata.

   */
  private ingestHydrate(args: {
    source: SessionSyncSource
    sessionId: string
    cwd: string
    taskTitle?: string
    model?: string
    reasoningEffort?: string
    reasoningEffortObservedAt?: number
    modelObservedAt?: number
    turnTiming?: TurnTiming
    token: TokenPayload
    tokenSourcePath?: string
    now: number
    usageSampleId: string
    /** Optional per-family identities when a token combines separate quota rows. */
    quotaUsageSampleIds?: NonNullable<AgentEvent['internal']>['quotaUsageSampleIds']
    /** True when only account rate limits changed — do not bump project recency. */
    quotaOnly?: boolean
    /** True only when the native local source changed since its previous scan. */
    activityRefresh?: boolean
  }): void {
    if (this.stopped) return
    const startKey = `started:${args.source}:${args.sessionId}`
    const alreadyStarted =
      this.fingerprints.has(startKey) || this.hubHasSession(args.source, args.sessionId)
    if (alreadyStarted) this.fingerprints.set(startKey, '1')
    const quotaOnly = args.quotaOnly === true

    // Quota-only updates never open a new project card.
    if (!alreadyStarted && !quotaOnly) {
      this.fingerprints.set(startKey, '1')
      this.hub.ingest({
        id: `session-sync:${args.source}:start:${args.sessionId}:${args.now}`,
        source: args.source,
        eventType: 'session_start',
        externalSessionId: args.sessionId,
        cwd: args.cwd,
        workspacePath: args.cwd,
        taskTitle: args.taskTitle,
        model: args.model,
        reasoningEffort: args.reasoningEffort,
        reasoningEffortObservedAt: args.reasoningEffortObservedAt,
        modelObservedAt: args.modelObservedAt,
        externalTurnId: args.turnTiming?.externalTurnId,
        turnTiming: args.turnTiming,
        timestamp: args.now,
        internal: {
          sessionSync: true,
          ...(args.activityRefresh ? { activityRefresh: true } : {}),
        },
      })
    } else if (!alreadyStarted && quotaOnly) {
      // Remember start key so a later activity path can still session_start once.
      // (Do not mark started yet — first activity should open the card.)
    }

    if (!alreadyStarted && quotaOnly) {
      // No existing slot and no activity: skip creating a hidden orphan agent.
      // Account quota is still applied on other live projects / quota-only shell.
      return
    }

    this.hub.ingest({
      id: `session-sync:${args.source}:token:${args.sessionId}:${args.now}`,
      source: args.source,
      eventType: 'token_snapshot',
      externalSessionId: args.sessionId,
      cwd: args.cwd,
      workspacePath: args.cwd,
      taskTitle: args.taskTitle,
      model: args.model,
      reasoningEffort: args.reasoningEffort,
      reasoningEffortObservedAt: args.reasoningEffortObservedAt,
      modelObservedAt: args.modelObservedAt,
      externalTurnId: args.turnTiming?.externalTurnId,
      turnTiming: args.turnTiming,
      token: args.token,
      tokenSourcePath: args.tokenSourcePath,
      timestamp: args.now,
      internal: {
        sessionSync: true,
        usageSampleId: args.usageSampleId,
        ...(args.quotaUsageSampleIds ? { quotaUsageSampleIds: args.quotaUsageSampleIds } : {}),
        ...(args.activityRefresh ? { activityRefresh: true } : {}),
        ...(quotaOnly ? { quotaRefresh: true } : {}),
      },
    })
  }
}

// ─── Codex ───────────────────────────────────────────────────────────────────

interface RolloutFile {
  path: string
  mtimeMs: number
  size: number
  /** Stable header metadata attached before the bounded deep scan. */
  meta?: CodexMeta
}

/** Lightweight header cached independently from the expensive rollout tail. */
interface CodexRolloutMetaCacheEntry {
  mtimeMs: number
  size: number
  meta: CodexMeta
  /** True only after a complete native `session_meta` JSONL row was parsed. */
  headerComplete: boolean
}

/** Parsed data retained while a rollout's filesystem revision is unchanged. */
interface CodexRolloutCacheEntry {
  mtimeMs: number
  size: number
  /** Filesystem revision of `models_cache.json` used for context resolution. */
  modelCacheRevision: string
  snapshot: CodexRolloutSnapshot
  meta?: CodexMeta
  /** Epoch milliseconds when time-sensitive quota parsing must run again. */
  refreshAt: number
}

interface CodexMeta {
  isAuxiliary?: boolean
  threadSource?: string
  cwd?: string
  /** Root CLI session shared by the parent and all of its subagent threads. */
  sessionId?: string
  /** Current rollout/thread identity from the native session header. */
  threadId?: string
  /** Whether this rollout belongs to a spawned subagent rather than the user thread. */
  isSubagent?: boolean
  model?: string
  reasoningEffort?: string
  modelObservedAt?: number
  /** Internal cache marker; omitted from hub payloads and fingerprints. */
  headerComplete?: boolean
}

/** One live Codex rollout candidate for a native root session card. */
interface CodexSessionCandidate {
  file: RolloutFile
  meta: CodexMeta
  token?: TokenPayload
  /** Native quota-row identity retained for independently metered aliases. */
  quotaObservationIdentity?: string
  turnTiming?: TurnTiming
  /** Freshest write in this workspace, including safe child-task heartbeats. */
  activityMtimeMs: number
}

/**
 * Marks an exact model snapshot whose effective context window is unavailable.
 *
 * The command is emitted only with a timestamped native model configuration.
 * Missing token fields on quota-only or legacy incremental observations must
 * keep their prior context instead of clearing it accidentally.
 *
 * @param token Parsed rollout token fields.
 * @param meta Native model metadata selected atomically from the rollout.
 * @param current Previously accepted model and context-presence state.
 * @returns Token payload with an explicit one-shot context-clear command.

 */
function markUnknownCodexContext(
  token: TokenPayload,
  meta: CodexMeta,
  current: { model?: string; hasContext: boolean } | undefined,
): TokenPayload {
  const hasContext = token.contextWindow !== undefined || token.contextUsedPercent !== undefined
  const changedModel = Boolean(current?.model && meta.model && current.model !== meta.model)
  if (
    hasContext ||
    !current?.hasContext ||
    !changedModel ||
    token.accuracy !== 'exact' ||
    !meta.modelObservedAt
  ) {
    return token
  }
  return { ...token, clearContext: true }
}

/**
 * Finds the currently accepted Codex model/context for one runtime identity.
 *
 * @param hub Live status store containing accepted session observations.
 * @param sessionId Native Codex root session identifier.
 * @param cwd Canonical workspace path used as a fallback identity.
 * @returns Current model and whether context is retained, when a slot exists.

 */
function currentCodexSession(
  hub: StatusHub,
  sessionId: string,
  cwd: string,
):
  | {
      model?: string
      externalTurnId?: string
      hasContext: boolean
      terminal: boolean
    }
  | undefined {
  const current = hub.findSession('codex', sessionId, cwd)
  if (!current) return undefined
  return {
    model: current.model,
    externalTurnId: current.externalTurnId,
    hasContext:
      current.token?.contextWindow !== undefined || current.token?.contextUsedPercent !== undefined,
    terminal: current.terminalAt !== undefined,
  }
}

/**
 * Chooses which rollout represents one native root session.
 *
 * Token writes update mtime long after a model change. Prefer the native model
 * configuration timestamp first, then mtime only as a deterministic fallback,
 * so an old Sol session cannot displace a newer Terra configuration.
 *
 * @param candidate Newly scanned rollout candidate.
 * @param current Candidate already selected for this root session.
 * @returns True when `candidate` should replace `current`.

 */
function shouldPreferCodexSessionCandidate(
  candidate: CodexSessionCandidate,
  current: CodexSessionCandidate,
): boolean {
  if (candidate.meta.isSubagent !== current.meta.isSubagent) {
    return current.meta.isSubagent === true
  }
  const candidateObservedAt = candidate.meta.modelObservedAt ?? 0
  const currentObservedAt = current.meta.modelObservedAt ?? 0
  if (candidateObservedAt !== currentObservedAt) return candidateObservedAt > currentObservedAt
  return candidate.file.mtimeMs >= current.file.mtimeMs
}

/**
 * Prioritizes one root-capable representative per workspace before extra rows.
 *
 * Remaining root rollouts precede child rollouts, while children are filled in
 * workspace round-robin order. This prevents one subagent-heavy workspace from
 * consuming the entire bounded deep-scan set.
 *
 * @param files Metadata-annotated rollout candidates ordered newest first.
 * @param limit Maximum number of rollouts eligible for expensive tail parsing.
 * @returns Fair, deterministic subset for the deep scan.

 */
function prioritizeCodexRollouts(files: RolloutFile[], limit: number): RolloutFile[] {
  if (limit <= 0) return []
  if (files.length <= limit) return files.slice()

  const workspaces = new Map<string, RolloutFile[]>()
  for (const file of files) {
    const workspaceKey = file.meta?.cwd
      ? `cwd:${normalizePathKey(file.meta.cwd)}`
      : `unknown:${file.path}`
    const bucket = workspaces.get(workspaceKey)
    if (bucket) bucket.push(file)
    else workspaces.set(workspaceKey, [file])
  }

  const selected: RolloutFile[] = []
  const selectedPaths = new Set<string>()
  /**
   * Adds one unique rollout without exceeding the caller's bound.
   *
   * @param file Rollout candidate to add.
   * @returns Nothing.

   */
  const add = (file: RolloutFile): void => {
    if (selected.length >= limit || selectedPaths.has(file.path)) return
    selected.push(file)
    selectedPaths.add(file.path)
  }

  const representatives = [...workspaces.values()]
    .map((bucket) => bucket.find((file) => file.meta?.isSubagent !== true) ?? bucket[0])
    .filter((file): file is RolloutFile => file !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const file of representatives) add(file)

  for (const file of files) {
    if (file.meta?.isSubagent !== true) add(file)
  }

  const remainingByWorkspace = [...workspaces.values()].map((bucket) =>
    bucket.filter((file) => !selectedPaths.has(file.path)),
  )
  let added = true
  while (selected.length < limit && added) {
    added = false
    for (const bucket of remainingByWorkspace) {
      const file = bucket.shift()
      if (!file) continue
      add(file)
      added = true
      if (selected.length >= limit) break
    }
  }
  return selected
}

/**
 * Lists recent rollouts newest-first for later metadata-aware selection.
 *
 * @param sessionsRoot Codex sessions directory.
 * @param now Current epoch time in milliseconds.
 * @param maxAgeMs Maximum accepted rollout age.
 * @param maxResults Discovery bound returned to the caller.
 * @param discoveryFs Read-only filesystem implementation used by the discovery pass.
 * @param platform Platform whose file timestamp behavior should be applied.
 * @returns Recent rollout filesystem revisions ordered newest first.
 */
export async function listLiveCodexRollouts(
  sessionsRoot: string,
  now: number,
  maxAgeMs: number,
  maxResults = MAX_CODEX_DISCOVERY_FILES,
  discoveryFs: CodexRolloutDiscoveryFs = DEFAULT_CODEX_ROLLOUT_DISCOVERY_FS,
  platform: NodeJS.Platform = process.platform,
): Promise<RolloutFile[]> {
  const out: RolloutFile[] = []
  const budget: RolloutDiscoveryBudget = { directoryReads: 0, entryVisits: 0, fileStats: 0 }
  await walkRollouts(sessionsRoot, out, 0, now, maxAgeMs, maxResults, budget, discoveryFs, platform)
  out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return out.slice(0, maxResults)
}

/** Production filesystem implementation for bounded rollout discovery. */
const DEFAULT_CODEX_ROLLOUT_DISCOVERY_FS: CodexRolloutDiscoveryFs = {
  /**
   * Lists one rollout directory with native entry type information.
   *
   * @param dir Directory to list.
   * @returns Directory entries reported by the operating system.
   */
  async readdir(dir) {
    return readdir(dir, { withFileTypes: true })
  },
  /**
   * Reads the revision fields required to filter one rollout file.
   *
   * @param path Rollout path to inspect.
   * @returns File modification time, change time, and byte size.
   */
  async stat(path) {
    const info = await stat(path)
    return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size }
  },
}

/**
 * Walks the bounded Codex session tree and records recent rollout revisions.
 *
 * @param dir Directory currently being inspected.
 * @param out Mutable discovery accumulator.
 * @param depth Current directory depth below the sessions root.
 * @param now Current epoch time in milliseconds.
 * @param maxAgeMs Maximum accepted rollout age.
 * @param maxResults Maximum number of filesystem revisions to collect.
 * @param budget Access counters enforcing independent directory, entry, and stat limits.
 * @param discoveryFs Read-only filesystem operations for this walk.
 * @param platform Platform whose file timestamp behavior should be applied.
 * @returns Promise resolved after the bounded directory walk completes.
 */
async function walkRollouts(
  dir: string,
  out: RolloutFile[],
  depth: number,
  now: number,
  maxAgeMs: number,
  maxResults: number,
  budget: RolloutDiscoveryBudget,
  discoveryFs: CodexRolloutDiscoveryFs,
  platform: NodeJS.Platform,
): Promise<void> {
  if (
    out.length >= maxResults ||
    depth > 6 ||
    budget.directoryReads >= CODEX_ROLLOUT_DISCOVERY_LIMITS.directoryReads ||
    budget.entryVisits >= CODEX_ROLLOUT_DISCOVERY_LIMITS.entryVisits ||
    budget.fileStats >= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStats
  ) {
    return
  }
  let entries: RolloutDirectoryEntry[]
  try {
    budget.directoryReads += 1
    entries = await discoveryFs.readdir(dir)
  } catch {
    return
  }
  // Session directories and rollout filenames both begin with sortable date
  // components. Newest-first traversal makes the discovery cap retain current
  // work even when years of older JSONL files exist below the same root.
  entries.sort((left, right) => right.name.localeCompare(left.name, 'en'))
  let directoryFileStats = 0
  for (const entry of entries) {
    if (
      out.length >= maxResults ||
      budget.entryVisits >= CODEX_ROLLOUT_DISCOVERY_LIMITS.entryVisits ||
      budget.fileStats >= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStats
    ) {
      return
    }
    budget.entryVisits += 1
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walkRollouts(
        full,
        out,
        depth + 1,
        now,
        maxAgeMs,
        maxResults,
        budget,
        discoveryFs,
        platform,
      )
      continue
    }
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
    if (directoryFileStats >= CODEX_ROLLOUT_DISCOVERY_LIMITS.fileStatsPerDirectory) continue
    try {
      directoryFileStats += 1
      budget.fileStats += 1
      const info = await discoveryFs.stat(full)
      // NTFS can defer LastWriteTime while Codex keeps an append handle open,
      // even though ChangeTime and file size advance for every token_count row.
      // Use the newest native revision so an active long-lived session is not
      // mistaken for a historical rollout until the CLI finally closes it.
      const activityTimeMs =
        platform === 'win32' ? Math.max(info.mtimeMs, info.ctimeMs ?? info.mtimeMs) : info.mtimeMs
      if (now - activityTimeMs > maxAgeMs) continue
      out.push({ path: full, mtimeMs: activityTimeMs, size: info.size })
      if (out.length >= maxResults) return
    } catch {
      // ignore locked/missing
    }
  }
}

/**
 * Reads stable session identity from a rollout header.
 *
 * Header records can describe an earlier turn, so current model configuration is
 * intentionally excluded here and is read from the newest rollout-tail snapshot.
 *
 * @param file Absolute rollout JSONL path.
 * @returns Workspace and session identifiers available near the file head.

 */
async function readCodexRolloutMeta(file: string): Promise<CodexMeta> {
  const text = await readCodexMetaHead(file)
  let meta: CodexMeta = {}
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const item = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> }
      const p = item.payload
      if (!p) continue
      if (
        item.type === 'event_msg' &&
        p.type === 'user_message' &&
        isCodexAuxiliarySession({ thread_source: meta.threadSource }, p.message)
      ) {
        meta.isAuxiliary = true
      }
      if (item.type === 'session_meta' || item.type === 'turn_context') {
        const threadId = stringVal(p.id) ?? meta.threadId
        const rootSessionId =
          stringVal(p.session_id) ?? stringVal(p.sessionId) ?? meta.sessionId ?? threadId
        meta = {
          ...meta,
          cwd: stringVal(p.cwd) ?? meta.cwd,
          sessionId: p.thread_source === 'user' ? (threadId ?? rootSessionId) : rootSessionId,
          threadId,
          isSubagent: isCodexSubagentMeta(p) || meta.isSubagent,
          threadSource: stringVal(p.thread_source) ?? meta.threadSource,
          isAuxiliary: isCodexAuxiliarySession(p) || meta.isAuxiliary,
          headerComplete: item.type === 'session_meta' || meta.headerComplete,
        }
      }
    } catch {
      // Truncated huge first line — try regex extraction.
      const partial = extractMetaFromPartialLine(line)
      if (partial.cwd || partial.sessionId || partial.threadId || partial.isSubagent) {
        meta = { ...meta, ...partial }
      }
      continue
    }
  }
  if (!meta.sessionId) meta.sessionId = sessionIdFromRolloutName(file)
  if (!meta.cwd) {
    const partial = extractMetaFromPartialLine(text)
    if (partial.cwd) meta.cwd = partial.cwd
    if (partial.sessionId && !meta.sessionId) meta.sessionId = partial.sessionId
  }
  return meta
}

/**
 * Detects a spawned Codex thread from stable lineage fields in `session_meta`.
 *
 * Child rollouts copy portions of their parent's lifecycle history. Treating
 * those rows as a top-level turn can therefore emit a completion notification
 * while the parent is still running.
 *
 * @param payload Parsed native session metadata payload.
 * @returns `true` when the rollout is explicitly linked to a parent thread.

 */
function isCodexSubagentMeta(payload: Record<string, unknown>): boolean {
  const threadSource = stringVal(payload.thread_source)?.toLowerCase()
  // User-created `/fork` sessions also carry `forked_from_id`; an explicit user
  // source therefore wins over every heuristic below.
  if (threadSource === 'user') return false
  if (threadSource === 'subagent') return true
  if (stringVal(payload.parent_thread_id) || stringVal(payload.parentThreadId)) return true

  const source = asRecord(payload.source)
  const subagent = asRecord(source?.subagent)
  const spawn = asRecord(subagent?.thread_spawn) ?? asRecord(subagent?.threadSpawn)
  const nestedParent =
    stringVal(spawn?.parent_thread_id) ??
    stringVal(spawn?.parentThreadId) ??
    stringVal(subagent?.parent_thread_id) ??
    stringVal(subagent?.parentThreadId)
  if (nestedParent) return true

  const threadId = stringVal(payload.id)
  const rootSessionId = stringVal(payload.session_id) ?? stringVal(payload.sessionId)
  const forkedFromId = stringVal(payload.forked_from_id) ?? stringVal(payload.forkedFromId)
  return Boolean(forkedFromId && threadId && rootSessionId && threadId !== rootSessionId)
}

/**
 * Recovers session lineage when a large `session_meta` row is head-truncated.
 *
 * @param text Partial native metadata text.
 * @returns Root session, current thread, workspace, and subagent markers found.

 */
function extractMetaFromPartialLine(text: string): CodexMeta {
  const cwd =
    text.match(/"cwd"\s*:\s*"((?:\\.|[^"\\])*)"/)?.[1] ??
    text.match(/"cwd"\s*:\s*'((?:\\.|[^'\\])*)'/)?.[1]
  const threadId = text.match(
    /"id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
  )?.[1]
  const rootSessionId =
    text.match(
      /"session_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1] ??
    text.match(
      /"sessionId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1]
  const parentThreadId =
    text.match(
      /"parent_thread_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1] ??
    text.match(
      /"parentThreadId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1]
  const forkedFromId =
    text.match(
      /"forked_from_id"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1] ??
    text.match(
      /"forkedFromId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i,
    )?.[1]
  const threadSource = text.match(/"thread_source"\s*:\s*"([^"]+)"/i)?.[1]?.toLowerCase()
  const isSubagent =
    threadSource !== 'user' &&
    (threadSource === 'subagent' ||
      parentThreadId != null ||
      Boolean(forkedFromId && threadId && rootSessionId && threadId !== rootSessionId))
  return {
    cwd: cwd ? unescapeJsonString(cwd) : undefined,
    sessionId: threadSource === 'user' ? (threadId ?? rootSessionId) : (rootSessionId ?? threadId),
    threadSource,
    ...(threadSource === 'guardian_review' ? { isAuxiliary: true } : {}),
    threadId: threadId ?? undefined,
    ...(isSubagent ? { isSubagent: true } : {}),
  }
}

/**
 * Reads the normal metadata head and completes an unusually large first row.
 *
 * Codex stores subagent lineage in the first `session_meta` JSONL record. A
 * fixed 512 KiB cut can hide a late `forked_from_id`, so oversized headers are
 * retried with a bounded larger read instead of silently treating a child as a
 * root rollout.
 *
 * @param file Absolute rollout JSONL path.
 * @returns Metadata text containing the complete first row whenever bounded.

 */
async function readCodexMetaHead(file: string): Promise<string> {
  const initial = await readHead(file, CODEX_META_HEAD)
  if (/\r?\n/u.test(initial)) return initial
  return readHead(file, CODEX_META_FIRST_LINE_MAX)
}

/**
 * Computes unescape json string.
 * @param value Value to inspect.
 * @returns Decoded JSON string contents.
 */
function unescapeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string
  } catch {
    return value.replace(/\\(.)/g, '$1')
  }
}

/**
 * Finds cwd in tail.
 * @param file File metadata to process.
 * @returns Promise resolving to the workspace path found in the rollout tail.
 */
async function findCwdInTail(file: string): Promise<string | undefined> {
  try {
    const text = await readTailFile(file, 256 * 1024)
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const item = JSON.parse(lines[i] ?? '') as {
          type?: string
          payload?: { cwd?: string }
        }
        if (
          (item.type === 'turn_context' || item.type === 'session_meta') &&
          stringVal(item.payload?.cwd)
        ) {
          return stringVal(item.payload?.cwd)
        }
      } catch {
        const partial = extractMetaFromPartialLine(lines[i] ?? '')
        if (partial.cwd) return partial.cwd
      }
    }
  } catch {
    // ignore
  }
  return undefined
}

/**
 * Fallback when the primary quota reader returns nothing.
 * Context only from last_token_usage — never total_token_usage, never raw expired limits
 * (rate limits always go through readCodexQuotaTokenFromFile's official-snapshot path).
 *
 * @param file Absolute Codex rollout JSONL path.
 * @returns Context-only token data, or `undefined` when no usable row exists.

 */
async function readCodexTokenFallback(file: string): Promise<TokenPayload | undefined> {
  try {
    const text = await readTailFile(file, CODEX_TAIL)
    const lines = text.trim().split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      let item: { type?: string; payload?: Record<string, unknown> }
      try {
        item = JSON.parse(lines[i] ?? '')
      } catch {
        continue
      }
      if (item?.type !== 'event_msg') continue
      const payload = item.payload
      if (!payload || payload.type !== 'token_count') continue
      const info = asRecord(payload.info) ?? {}
      const last = asRecord(info.last_token_usage)
      if (!last) continue
      const window = num(info.model_context_window) ?? num(payload.model_context_window)
      const input = num(last.input_tokens)
      const pct =
        input != null && window != null && window > 0
          ? Math.min(100, (input / window) * 100)
          : undefined
      if (pct == null && input == null) continue
      return {
        input,
        total: num(last.total_tokens),
        contextUsedPercent: pct,
        contextWindow: window,
        // Deliberately omit rateLimits — use readCodexQuotaTokenFromFile for those.
        accuracy: 'exact',
      }
    }
  } catch {
    // ignore
  }
  return undefined
}

/**
 * Computes session id from rollout name.
 * @param file File metadata to process.
 * @returns Session identifier encoded in the rollout filename.
 */
function sessionIdFromRolloutName(file: string): string {
  const name = basename(file)
  const m = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
  return m?.[1] ?? name.replace(/\.jsonl$/i, '')
}

type CodexQuotaRow = {
  file: RolloutFile
  token?: TokenPayload
  quotaObservationIdentity?: string
}
type AccountQuotaPick = {
  token: TokenPayload
  mtimeMs: number
  path: string
  observationIdentity?: string
}
type CodexAccountQuotaFamilies = { main?: AccountQuotaPick; spark?: AccountQuotaPick }
type QuotaUsageSampleIds = NonNullable<NonNullable<AgentEvent['internal']>['quotaUsageSampleIds']>

/**
 * Returns the next instant when an unchanged rollout must be reparsed.
 *
 * @param snapshot Parsed rollout snapshot.
 * @param now Current epoch milliseconds.
 * @returns Nearest future quota reset, or positive infinity for stable data.

 */
function nextCodexSnapshotRefreshAt(snapshot: CodexRolloutSnapshot, now: number): number {
  const windows = snapshot.token?.rateLimits
  const futureResets = [windows?.fiveHour?.resetsAt, windows?.sevenDay?.resetsAt]
    .map(normalizeResetAtMs)
    .filter((resetAt) => resetAt > now)
  return futureResets.length > 0 ? Math.min(...futureResets) : Number.POSITIVE_INFINITY
}

/**
 * Maps each Codex quota family to the native rollout row that produced it.
 *
 * A combined main/Spark token can contain two independent filesystem reads.
 * Per-family IDs prevent a new Spark row from advancing a pending main reset,
 * and use the same canonical form as {@link QuotaRefreshWatcher}.
 *
 * @param families Selected main and Spark account quota rows.
 * @returns Top-level and bucket-specific physical observation IDs.

 */
function codexQuotaUsageSampleIds(families: CodexAccountQuotaFamilies): QuotaUsageSampleIds {
  /**
   * Converts one selected quota row into its canonical physical observation ID.
   *
   * @param pick Selected account quota row.
   * @returns Canonical observation ID, or `undefined` when the row has no identity.

   */
  const sampleId = (pick: AccountQuotaPick | undefined): string | undefined =>
    pick?.observationIdentity ? `codex-rollout:${pick.observationIdentity}` : undefined
  const mainId = sampleId(families.main)
  const sparkId = sampleId(families.spark)
  const buckets: Record<string, string> = {}
  if (mainId && families.main) {
    buckets[families.main.token.rateLimitId?.trim() || 'codex'] = mainId
  }
  if (sparkId && families.spark) {
    buckets[families.spark.token.rateLimitId?.trim() || 'codex_bengalfox'] = sparkId
  }
  return {
    topLevel: families.main ? mainId : sparkId,
    ...(Object.keys(buckets).length > 0 ? { buckets } : {}),
  }
}

/**
 * Context is per-project; rate limits are account-wide.
 * Overlay main (and optional Spark) account snapshots; keep quotaBuckets so dual meters work.


 * @param project Project-local token payload.
 * @param accountMain Account main.
 * @param accountSpark Account spark.
 * @returns Project token payload with shared Codex quota attached.
*/
function withSharedCodexAccountQuota(
  project: TokenPayload,
  accountMain: AccountQuotaPick | undefined,
  accountSpark: AccountQuotaPick | undefined,
): TokenPayload {
  if (!accountMain?.token.rateLimits && !accountSpark?.token.rateLimits) return project

  // Top-level prefers main account weekly (never let a fresher Spark 0% clobber it).
  // Dual meters still live in quotaBuckets; display layer picks by active model.
  const top = accountMain ?? accountSpark
  if (!top?.token.rateLimits) return project

  const now = Date.now()
  const buckets: NonNullable<TokenPayload['quotaBuckets']> = {
    ...(project.quotaBuckets ?? {}),
  }
  const projectFamily = codexQuotaFamily(project.rateLimitId, project.rateLimitName)
  if (project.rateLimits && projectFamily !== 'main' && projectFamily !== 'spark') {
    const id = project.rateLimitId?.trim() || project.rateLimitName?.trim() || 'default'
    buckets[id] = {
      rateLimitId: project.rateLimitId,
      rateLimitName: project.rateLimitName,
      normalModelSlug: project.normalModelSlug,
      rateLimits: project.rateLimits,
    }
  }
  if (accountMain?.token.rateLimits) {
    const id = accountMain.token.rateLimitId?.trim() || 'codex'
    buckets[id] = {
      rateLimitId: accountMain.token.rateLimitId,
      rateLimitName: accountMain.token.rateLimitName,
      rateLimits: accountMain.token.rateLimits,
      updatedAt: accountMain.mtimeMs || now,
    }
  }
  if (accountSpark?.token.rateLimits) {
    const id = accountSpark.token.rateLimitId?.trim() || 'codex_bengalfox'
    buckets[id] = {
      rateLimitId: accountSpark.token.rateLimitId,
      rateLimitName: accountSpark.token.rateLimitName,
      rateLimits: accountSpark.token.rateLimits,
      updatedAt: accountSpark.mtimeMs || now,
    }
  }

  return {
    ...project,
    ...(project.rateLimits && projectFamily !== 'main' && projectFamily !== 'spark'
      ? {}
      : {
          rateLimits: top.token.rateLimits,
          rateLimitId: top.token.rateLimitId,
          rateLimitName: top.token.rateLimitName,
          normalModelSlug: top.token.normalModelSlug,
        }),
    quotaBuckets: Object.keys(buckets).length > 0 ? buckets : undefined,
  }
}

/**
 * Pick best main + best Spark account snapshots from live rollouts.
 * Prefer weekly (sevenDay) signal for ranking — matches Codex UI (no 5h bar).
 *
 * @param rows Live rollout rows containing possible account quota snapshots.
 * @returns Best independently selected main and Spark quota families.

 */
function pickSharedCodexAccountQuotaFamilies(rows: CodexQuotaRow[]): {
  main?: AccountQuotaPick
  spark?: AccountQuotaPick
} {
  const withLimits = rows.filter((row) => row.token?.rateLimits)
  if (withLimits.length === 0) return {}

  const main: AccountQuotaPick[] = []
  const spark: AccountQuotaPick[] = []
  for (const row of withLimits) {
    const token = row.token!
    const candidate: AccountQuotaPick = {
      token,
      mtimeMs: row.file.mtimeMs,
      path: row.file.path,
      ...(row.quotaObservationIdentity
        ? { observationIdentity: `${row.file.path}:${row.quotaObservationIdentity}` }
        : {}),
    }
    const family = codexQuotaFamily(token.rateLimitId, token.rateLimitName)
    if (family === 'spark') spark.push(candidate)
    else if (family === 'main') main.push(candidate)
  }
  return {
    main: pickCodexAccountQuotaSnapshot(main),
    spark: pickCodexAccountQuotaSnapshot(spark),
  }
}

/**
 * Selects one authoritative account snapshot from concurrent Codex rollouts.
 *
 * Candidates are clustered against the latest reset timestamp rather than a
 * rounded wall-clock bucket. This keeps near-identical server timestamps in one
 * period even when they straddle an arbitrary five-minute boundary.
 *
 * @param candidates Same-family account quota snapshots.
 * @returns Best snapshot from the latest quota period.

 */
function pickCodexAccountQuotaSnapshot(
  candidates: AccountQuotaPick[],
): AccountQuotaPick | undefined {
  if (candidates.length === 0) return undefined

  const withReset = candidates.map((candidate) => ({
    candidate,
    resetAt: primaryCodexQuotaResetAt(candidate.token),
  }))
  const knownResets = withReset.filter((entry) => entry.resetAt > 0)
  const latestResetAt =
    knownResets.length > 0 ? Math.max(...knownResets.map((entry) => entry.resetAt)) : 0
  const period =
    latestResetAt > 0
      ? knownResets
          .filter((entry) => latestResetAt - entry.resetAt <= QUOTA_RESET_TOLERANCE_MS)
          .map((entry) => entry.candidate)
      : candidates
  const expired = latestResetAt > 0 && latestResetAt <= Date.now()

  return [...period].sort((a, b) => {
    const aUsed = primaryCodexQuotaUsedPercent(a.token)
    const bUsed = primaryCodexQuotaUsedPercent(b.token)
    if (aUsed < 0) return bUsed < 0 ? b.mtimeMs - a.mtimeMs : 1
    if (bUsed < 0) return -1
    if (aUsed !== bUsed) return expired ? aUsed - bUsed : bUsed - aUsed
    return b.mtimeMs - a.mtimeMs
  })[0]
}

/**
 * Returns the weekly-first reset timestamp used to cluster Codex snapshots.
 *
 * @param token Codex quota token.
 * @returns Reset timestamp in epoch milliseconds, or zero when unavailable.

 */
function primaryCodexQuotaResetAt(token: TokenPayload): number {
  const window = token.rateLimits?.sevenDay ?? token.rateLimits?.fiveHour
  return normalizeResetAtMs(window?.resetsAt)
}

/**
 * Returns the weekly-first used percentage used to rank Codex snapshots.
 *
 * @param token Codex quota token.
 * @returns Used percentage, or `-1` when unavailable.

 */
function primaryCodexQuotaUsedPercent(token: TokenPayload): number {
  const window = token.rateLimits?.sevenDay ?? token.rateLimits?.fiveHour
  return typeof window?.usedPercent === 'number' && Number.isFinite(window.usedPercent)
    ? window.usedPercent
    : -1
}

/**
 * Serializes only account-quota fields into a deterministic sample key.
 *
 * @param token Token payload that may contain top-level and named quota families.
 * @returns Stable JSON representation unaffected by session context or object order.

 */
function stableQuotaSampleKey(token: TokenPayload | undefined): string {
  /**
   * Serializes one pair of rolling quota windows into stable primitive arrays.
   *
   * @param value Five-hour and seven-day rate-limit windows.
   * @returns Deterministic representation of the supplied windows.

   */
  const window = (value: TokenPayload['rateLimits']): unknown => ({
    fiveHour: value?.fiveHour
      ? [
          value.fiveHour.usedPercent ?? null,
          value.fiveHour.resetsAt ?? null,
          value.fiveHour.windowMinutes ?? null,
        ]
      : null,
    sevenDay: value?.sevenDay
      ? [
          value.sevenDay.usedPercent ?? null,
          value.sevenDay.resetsAt ?? null,
          value.sevenDay.windowMinutes ?? null,
        ]
      : null,
  })
  const buckets = Object.entries(token?.quotaBuckets ?? {})
    .sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([key, bucket]) => [
      key,
      bucket.rateLimitId ?? null,
      bucket.rateLimitName ?? null,
      window(bucket.rateLimits),
    ])
  return JSON.stringify([
    token?.rateLimitId ?? null,
    token?.rateLimitName ?? null,
    window(token?.rateLimits),
    buckets,
  ])
}

/** Returns whether a Codex model belongs to the separate Spark quota family.

 * @param model Model identifier.
 * @returns Whether the model belongs to the Spark family.
*/
function modelLooksLikeSpark(model: string | undefined): boolean {
  const normalized = model?.trim().toLowerCase() ?? ''
  return normalized.includes('spark') || normalized.includes('bengalfox')
}

/**
 * Normalizes reset at ms.
 * @param resetsAt Resets at.
 * @returns Reset timestamp normalized to epoch milliseconds.
 */
function normalizeResetAtMs(resetsAt: number | undefined): number {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt)) return 0
  return resetsAt < 1_000_000_000_000 ? resetsAt * 1000 : resetsAt
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

interface ClaudeActiveSession {
  sessionId: string
  cwd: string
  pid?: number
  updatedAt: number
  /** Native process status such as `busy` or `idle`. */
  status?: string
}

/** Native Claude Code thinking-depth configuration read from its settings file. */
interface ClaudeThinkingConfig {
  reasoningEffort?: string
  /** File mtime or a missing-file tombstone timestamp, in epoch milliseconds. */
  observedAt: number
}

/**
 * Claude Code writes one `{pid}.json` per interactive process under `~/.claude/sessions`.
 * Fields: pid, sessionId, cwd, status, updatedAt, …


 * @param claudeHome Claude data directory.
 * @returns Promise resolving to the active Claude session registry.
*/
async function readClaudeActiveSessions(claudeHome: string): Promise<ClaudeActiveSession[]> {
  const root = join(claudeHome, 'sessions')
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return []
  }
  const out: ClaudeActiveSession[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    try {
      const raw = JSON.parse(await readFile(join(root, name), 'utf8')) as Record<string, unknown>
      const sessionId = stringVal(raw.sessionId) ?? stringVal(raw.session_id)
      const cwd = stringVal(raw.cwd)
      if (!sessionId || !cwd) continue
      const pid = num(raw.pid) ?? num(basename(name).replace(/\.json$/i, ''))
      const updatedAt =
        parseLocalTimestamp(raw.updatedAt) ?? parseLocalTimestamp(raw.statusUpdatedAt) ?? 0
      const status = stringVal(raw.status)?.trim().toLowerCase()
      out.push({ sessionId, cwd, pid, updatedAt, status })
    } catch {
      // ignore corrupt session files
    }
  }
  return out
}

/**
 * Reads Claude Code's global `effortLevel` setting without deriving a level from
 * transcript thinking text or reasoning token counts.
 *
 * A successfully parsed settings file is authoritative even when it omits the
 * field, allowing a removed setting to clear a previously displayed value. A
 * transient parse/read error is ignored so a partial editor write does not erase
 * valid UI state. A missing file is an intentional unknown-settings tombstone.
 *
 * @param claudeHome Claude Code home directory.
 * @param missingObservedAt Timestamp to use when the settings file is absent.
 * @returns The known native setting snapshot, or `undefined` on transient failure.

 */
async function readClaudeThinkingConfig(
  claudeHome: string,
  missingObservedAt: number,
): Promise<ClaudeThinkingConfig | undefined> {
  const settingsPath = join(claudeHome, 'settings.json')
  try {
    const [text, metadata] = await Promise.all([readFile(settingsPath, 'utf8'), stat(settingsPath)])
    const settings = asRecord(JSON.parse(text.replace(/^\uFEFF/, '')))
    return {
      reasoningEffort: normalizeClaudeReasoningEffort(
        settings?.effortLevel ?? settings?.effort_level,
      ),
      observedAt: Math.max(0, Math.floor(metadata.mtimeMs)),
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { observedAt: missingObservedAt }
    }
    return undefined
  }
}

/** Locate session transcript under claudeHome/projects by session id.

 * @param claudeHome Claude data directory.
 * @param sessionId Session identifier.
 * @returns Promise resolving to the matching Claude transcript path, when found.
*/
async function findClaudeTranscript(
  claudeHome: string,
  sessionId: string,
): Promise<string | undefined> {
  const projectsRoot = join(claudeHome, 'projects')
  const target = `${sessionId}.jsonl`
  return walkFindFile(projectsRoot, target, 0)
}

/**
 * Computes walk find file.
 * @param dir Directory currently being searched.
 * @param fileName File name.
 * @param depth Remaining recursive search depth.
 * @returns Promise resolving to the matching descendant path, when found.
 */
async function walkFindFile(
  dir: string,
  fileName: string,
  depth: number,
): Promise<string | undefined> {
  if (depth > 4) return undefined
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name === fileName) return full
    if (entry.isDirectory()) {
      const hit = await walkFindFile(full, fileName, depth + 1)
      if (hit) return hit
    }
  }
  return undefined
}

interface ClaudeTranscriptUsage {
  model?: string
  input?: number
  output?: number
  total?: number
  cachedInput?: number
  contextUsedPercent?: number
  contextWindow?: number
  /** Native task timing recovered without retaining transcript message content. */
  turnTiming?: TurnTiming
}

/**
 * Reads claude transcript usage.
 * @param transcriptPath Transcript path.
 * @returns Promise resolving to the latest Claude usage snapshot.
 */
async function readClaudeTranscriptUsage(
  transcriptPath: string,
): Promise<ClaudeTranscriptUsage | undefined> {
  try {
    const text = await readTailFile(transcriptPath, CLAUDE_TRANSCRIPT_TAIL)
    const lines = text.trim().split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      let item: {
        type?: string
        message?: { usage?: Record<string, unknown>; model?: string }
        usage?: Record<string, unknown>
        model?: string
      }
      try {
        item = JSON.parse(lines[i] ?? '')
      } catch {
        continue
      }
      const usage = asRecord(item.message?.usage) ?? asRecord(item.usage)
      if (!usage) continue
      const inputTokens = num(usage.input_tokens)
      if (inputTokens == null && num(usage.cache_read_input_tokens) == null) continue

      const cacheRead = num(usage.cache_read_input_tokens) ?? 0
      const cacheCreate = num(usage.cache_creation_input_tokens) ?? 0
      const freshInput = inputTokens ?? 0
      // Current context footprint ≈ new input + cache read + cache write (statusline formula).
      const contextInput = freshInput + cacheRead + cacheCreate
      const output = num(usage.output_tokens)
      const model = stringVal(item.message?.model) ?? stringVal(item.model)
      // Prefer 1M window when context clearly exceeds classic 200k.
      const contextWindow =
        contextInput > DEFAULT_CLAUDE_CONTEXT_WINDOW
          ? Math.max(1_000_000, DEFAULT_CLAUDE_CONTEXT_WINDOW)
          : DEFAULT_CLAUDE_CONTEXT_WINDOW
      const contextUsedPercent =
        contextWindow > 0 ? Math.min(100, (contextInput / contextWindow) * 100) : undefined

      return {
        model,
        input: contextInput,
        output,
        total: output != null ? contextInput + output : contextInput,
        cachedInput: cacheRead + cacheCreate,
        contextUsedPercent,
        contextWindow,
      }
    }
  } catch {
    // ignore
  }
  return undefined
}

/** Native Claude process fields needed only for timing recovery. */
interface ClaudeTimingContext {
  status?: string
}

/** A parsed Claude `system/turn_duration` record. */
interface ClaudeTurnCompletion {
  elapsedMs: number
  observedAt: number
}

/**
 * Combines existing transcript usage parsing with a privacy-preserving timing
 * scan. The timing pass reads only record type, timestamps, and duration fields.
 *
 * @param transcriptPath Absolute Claude transcript JSONL path.
 * @param timingContext Native active-session status.
 * @returns The latest display-safe usage and timing data, when available.

 */
async function readClaudeTranscriptSnapshot(
  transcriptPath: string,
  timingContext: ClaudeTimingContext,
): Promise<ClaudeTranscriptUsage | undefined> {
  const [usage, turnTiming] = await Promise.all([
    readClaudeTranscriptUsage(transcriptPath),
    readClaudeTurnTiming(transcriptPath, timingContext),
  ])
  if (!usage && !turnTiming) return undefined
  return { ...usage, ...(turnTiming ? { turnTiming } : {}) }
}

/**
 * Reads only Claude's human-prompt and native `turn_duration` lifecycle fields.
 * It deliberately excludes message text, assistant text, and tool output.
 *
 * @param transcriptPath Absolute Claude transcript JSONL path.
 * @param timingContext Native active-session status.
 * @returns A normalized turn timing snapshot, when local CLI data provides one.

 */
async function readClaudeTurnTiming(
  transcriptPath: string,
  timingContext: ClaudeTimingContext,
): Promise<TurnTiming | undefined> {
  try {
    const text = await readTailFile(transcriptPath, CLAUDE_TRANSCRIPT_TAIL)
    const lines = text.trim().split(/\r?\n/)
    let latestPromptAt: number | undefined
    let latestCompletion: ClaudeTurnCompletion | undefined

    for (let i = lines.length - 1; i >= 0; i--) {
      let item: {
        type?: string
        timestamp?: unknown
        userType?: unknown
        isMeta?: unknown
        isSidechain?: unknown
        toolUseResult?: unknown
        subtype?: unknown
        durationMs?: unknown
        duration_ms?: unknown
        message?: { role?: unknown }
      }
      try {
        item = JSON.parse(lines[i] ?? '')
      } catch {
        continue
      }

      const timestamp = parseLocalTimestamp(item.timestamp)
      if (
        !latestCompletion &&
        item.type === 'system' &&
        stringVal(item.subtype) === 'turn_duration' &&
        item.isSidechain !== true &&
        timestamp != null
      ) {
        const elapsedMs = num(item.durationMs) ?? num(item.duration_ms)
        if (elapsedMs != null && elapsedMs >= 0) {
          latestCompletion = { elapsedMs, observedAt: timestamp }
        }
      }
      if (!latestPromptAt && isClaudeHumanPrompt(item) && timestamp != null) {
        latestPromptAt = timestamp
      }
    }

    return selectClaudeTurnTiming(latestPromptAt, latestCompletion, timingContext)
  } catch {
    return undefined
  }
}

/**
 * Chooses active timing only when a busy Claude process has a prompt newer than
 * its latest native completion. Otherwise it retains the last terminal duration.
 *
 * @param promptAt Latest human prompt timestamp from the transcript.
 * @param completion Latest native `turn_duration` record from the transcript.
 * @param context Native active-session status.
 * @returns A normalized CLI timing snapshot, when available.

 */
function selectClaudeTurnTiming(
  promptAt: number | undefined,
  completion: ClaudeTurnCompletion | undefined,
  context: ClaudeTimingContext,
): TurnTiming | undefined {
  const promptIsCurrent =
    promptAt != null && (completion == null || promptAt > completion.observedAt)
  if (isClaudeBusy(context.status) && promptIsCurrent) {
    return { state: 'active', startedAt: promptAt, observedAt: promptAt }
  }
  if (completion && !promptIsCurrent) {
    const startedAt = matchClaudeCompletionStart(promptAt, completion)
    return {
      state: 'completed',
      ...(startedAt != null ? { startedAt } : {}),
      ...(startedAt == null ? { canEndActiveTurn: false } : {}),
      elapsedMs: completion.elapsedMs,
      observedAt: completion.observedAt,
    }
  }
  // A Claude session's own start is not a task start. Without a transcript
  // prompt, leave timing unknown instead of displaying accumulated idle time.
  return undefined
}

/**
 * Associates a Claude `turn_duration` with a prompt only when its independently
 * recorded duration predicts the same start timestamp. Claude transcript rows
 * have no shared turn ID, and later external user rows can otherwise be matched
 * to the wrong terminal duration.
 *
 * @param promptAt Latest eligible human prompt timestamp.
 * @param completion Native terminal duration record.
 * @returns The verified prompt start, or `undefined` when the rows are ambiguous.

 */
function matchClaudeCompletionStart(
  promptAt: number | undefined,
  completion: ClaudeTurnCompletion,
): number | undefined {
  if (promptAt == null) return undefined
  const inferredStart = completion.observedAt - completion.elapsedMs
  return Math.abs(inferredStart - promptAt) <= CLAUDE_DURATION_START_MATCH_TOLERANCE_MS
    ? promptAt
    : undefined
}

/**
 * Identifies a human-entered Claude transcript message without inspecting or
 * retaining its content. Tool results are represented as user messages too.
 *
 * @param item Parsed Claude transcript row.
 * @returns `true` when the row represents an external human prompt.

 */
function isClaudeHumanPrompt(item: {
  type?: string
  userType?: unknown
  isMeta?: unknown
  isSidechain?: unknown
  toolUseResult?: unknown
  message?: { role?: unknown }
}): boolean {
  const userType = stringVal(item.userType)
  return (
    item.type === 'user' &&
    item.message?.role === 'user' &&
    item.toolUseResult == null &&
    item.isMeta !== true &&
    item.isSidechain !== true &&
    (userType == null || userType === 'external')
  )
}

/**
 * Checks whether Claude's native process status indicates it is actively working.
 *
 * @param status Native status string from `~/.claude/sessions`.
 * @returns `true` for known active statuses.

 */
function isClaudeBusy(status: string | undefined): boolean {
  const normalized = status?.trim().toLowerCase()
  return normalized === 'busy' || normalized === 'working' || normalized === 'running'
}

/**
 * Computes claude usage to token.
 * @param usage Native usage fields to normalize.
 * @returns Shared token payload derived from Claude usage.
 */
function claudeUsageToToken(usage: ClaudeTranscriptUsage | undefined): TokenPayload | undefined {
  if (!usage) return undefined
  if (
    usage.contextUsedPercent == null &&
    usage.input == null &&
    usage.output == null &&
    usage.contextWindow == null
  ) {
    return undefined
  }
  return {
    input: usage.input,
    output: usage.output,
    total: usage.total,
    cachedInput: usage.cachedInput,
    contextUsedPercent: usage.contextUsedPercent,
    contextWindow: usage.contextWindow,
    accuracy: 'estimated',
  }
}

/**
 * Selects number env.
 * @param value Value to inspect.
 * @returns Finite numeric environment value, or `undefined`.
 */
function pickNumberEnv(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined
  const n = Number(value.trim())
  return Number.isFinite(n) && n > 0 ? n : undefined
}

// ─── Grok ────────────────────────────────────────────────────────────────────

// Kimi local-session helpers.
interface KimiSessionIndexRow {
  sessionId: string
  sessionDir: string
  cwd: string
}

interface KimiSessionSnapshot extends KimiSessionIndexRow {
  mtimeMs: number
  sourcePath: string
  model?: string
  modelObservedAt?: number
  reasoningEffort?: string
  token?: TokenPayload
  turnTiming?: TurnTiming
}

/** Reads Kimi's append-only session index and ignores partial rows.

 * @param kimiHome Kimi data directory.
 * @returns Promise resolving to indexed Kimi sessions ordered by recency.
*/
async function readKimiSessionIndex(kimiHome: string): Promise<KimiSessionIndexRow[]> {
  let text: string
  try {
    text = await readFile(join(kimiHome, 'session_index.jsonl'), 'utf8')
  } catch {
    return []
  }
  const rows: KimiSessionIndexRow[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line) as Record<string, unknown>
      const sessionId = stringVal(record.sessionId) ?? stringVal(record.session_id)
      const rawSessionDir = stringVal(record.sessionDir) ?? stringVal(record.session_dir)
      const cwd = stringVal(record.workDir) ?? stringVal(record.cwd)
      if (!sessionId || !rawSessionDir || !cwd) continue
      rows.push({
        sessionId,
        sessionDir: isAbsolute(rawSessionDir) ? rawSessionDir : join(kimiHome, rawSessionDir),
        cwd,
      })
    } catch {
      // The final index line may still be in flight.
    }
  }
  return rows
}

/** Parses model, thinking depth, context occupancy, and turn timing from one wire tail.

 * @param row Indexed Kimi session row.
 * @returns Promise resolving to the normalized Kimi session snapshot.
*/
async function readKimiSessionSnapshot(
  row: KimiSessionIndexRow,
): Promise<KimiSessionSnapshot | undefined> {
  const sourcePath = join(row.sessionDir, 'agents', 'main', 'wire.jsonl')
  const mtimeMs = await readFileMtime(sourcePath)
  if (mtimeMs == null) return undefined
  let text: string
  try {
    text = await readTailFile(sourcePath, 1024 * 1024)
  } catch {
    return undefined
  }

  let usageRecord: Record<string, unknown> | undefined
  let requestRecord: Record<string, unknown> | undefined
  let usageRequestRecord: Record<string, unknown> | undefined
  let promptAt: number | undefined
  let stepBeginAt: number | undefined
  let stepEndAt: number | undefined
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line) as Record<string, unknown>
      const type = stringVal(record.type)
      const time = num(record.time)
      if (type === 'turn.prompt' && time != null) {
        promptAt = time
        stepBeginAt = undefined
        stepEndAt = undefined
      } else if (type === 'usage.record') {
        usageRecord = record
        usageRequestRecord = requestRecord
      } else if (type === 'llm.request') {
        requestRecord = record
      } else if (type === 'context.append_loop_event') {
        const event = asRecord(record.event)
        const eventType = stringVal(event?.type)
        if (eventType === 'step.begin' && time != null) stepBeginAt = time
        if (eventType === 'step.end' && time != null) stepEndAt = time
      }
    } catch {
      // A tail can begin in the middle of one JSON row.
    }
  }

  const nativeUsage = asRecord(usageRecord?.usage)
  const inputOther = num(nativeUsage?.inputOther) ?? 0
  const cacheRead = num(nativeUsage?.inputCacheRead) ?? 0
  const cacheCreation = num(nativeUsage?.inputCacheCreation) ?? 0
  const output = num(nativeUsage?.output)
  const input = inputOther + cacheRead + cacheCreation
  const pairedRemaining = num(usageRequestRecord?.maxTokens)
  const latestRemaining = num(requestRecord?.maxTokens)
  const contextWindow = pairedRemaining != null ? input + pairedRemaining : undefined
  const contextUsed =
    contextWindow != null && latestRemaining != null
      ? Math.min(contextWindow, Math.max(0, contextWindow - latestRemaining))
      : input
  const token = nativeUsage
    ? {
        input,
        cachedInput: cacheRead,
        output,
        total: input + (output ?? 0),
        contextWindow,
        contextUsedPercent:
          contextWindow && contextWindow > 0
            ? Math.min(100, Math.max(0, (contextUsed / contextWindow) * 100))
            : undefined,
        accuracy: 'estimated' as const,
      }
    : undefined
  const model =
    stringVal(requestRecord?.modelAlias) ??
    stringVal(usageRecord?.model) ??
    stringVal(requestRecord?.model)
  const modelObservedAt = num(requestRecord?.time) ?? num(usageRecord?.time)
  const reasoningEffort = normalizeKimiEffort(stringVal(requestRecord?.thinkingEffort))
  const active = stepBeginAt != null && (stepEndAt == null || stepBeginAt > stepEndAt)
  // `step.end` closes one agent-loop step, not the user's entire turn. Kimi can
  // start another step immediately afterwards, so only an unmatched step.begin
  // is a safe native liveness signal. Whole-turn completion comes from Stop.
  const turnTiming =
    promptAt != null && active
      ? { state: 'active' as const, startedAt: promptAt, observedAt: stepBeginAt ?? mtimeMs }
      : undefined

  return {
    ...row,
    mtimeMs,
    sourcePath,
    model,
    modelObservedAt,
    reasoningEffort,
    token,
    turnTiming,
  }
}

/**
 * Attaches MiMo Token Plan credits to an OpenCode context payload.
 *
 * The plan's billing-period window rides in the `sevenDay` slot, the long
 * window every quota consumer already understands; the renderer labels it as
 * a monthly plan for OpenCode.
 *
 * @param context Session context payload, when a session is live.
 * @param quota Latest MiMo quota snapshot.
 * @returns Payload carrying the quota window when one is known.
 */
function mergeOpencodeContextWithQuota(
  context: TokenPayload | undefined,
  quota: MimoQuotaSnapshot | undefined,
): TokenPayload {
  const base = context ?? { accuracy: 'unknown' as const }
  if (!quota) return base
  return {
    ...base,
    rateLimits: quota.rateLimits,
    rateLimitId: 'mimo-token-plan',
    rateLimitName: quota.planCode ? `MiMo Token Plan ${quota.planCode}` : 'MiMo Token Plan',
    accuracy: base.accuracy === 'exact' ? 'exact' : 'estimated',
  }
}

/** Overlays Kimi's account-wide plan limits without replacing session context usage.

 * @param context Session-local context payload.
 * @param quota Account quota payload.
 * @returns Kimi context fields combined with account quota.
*/
function mergeKimiContextWithQuota(
  context: TokenPayload | undefined,
  quota: KimiQuotaSnapshot | undefined,
): TokenPayload {
  const base = context ?? { accuracy: 'unknown' as const }
  if (!quota) return base
  return {
    ...base,
    rateLimits: quota.rateLimits,
    rateLimitId: 'kimi-code',
    rateLimitName: 'Kimi Code',
    accuracy: base.accuracy === 'exact' ? 'exact' : 'estimated',
  }
}

/**
 * Normalizes kimi effort.
 * @param value Value to inspect.
 * @returns Normalized Kimi reasoning effort, or `undefined`.
 */
function normalizeKimiEffort(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase()
  return normalized && /^[a-z][a-z0-9_-]{0,31}$/.test(normalized) ? normalized : undefined
}

// Grok local-session helpers.

/**
 * Reads grok active sessions.
 * @param grokHome Grok data directory.
 * @returns Promise resolving to active Grok session identities.
 */
async function readGrokActiveSessions(
  grokHome: string,
): Promise<Array<{ sessionId: string; cwd: string; pid?: number }>> {
  try {
    const raw = JSON.parse(
      await readFile(join(grokHome, 'active_sessions.json'), 'utf8'),
    ) as unknown
    if (!Array.isArray(raw)) return []
    const out: Array<{ sessionId: string; cwd: string; pid?: number }> = []
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue
      const r = row as Record<string, unknown>
      const sessionId = stringVal(r.session_id) ?? stringVal(r.sessionId)
      const cwd = stringVal(r.cwd)
      const pid = num(r.pid)
      if (sessionId && cwd) out.push({ sessionId, cwd, pid })
    }
    return out
  } catch {
    return []
  }
}

/** True if a process with this pid is still running.

 * @param pid Operating-system process identifier.
 * @returns Whether the condition is satisfied.
*/
function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    // EPERM: process exists but we cannot signal it — still "alive".
    if (code === 'EPERM') return true
    return false
  }
}

const cliAliveCache = new Map<string, { value: boolean; at: number }>()
const cliAliveInFlight = new Map<string, Promise<boolean>>()
const cliClassificationCache = new Map<string, { value: boolean; at: number }>()

/**
 * Clears cached negative (`false`) liveness entries for a CLI so fresh disk or
 * hook activity triggers an immediate process check instead of waiting for TTL.
 *
 * @param kind Optional CLI family to invalidate; omit to clear all negative entries.
 */
export function invalidateCliAliveNegativeCache(kind?: 'codex' | 'grok' | 'kimi'): void {
  for (const [key, entry] of cliAliveCache) {
    if (entry.value) continue
    if (!kind || key.split('\0')[1] === kind) {
      cliAliveCache.delete(key)
    }
  }
}

/**
 * Checks whether a CLI appears installed on this machine using filesystem
 * metadata only (never spawns subprocesses).
 *
 * Returns `true` when an explicit `*_CLI_PATH` override is set, the CLI's home
 * directory exists, or an executable is present on `PATH` / standard bin dirs.
 *
 * @param kind CLI family to check.
 * @param options CLI home, environment, platform, and test seams.
 * @returns Whether the CLI appears to be installed locally.
 */
export async function isCliToolInstalled(
  kind: 'codex' | 'kimi',
  options: CliToolInstalledOptions,
): Promise<boolean> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const exists = options.pathExists ?? fsPathExists
  const envVar = kind === 'codex' ? 'CODEX_CLI_PATH' : 'KIMI_CLI_PATH'
  if (readEnvCaseInsensitive(env, envVar)?.trim()) return true
  if (await exists(options.cliHome)) return true

  if (platform === 'win32') {
    if (kind === 'kimi' && (await exists(win32Path.join(options.cliHome, 'bin', 'kimi.exe')))) {
      return true
    }
    const pathValue = readEnvCaseInsensitive(env, 'PATH') ?? ''
    const dirs = pathValue
      .split(';')
      .map((part) => part.trim().replace(/^"+|"+$/g, ''))
      .filter(Boolean)
    const names = [`${kind}.exe`, `${kind}.cmd`, `${kind}.bat`, kind]
    for (const dir of dirs) {
      for (const name of names) {
        if (await exists(win32Path.join(dir, name))) return true
      }
    }
    return false
  }

  const userHome = options.userHome ?? homedir()
  if (kind === 'kimi' && (await exists(posixPath.join(options.cliHome, 'bin', 'kimi')))) {
    return true
  }
  const dirs = await commonBinDirectories(userHome, env, platform)
  for (const dir of dirs) {
    if (await exists(posixPath.join(dir, kind))) return true
  }
  return false
}

async function fsPathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name]
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

function cliAliveCacheKey(
  platform: NodeJS.Platform,
  kind: 'codex' | 'grok' | 'kimi',
  excludedProcessIds: ReadonlySet<number>,
): string {
  return `${platform}\0${kind}\0${[...excludedProcessIds].sort((a, b) => a - b).join(',')}`
}

/**
 * Stores one exact process-tree classification and removes expired alternatives.
 *
 * Failed CIM or `ps` queries also use this cache. Remembering their conservative
 * fallback prevents a broken process-table provider from consuming every steady
 * synchronization interval, while a changed root or target PID set still forms
 * a new key and is retried immediately.
 *
 * @param key Platform, CLI, excluded-root, and target-PID identity.
 * @param value Whether the exact target set contains an interactive CLI.
 * @param observedAt Epoch milliseconds when the classification was produced.
 */
function rememberCliClassification(key: string, value: boolean, observedAt: number): void {
  cliClassificationCache.set(key, { value, at: observedAt })
  for (const [candidateKey, entry] of cliClassificationCache) {
    if (candidateKey !== key && observedAt - entry.at > CLI_CLASSIFICATION_CACHE_MS * 2) {
      cliClassificationCache.delete(candidateKey)
    }
  }
}

/**
 * Best-effort: reports whether an interactive CLI process is currently running.
 *
 * CodePulse-owned process IDs and descendants are removed before deciding
 * liveness. The target image is queried first with `tasklist` or `pgrep`; a full
 * process tree is read only when a target must be classified against an excluded
 * root. Stable classifications are cached by platform, root, and target PID sets.
 *
 * @param kind CLI process family to inspect.
 * @param options Platform, exclusion set, and process-list command overrides.
 * @returns Whether at least one non-excluded CLI process is running.

 */
export async function isCliProcessAlive(
  kind: 'codex' | 'grok' | 'kimi',
  options: CliProcessAliveOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  const configuredExcludedProcessIds = options.excludedProcessIds
  const readExcludedProcessIds =
    typeof configuredExcludedProcessIds === 'function'
      ? configuredExcludedProcessIds
      : () => configuredExcludedProcessIds ?? []
  const excludedProcessIds = new Set(
    [...readExcludedProcessIds()].filter((pid) => Number.isInteger(pid) && pid > 0),
  )
  const cacheKey = cliAliveCacheKey(platform, kind, excludedProcessIds)
  const readNow = options.now ?? Date.now
  const now = readNow()
  const useCache = options.useCache ?? !options.runCommand
  const cached = useCache ? cliAliveCache.get(cacheKey) : undefined
  if (
    cached &&
    now - cached.at < CLI_ALIVE_CACHE_MS &&
    !(options.bypassNegativeCache && !cached.value)
  ) {
    return cached.value
  }

  if (useCache) {
    const existing = cliAliveInFlight.get(cacheKey)
    if (existing) return existing
  }

  const query = (async (): Promise<boolean> => {
    let value = true
    try {
      value = await isPlatformCliProcessAlive(
        kind,
        platform,
        readExcludedProcessIds,
        excludedProcessIds,
        readNow,
        options.runCommand,
      )
    } catch {
      // If detection fails, fall through to mtime / active_sessions heuristics.
      value = true
    }
    if (useCache) {
      const finalKey = cliAliveCacheKey(platform, kind, excludedProcessIds)
      cliAliveCache.set(finalKey, { value, at: readNow() })
    }
    return value
  })()

  if (!useCache) return query
  cliAliveInFlight.set(cacheKey, query)
  try {
    return await query
  } finally {
    if (cliAliveInFlight.get(cacheKey) === query) {
      cliAliveInFlight.delete(cacheKey)
    }
  }
}

/**
 * Detects a CLI with a lightweight image query before tree classification.
 *
 * Dynamic exclusions are read again after `tasklist` or `pgrep`, closing the
 * race where the App Server wrapper starts during the process query. A tree-query
 * failure reuses an older exact-key classification when available and otherwise
 * fails closed so a CodePulse-owned App Server cannot revive a closed rollout.
 *
 * @param kind CLI process family to inspect.
 * @param platform Target operating system.
 * @param readExcludedProcessIds Live reader for CodePulse-owned root PIDs.
 * @param excludedProcessIds Roots already observed before the image query.
 * @param readNow Clock function for classification cache timestamps.
 * @param runCommand Optional process-list command seam used by tests.
 * @returns Whether a target process outside every excluded tree is running.

 */
async function isPlatformCliProcessAlive(
  kind: 'codex' | 'grok' | 'kimi',
  platform: NodeJS.Platform,
  readExcludedProcessIds: () => Iterable<number>,
  excludedProcessIds: Set<number>,
  readNow: () => number,
  runCommand?: (command: string, args: readonly string[]) => Promise<string>,
): Promise<boolean> {
  const image = `${kind}.exe`
  const targetCommand = platform === 'win32' ? 'tasklist' : 'pgrep'
  const targetArgs =
    platform === 'win32' ? ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'] : ['-x', kind]
  const targetOutput = await queryCliProcessListWithOverride(
    targetCommand,
    targetArgs,
    platform,
    runCommand,
  )
  const targetProcessIds = new Set(
    platform === 'win32' ? parseTasklistProcessIds(targetOutput) : parseCliProcessIds(targetOutput),
  )
  if (targetProcessIds.size === 0) return false

  for (const pid of readExcludedProcessIds()) {
    if (Number.isInteger(pid) && pid > 0) excludedProcessIds.add(pid)
  }
  if (excludedProcessIds.size === 0) return true
  if ([...targetProcessIds].every((pid) => excludedProcessIds.has(pid))) return false

  const rootsKey = [...excludedProcessIds].sort((a, b) => a - b).join(',')
  const targetsKey = [...targetProcessIds].sort((a, b) => a - b).join(',')
  const classificationKey = `${platform}\0${kind}\0${rootsKey}\0${targetsKey}`
  const now = readNow()
  const cached = cliClassificationCache.get(classificationKey)
  if (cached && now - cached.at < CLI_CLASSIFICATION_CACHE_MS) return cached.value

  try {
    const command = platform === 'win32' ? 'powershell.exe' : 'ps'
    const args =
      platform === 'win32'
        ? [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Csv -NoTypeInformation',
          ]
        : ['-axo', 'pid=,ppid=,comm=']
    const treeOutput = await queryCliProcessListWithOverride(command, args, platform, runCommand)
    const processes =
      platform === 'win32' ? parseWindowsProcessTree(treeOutput) : parseUnixProcessTree(treeOutput)
    const processIds = new Set(processes.map((candidate) => candidate.pid))
    const excludedProcessTree = collectExcludedProcessTree(processes, excludedProcessIds)
    const classifiedValue = [...targetProcessIds].some(
      (pid) => processIds.has(pid) && !excludedProcessTree.has(pid),
    )
    rememberCliClassification(classificationKey, classifiedValue, now)
    return classifiedValue
  } catch {
    const fallback = cached?.value ?? false
    rememberCliClassification(classificationKey, fallback, now)
    return fallback
  }
}

/**
 * Runs a process-list query through the production executor or a test override.
 *
 * Overrides share production error normalization so tests can exercise `pgrep`
 * exit code 1 separately from missing commands, timeouts, and other failures.
 *
 * @param command Process-list executable.
 * @param args Process-list arguments.
 * @param platform Target operating system.
 * @param runCommand Optional injected command runner.
 * @returns Raw process-list output.

 */
async function queryCliProcessListWithOverride(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
  runCommand?: (command: string, args: readonly string[]) => Promise<string>,
): Promise<string> {
  if (!runCommand) return queryCliProcessList(command, args, platform)
  try {
    return await runCommand(command, args)
  } catch (error) {
    return normalizeCliProcessListError(error, command, platform)
  }
}

/**
 * Executes the platform process-list command with a short timeout.
 *
 * Unix `pgrep` uses exit code 1 for an empty result. Every other failure is
 * rethrown so the caller's best-effort guard can fail open.
 *
 * @param command Process-list executable.
 * @param args Process-list arguments.
 * @param platform Target operating system.
 * @returns Raw process-list output.

 */
async function queryCliProcessList(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform,
): Promise<string> {
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const execFileAsync = promisify(execFile)
  try {
    const { stdout } = await execFileAsync(command, [...args], {
      windowsHide: true,
      timeout:
        platform === 'win32' && command === 'powershell.exe'
          ? CLI_ALIVE_WINDOWS_TIMEOUT_MS
          : CLI_ALIVE_TIMEOUT_MS,
    })
    return String(stdout)
  } catch (error) {
    return normalizeCliProcessListError(error, command, platform)
  }
}

/**
 * Converts only Unix `pgrep` exit code 1 into an empty-match result.
 *
 * @param error Command execution failure.
 * @param command Process-list executable that failed.
 * @param platform Target operating system.
 * @returns Captured output when `pgrep` reported no matching process.
 * @throws The original error for missing commands, timeouts, and all other failures.

 */
function normalizeCliProcessListError(
  error: unknown,
  command: string,
  platform: NodeJS.Platform,
): string {
  const processError = error as { stdout?: string | Buffer; code?: unknown }
  if (platform !== 'win32' && command === 'pgrep' && Number(processError.code) === 1) {
    return String(processError.stdout ?? '')
  }
  throw error
}

/**
 * Extracts process identifiers from `pgrep` output.
 *
 * @param stdout Raw process-list output.
 * @returns Valid positive process identifiers in output order.

 */
function parseCliProcessIds(stdout: string): number[] {
  return stdout
    .split(/\s+/u)
    .map((value) => Number(value))
    .filter((pid) => Number.isInteger(pid) && pid > 0)
}

/**
 * Extracts target process identifiers from `tasklist /FO CSV` output.
 *
 * @param stdout Raw filtered `tasklist` output.
 * @returns Valid positive process identifiers in output order.

 */
function parseTasklistProcessIds(stdout: string): number[] {
  const processIds: number[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^"[^"]+","(\d+)"/u.exec(line.trim())
    const pid = match ? Number(match[1]) : undefined
    if (pid !== undefined && Number.isInteger(pid) && pid > 0) processIds.push(pid)
  }
  return processIds
}

/**
 * Parses the CSV projection of the Windows process table.
 *
 * `ProcessId`, `ParentProcessId`, and `Name` are selected in a fixed order, so
 * the localized PowerShell table formatting and column labels are irrelevant.
 *
 * @param stdout Raw `ConvertTo-Csv` output from the process-table query.
 * @returns Valid Windows process rows in output order.

 */
function parseWindowsProcessTree(stdout: string): ProcessInfo[] {
  const processes: ProcessInfo[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^"?(\d+)"?,"?(\d+)"?,"?([^",]+)"?$/u.exec(line.trim())
    if (!match) continue
    const pid = Number(match[1])
    const parentPid = Number(match[2])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || parentPid < 0) {
      continue
    }
    processes.push({ pid, parentPid })
  }
  return processes
}

/**
 * Parses the fixed-column Unix process-tree query without interpreting `comm`.
 *
 * Target identity comes from `pgrep`; this parser needs only the leading PID and
 * parent PID, so executable paths and platform-specific command names are safe.
 *
 * @param stdout Raw `ps -axo pid=,ppid=,comm=` output.
 * @returns Valid Unix process rows in output order.

 */
function parseUnixProcessTree(stdout: string): ProcessInfo[] {
  const processes: ProcessInfo[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+.*)?$/u.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const parentPid = Number(match[2])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || parentPid < 0) {
      continue
    }
    processes.push({ pid, parentPid })
  }
  return processes
}

/**
 * Expands CodePulse-owned process IDs to every transitive descendant.
 *
 * @param processes Snapshot of the platform process table.
 * @param roots CodePulse-owned process IDs that anchor excluded trees.
 * @returns Root and descendant process IDs that must not count as interactive CLIs.

 */
function collectExcludedProcessTree(
  processes: readonly ProcessInfo[],
  roots: ReadonlySet<number>,
): Set<number> {
  const childrenByParent = new Map<number, number[]>()
  for (const candidate of processes) {
    const children = childrenByParent.get(candidate.parentPid) ?? []
    children.push(candidate.pid)
    childrenByParent.set(candidate.parentPid, children)
  }

  const excluded = new Set(roots)
  const pending = [...roots]
  for (let index = 0; index < pending.length; index += 1) {
    for (const childPid of childrenByParent.get(pending[index]) ?? []) {
      if (excluded.has(childPid)) continue
      excluded.add(childPid)
      pending.push(childPid)
    }
  }
  return excluded
}

/**
 * Reads grok session usage.
 * @param grokHome Grok data directory.
 * @param sessionId Session identifier.
 * @param cwd Working directory.
 * @returns Promise resolving to normalized Grok session usage.
 */
async function readGrokSessionUsage(
  grokHome: string,
  sessionId: string,
  cwd: string,
): Promise<Record<string, unknown>> {
  const group = encodeURIComponent(cwd)
  const sessionDir = join(grokHome, 'sessions', group, sessionId)

  try {
    const signals = JSON.parse(await readFile(join(sessionDir, 'signals.json'), 'utf8')) as Record<
      string,
      unknown
    >
    const contextTokensUsed = num(signals.contextTokensUsed)
    const contextWindowTokens = num(signals.contextWindowTokens)
    const contextWindowUsage = num(signals.contextWindowUsage)
    const model =
      stringVal(signals.primaryModelId) ??
      (Array.isArray(signals.modelsUsed) ? stringVal(signals.modelsUsed[0]) : undefined)
    const pct =
      contextWindowUsage ??
      (contextTokensUsed != null && contextWindowTokens
        ? Math.min(100, (contextTokensUsed / contextWindowTokens) * 100)
        : undefined)
    if (pct != null || contextTokensUsed != null) {
      return {
        model,
        context_window_size: contextWindowTokens,
        context_used_percent: pct,
        usage:
          contextTokensUsed != null
            ? { input_tokens: contextTokensUsed, total_tokens: contextTokensUsed }
            : undefined,
        usage_source_path: join(sessionDir, 'signals.json'),
      }
    }
  } catch {
    // try updates
  }

  try {
    const text = await readTailFile(join(sessionDir, 'updates.jsonl'), 512 * 1024)
    const lines = text.trim().split(/\r?\n/)
    let totalTokens: number | undefined
    let model: string | undefined
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const item = JSON.parse(lines[i] ?? '') as {
          params?: { _meta?: { totalTokens?: number }; model?: string; modelId?: string }
        }
        const t = num(item?.params?._meta?.totalTokens)
        if (t == null) continue
        totalTokens = t
        model = stringVal(item.params?.model) ?? stringVal(item.params?.modelId)
        break
      } catch {
        continue
      }
    }
    if (totalTokens == null) return {}

    let contextWindow = 500_000
    try {
      const cache = JSON.parse(await readFile(join(grokHome, 'models_cache.json'), 'utf8')) as {
        models?: Array<{ id?: string; context_window?: number }>
      }
      if (model && Array.isArray(cache.models)) {
        const hit = cache.models.find((m) => m.id === model)
        if (hit?.context_window) contextWindow = hit.context_window
      }
    } catch {
      // default
    }

    let summaryModel = model
    try {
      const summary = JSON.parse(await readFile(join(sessionDir, 'summary.json'), 'utf8')) as {
        current_model_id?: string
      }
      summaryModel = summaryModel ?? stringVal(summary.current_model_id)
    } catch {
      // ignore
    }

    return {
      model: summaryModel,
      context_window_size: contextWindow,
      context_used_percent: Math.min(100, (totalTokens / contextWindow) * 100),
      usage: { input_tokens: totalTokens, total_tokens: totalTokens },
      usage_source_path: join(sessionDir, 'updates.jsonl'),
    }
  } catch {
    return {}
  }
}

/**
 * Reads Grok's per-turn lifecycle events without using session-duration counters
 * that include idle time and earlier turns.
 *
 * @param grokHome Grok CLI home directory.
 * @param sessionId Native Grok session identifier.
 * @param cwd Workspace path used to locate the encoded session directory.
 * @returns The latest active or completed turn timing, when available.

 */
async function readGrokTurnTiming(
  grokHome: string,
  sessionId: string,
  cwd: string,
): Promise<TurnTiming | undefined> {
  const sessionDir = join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId)
  try {
    const text = await readTailFile(join(sessionDir, 'events.jsonl'), 512 * 1024)
    const startedById = new Map<string, number>()
    const anonymousStarts: number[] = []
    let latestCompleted:
      | {
          externalTurnId?: string
          startedAt: number
          elapsedMs: number
          observedAt: number
        }
      | undefined

    for (const line of text.trim().split(/\r?\n/)) {
      let item: Record<string, unknown>
      try {
        item = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const payload = asRecord(item.payload) ?? asRecord(item.event) ?? item
      const type = stringVal(item.type) ?? stringVal(item.event_type) ?? stringVal(payload?.type)
      const timestamp = parseLocalTimestamp(
        item.ts ?? item.timestamp ?? payload?.ts ?? payload?.timestamp,
      )
      if (timestamp == null) continue
      const turnId =
        stringVal(item.turn_id) ??
        stringVal(item.turnId) ??
        stringVal(payload?.turn_id) ??
        stringVal(payload?.turnId)

      if (type === 'turn_started') {
        if (turnId) startedById.set(turnId, timestamp)
        else anonymousStarts.push(timestamp)
        continue
      }
      if (type !== 'turn_ended') continue

      const startedAt = turnId ? startedById.get(turnId) : anonymousStarts.shift()
      if (turnId) startedById.delete(turnId)
      if (startedAt == null) continue
      const elapsedMs = Math.max(0, timestamp - startedAt)
      if (!latestCompleted || timestamp >= latestCompleted.observedAt) {
        latestCompleted = {
          ...(turnId ? { externalTurnId: turnId } : {}),
          startedAt,
          elapsedMs,
          observedAt: timestamp,
        }
      }
    }

    const active = [
      ...[...startedById.entries()].map(([externalTurnId, startedAt]) => ({
        externalTurnId,
        startedAt,
      })),
      ...anonymousStarts.map((startedAt) => ({ startedAt })),
    ].reduce<{ externalTurnId?: string; startedAt: number } | undefined>(
      (earliest, candidate) =>
        !earliest || candidate.startedAt < earliest.startedAt ? candidate : earliest,
      undefined,
    )
    if (active) {
      return {
        state: 'active',
        ...(active.externalTurnId ? { externalTurnId: active.externalTurnId } : {}),
        startedAt: active.startedAt,
        observedAt: active.startedAt,
      }
    }
    if (latestCompleted) {
      return {
        state: 'completed',
        ...(latestCompleted.externalTurnId
          ? { externalTurnId: latestCompleted.externalTurnId }
          : {}),
        startedAt: latestCompleted.startedAt,
        elapsedMs: latestCompleted.elapsedMs,
        observedAt: latestCompleted.observedAt,
      }
    }
  } catch {
    // No usable lifecycle file; session lifetime must not be shown as turn time.
  }
  return undefined
}

/**
 * Finds the freshest Grok file scoped to one active session. This supports
 * liveness only when Grok actually writes session data; the global
 * `active_sessions.json` list alone must not keep a stale task alive forever.
 *
 * @param grokHome Grok CLI home directory.
 * @param sessionId Native Grok session identifier.
 * @param cwd Workspace path used to locate the encoded session directory.
 * @param fallbackMtimeMs Existing source mtime when no session file is readable.
 * @returns Epoch milliseconds of the freshest session-scoped file mtime.

 */
async function readGrokSessionActivityMtime(
  grokHome: string,
  sessionId: string,
  cwd: string,
  fallbackMtimeMs: number,
): Promise<number> {
  const sessionDir = join(grokHome, 'sessions', encodeURIComponent(cwd), sessionId)
  const mtimes = await Promise.all(
    ['events.jsonl', 'updates.jsonl', 'signals.json', 'summary.json'].map(readFileNameMtime),
  )
  return Math.max(fallbackMtimeMs, ...mtimes.filter((mtime): mtime is number => mtime != null))

  /**
   * Reads one candidate session file mtime while keeping a missing file neutral.
   *
   * @param fileName Session-relative filename.
   * @returns Its mtime, or `undefined` when not readable.

   */
  async function readFileNameMtime(fileName: string): Promise<number | undefined> {
    return readFileMtime(join(sessionDir, fileName))
  }
}

/**
 * Reads grok billing quota.
 * @param grokHome Grok data directory.
 * @returns Promise resolving to the latest Grok billing quota, when available.
 */
async function readGrokBillingQuota(
  grokHome: string,
  now: number,
): Promise<{ token?: TokenPayload; sourcePath?: string }> {
  const logPath = join(grokHome, 'logs', 'unified.jsonl')
  try {
    const text = await readTailFile(logPath, 1024 * 1024)
    if (!text) return {}
    const lines = text.trim().split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line || !line.includes(GROK_BILLING_MSG)) continue
      let item: {
        msg?: string
        ctx?: {
          config?: Record<string, unknown>
          subscriptionTier?: string
        }
      }
      try {
        item = JSON.parse(line)
      } catch {
        continue
      }
      if (item?.msg !== GROK_BILLING_MSG) continue
      const config = item.ctx?.config
      if (!config) continue

      const usedPercent = num(config.creditUsagePercent)
      const periodEnd =
        stringVal(config.billingPeriodEnd) ??
        stringVal(asRecord(config.currentPeriod)?.end) ??
        stringVal(asRecord(config.current_period)?.end)
      const resetsAt = periodEnd ? Math.floor(Date.parse(periodEnd) / 1000) : undefined
      // A billing log is a historical observation, not a live account query.
      // The latest expired period must not fall back to an older log entry.
      if (resetsAt != null && Number.isFinite(resetsAt) && resetsAt * 1000 <= now) return {}
      const periodType =
        stringVal(asRecord(config.currentPeriod)?.type) ??
        stringVal(asRecord(config.current_period)?.type)
      const windowMinutes =
        periodType && /week/i.test(periodType)
          ? 7 * 24 * 60
          : periodType && /day/i.test(periodType)
            ? 24 * 60
            : undefined

      if (usedPercent == null && resetsAt == null) continue

      const tier = stringVal(item.ctx?.subscriptionTier)
      return {
        sourcePath: logPath,
        token: {
          rateLimits: {
            sevenDay: {
              ...(usedPercent != null
                ? { usedPercent: Math.min(100, Math.max(0, usedPercent)) }
                : {}),
              ...(resetsAt != null && Number.isFinite(resetsAt) ? { resetsAt } : {}),
              ...(windowMinutes != null ? { windowMinutes } : {}),
            },
          },
          ...(tier
            ? { rateLimitName: tier, rateLimitId: tier.toLowerCase() }
            : { rateLimitId: 'grok', rateLimitName: 'Grok' }),
          accuracy: 'estimated',
        },
      }
    }
  } catch {
    // no billing log
  }
  return {}
}

/**
 * Computes grok usage to token.
 * @param usage Native usage fields to normalize.
 * @returns Shared token payload derived from Grok usage.
 */
function grokUsageToToken(usage: Record<string, unknown>): TokenPayload | undefined {
  const pct = pickNumber(usage, 'context_used_percent', 'contextUsedPercent')
  const window = pickNumber(usage, 'context_window_size', 'contextWindowSize')
  const usageRec = asRecord(usage.usage)
  const contextRec = asRecord(usage.context_usage ?? usage.contextUsage)
  const input =
    pickNumber(usageRec ?? {}, 'input_tokens', 'inputTokens') ??
    pickNumber(contextRec ?? {}, 'input_tokens', 'inputTokens')
  const total =
    pickNumber(usageRec ?? {}, 'total_tokens', 'totalTokens') ??
    pickNumber(contextRec ?? {}, 'total_tokens', 'totalTokens')
  const rateLimits = pickRateLimits(usage)
  const rateLimitId = pickRateLimitId(usage)
  const rateLimitName = pickRateLimitName(usage)
  if (pct == null && window == null && input == null && total == null && !rateLimits) {
    return undefined
  }
  return {
    input,
    total,
    contextUsedPercent: pct,
    contextWindow: window,
    rateLimits,
    rateLimitId,
    rateLimitName,
    accuracy: 'estimated',
  }
}

/**
 * Merges grok token.
 * @param context Session-local context payload.
 * @param billing Grok billing quota associated with the session.
 * @returns Grok context and billing fields combined into one token payload.
 */
function mergeGrokToken(
  context: TokenPayload | undefined,
  billing: TokenPayload | undefined,
): TokenPayload | undefined {
  if (!context && !billing) return undefined
  return {
    ...billing,
    ...context,
    rateLimits: context?.rateLimits ?? billing?.rateLimits,
    rateLimitId: context?.rateLimitId ?? billing?.rateLimitId,
    rateLimitName: context?.rateLimitName ?? billing?.rateLimitName,
    accuracy:
      context?.accuracy === 'exact' || billing?.accuracy === 'exact' ? 'exact' : 'estimated',
  }
}

// ─── utils ───────────────────────────────────────────────────────────────────

/**
 * Removes project context from an account-level quota observation.
 *
 * @param token Mixed project and account token payload.
 * @returns Quota-only payload, or `undefined` when no quota windows are present.

 */
function accountQuotaOnlyToken(token: TokenPayload | undefined): TokenPayload | undefined {
  if (!token) return undefined
  if (
    !token.rateLimits &&
    !Object.values(token.quotaBuckets ?? {}).some((bucket) => bucket.rateLimits)
  ) {
    return undefined
  }
  return {
    accuracy: token.accuracy,
    rateLimits: token.rateLimits,
    quotaBuckets: token.quotaBuckets,
    rateLimitId: token.rateLimitId,
    rateLimitName: token.rateLimitName,
    normalModelSlug: token.normalModelSlug,
    ordinaryUsageAllowed: token.ordinaryUsageAllowed,
  }
}

/**
 * Removes rollout-derived account limits while retaining session context.
 *
 * @param token Token payload parsed from one Codex rollout.
 * @returns Context-only token when available.

 */
function withoutAccountQuota(token: TokenPayload | undefined): TokenPayload | undefined {
  if (!token) return undefined
  const {
    rateLimits,
    quotaBuckets,
    rateLimitId,
    rateLimitName,
    normalModelSlug,
    ordinaryUsageAllowed,
    ...context
  } = token
  void rateLimits
  void quotaBuckets
  void rateLimitId
  void rateLimitName
  void normalModelSlug
  void ordinaryUsageAllowed
  return context
}

/** Full payload identity including account rate limits.

 * @param source CLI source family.
 * @param sessionId Session identifier.
 * @param cwd Working directory.
 * @param mtimeMs Mtime ms.
 * @param token Token payload to process.
 * @param model Model identifier.
 * @param reasoningEffort Reasoning effort.
 * @param modelObservedAt Model observed at.
 * @param turnTiming Turn timing.
 * @param tokenSourcePath Token source path.
 * @returns Stable full-session fingerprint.
*/
function fingerprint(
  source: SessionSyncSource | string,
  sessionId: string,
  cwd: string,
  mtimeMs: number,
  token: TokenPayload | undefined,
  model: string | undefined,
  reasoningEffort?: string,
  modelObservedAt?: number,
  turnTiming?: TurnTiming,
  tokenSourcePath?: string,
): string {
  return [
    activityFingerprint(
      source,
      sessionId,
      cwd,
      mtimeMs,
      token,
      model,
      reasoningEffort,
      modelObservedAt,
      turnTiming,
    ),
    token?.rateLimits?.fiveHour?.usedPercent ?? '',
    token?.rateLimits?.fiveHour?.resetsAt ?? '',
    token?.rateLimits?.sevenDay?.usedPercent ?? '',
    token?.rateLimits?.sevenDay?.resetsAt ?? '',
    token?.rateLimitId ?? '',
    token?.rateLimitName ?? '',
    token?.normalModelSlug ?? '',
    token?.ordinaryUsageAllowed ?? '',
    quotaBucketsFingerprint(token),
    tokenSourcePath ? normalizePathKey(tokenSourcePath) : '',
  ].join('|')
}

/**
 * Builds a stable identity for named account-quota buckets.
 *
 * @param token Token payload that may contain multiple quota families.
 * @returns Order-independent bucket fingerprint.

 */
function quotaBucketsFingerprint(token: TokenPayload | undefined): string {
  return Object.entries(token?.quotaBuckets ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, bucket]) =>
      [
        key,
        bucket.rateLimitId ?? '',
        bucket.rateLimitName ?? '',
        bucket.normalModelSlug ?? '',
        bucket.rateLimits?.fiveHour?.usedPercent ?? '',
        bucket.rateLimits?.fiveHour?.resetsAt ?? '',
        bucket.rateLimits?.fiveHour?.windowMinutes ?? '',
        bucket.rateLimits?.sevenDay?.usedPercent ?? '',
        bucket.rateLimits?.sevenDay?.resetsAt ?? '',
        bucket.rateLimits?.sevenDay?.windowMinutes ?? '',
      ].join(':'),
    )
    .join(',')
}

/**
 * Project activity identity — excludes rate limits so account-wide quota ticks
 * do not refresh lastEventAt or resurrect idle project cards.


 * @param source CLI source family.
 * @param sessionId Session identifier.
 * @param cwd Working directory.
 * @param mtimeMs Mtime ms.
 * @param token Token payload to process.
 * @param model Model identifier.
 * @param reasoningEffort Reasoning effort.
 * @param modelObservedAt Model observed at.
 * @param turnTiming Turn timing.
 * @returns Stable activity-only fingerprint.
*/
function activityFingerprint(
  source: SessionSyncSource | string,
  sessionId: string,
  cwd: string,
  mtimeMs: number,
  token: TokenPayload | undefined,
  model: string | undefined,
  reasoningEffort?: string,
  modelObservedAt?: number,
  turnTiming?: TurnTiming,
): string {
  return [
    source,
    sessionId,
    normalizePathKey(cwd),
    Math.floor(mtimeMs),
    model ?? '',
    reasoningEffort ?? '',
    modelObservedAt ?? '',
    turnTiming?.state ?? '',
    turnTiming?.externalTurnId ?? '',
    turnTiming?.canEndActiveTurn ?? '',
    turnTiming?.outcome ?? '',
    turnTiming?.startedAt ?? '',
    turnTiming?.elapsedMs ?? '',
    turnTiming?.observedAt ?? '',
    token?.contextUsedPercent ?? '',
    token?.contextWindow ?? '',
    token?.input ?? '',
    token?.total ?? '',
  ].join('|')
}

/**
 * Reads head.
 * @param file File metadata to process.
 * @param maxBytes Max bytes.
 * @returns Promise resolving to the requested leading bytes.
 */
async function readHead(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const size = (await handle.stat()).size
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, 0)
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Reads tail file.
 * @param file File metadata to process.
 * @param maxBytes Max bytes.
 * @returns Promise resolving to the requested trailing bytes.
 */
async function readTailFile(file: string, maxBytes: number): Promise<string> {
  const handle = await open(file, 'r')
  try {
    const size = (await handle.stat()).size
    if (size <= 0) return ''
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, Math.max(0, size - length))
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

/**
 * Reads a local file's modification time without treating a failed stat as
 * session activity. Callers use this only as evidence that a CLI wrote its own
 * transcript or per-session file since the preceding scan.
 *
 * @param file Absolute local CLI data path.
 * @returns Epoch milliseconds of the current file mtime, when readable.

 */
async function readFileMtime(file: string): Promise<number | undefined> {
  try {
    const mtimeMs = (await stat(file)).mtimeMs
    return Number.isFinite(mtimeMs) && mtimeMs > 0 ? Math.floor(mtimeMs) : undefined
  } catch {
    return undefined
  }
}

/**
 * Computes string val.
 * @param value Value to inspect.
 * @returns Non-empty string value, or `undefined`.
 */
function stringVal(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Validates and normalizes Claude's compact native effort enum for display.
 *
 * @param value Candidate value from `settings.json`.
 * @returns A lowercase effort name, or `undefined` for absent/malformed input.

 */
function normalizeClaudeReasoningEffort(value: unknown): string | undefined {
  const normalized = stringVal(value)?.trim().toLowerCase()
  return normalized && /^[a-z][a-z0-9_-]{0,31}$/.test(normalized) ? normalized : undefined
}

/**
 * Converts a finite number or numeric string into a number.
 *
 * @param value Candidate numeric value.
 * @returns Finite number, or `undefined` when conversion is unsafe.
 */
function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/**
 * Parses CLI timestamp variants into epoch milliseconds. Local files mix ISO
 * strings, Unix seconds, and epoch milliseconds across the supported tools.
 *
 * @param value Candidate CLI timestamp.
 * @returns Epoch milliseconds when the value is finite and positive.

 */
function parseLocalTimestamp(value: unknown): number | undefined {
  const numeric = normalizeEpochMilliseconds(value)
  if (numeric != null) return numeric
  if (typeof value !== 'string' || !value.trim()) return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * Normalizes a numeric Unix-seconds or epoch-milliseconds value.
 *
 * @param value Candidate numeric timestamp.
 * @returns Epoch milliseconds when the value is finite and positive.

 */
function normalizeEpochMilliseconds(value: unknown): number | undefined {
  const numeric = num(value)
  if (numeric == null || numeric <= 0) return undefined
  return numeric < 1_000_000_000_000 ? numeric * 1000 : numeric
}

/**
 * Normalizes path key.
 * @param path Filesystem path to inspect.
 * @returns Case-normalized path key for comparisons.
 */
function normalizePathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}
