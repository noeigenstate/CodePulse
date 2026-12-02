import { appendFileSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export const STARTUP_TIMING_ENV = 'CODEPULSE_STARTUP_TIMING'
export const STARTUP_TIMING_LOG_ENV = 'CODEPULSE_STARTUP_TIMING_LOG'

export interface StartupTimingEntry {
  stage: string
  elapsedMs: number
  durationMs: number
  detail?: string
}

export interface StartupTimerOptions {
  enabled?: boolean
  now?: () => number
  startedAt?: number
  logFile?: string
  sink?: (line: string) => void
  appendFile?: (path: string, content: string) => void
}

/**
 * Opt-in startup stage timer controlled by `CODEPULSE_STARTUP_TIMING=1`.
 *
 * Disabled by default so normal launches incur no formatting or file I/O.
 * When enabled, each stage is logged with `[codepulse:startup]` and optionally
 * appended to a log file for before/after comparisons.
 */
export class StartupTimer {
  readonly enabled: boolean
  private readonly now: () => number
  private readonly startedAt: number
  private readonly sink: (line: string) => void
  private readonly appendFile: (path: string, content: string) => void
  private readonly pendingLines: string[] = []
  private readonly recorded: StartupTimingEntry[] = []
  private lastMarkAt: number
  private logFile?: string
  private logDirReady = false

  constructor(options: StartupTimerOptions = {}) {
    this.enabled = options.enabled ?? process.env[STARTUP_TIMING_ENV] === '1'
    this.now = options.now ?? (() => performance.now())
    this.startedAt = options.startedAt ?? this.now()
    this.lastMarkAt = this.startedAt
    this.logFile = options.logFile ?? (process.env[STARTUP_TIMING_LOG_ENV]?.trim() || undefined)
    this.sink = options.sink ?? ((line) => console.log(line))
    this.appendFile =
      options.appendFile ??
      ((filePath, content) => {
        if (!this.logDirReady) {
          mkdirSync(dirname(filePath), { recursive: true })
          this.logDirReady = true
        }
        appendFileSync(filePath, content, 'utf8')
      })
  }

  /** Attaches a log file once userData is known and flushes any early startup entries. */
  setLogFile(path: string): void {
    if (!this.enabled || this.logFile || !path) return
    this.logFile = path
    this.flushPending()
  }

  /** Records a milestone relative to process start and the previous mark. */
  mark(stage: string, detail?: string): void {
    if (!this.enabled) return
    const at = this.now()
    const elapsedMs = Math.max(0, Math.round((at - this.startedAt) * 10) / 10)
    const durationMs = Math.max(0, Math.round((at - this.lastMarkAt) * 10) / 10)
    this.lastMarkAt = at
    this.record({ stage, elapsedMs, durationMs, ...(detail ? { detail } : {}) })
  }

  /** Measures a synchronous startup stage without altering its return value or error. */
  measure<T>(stage: string, fn: () => T, detail?: string): T {
    if (!this.enabled) return fn()
    const started = this.now()
    try {
      return fn()
    } finally {
      this.recordSpan(stage, started, detail)
    }
  }

  /** Measures an asynchronous startup stage without altering its return value or error. */
  async measureAsync<T>(stage: string, fn: () => Promise<T>, detail?: string): Promise<T> {
    if (!this.enabled) return fn()
    const started = this.now()
    try {
      return await fn()
    } finally {
      this.recordSpan(stage, started, detail)
    }
  }

  entries(): readonly StartupTimingEntry[] {
    return this.recorded
  }

  private recordSpan(stage: string, started: number, detail?: string): void {
    const finished = this.now()
    const elapsedMs = Math.max(0, Math.round((finished - this.startedAt) * 10) / 10)
    const durationMs = Math.max(0, Math.round((finished - started) * 10) / 10)
    this.lastMarkAt = finished
    this.record({ stage, elapsedMs, durationMs, ...(detail ? { detail } : {}) })
  }

  private record(entry: StartupTimingEntry): void {
    this.recorded.push(entry)
    const suffix = entry.detail ? ` (${entry.detail})` : ''
    const line = `[codepulse:startup] +${entry.elapsedMs.toFixed(1)}ms ${entry.stage}: ${entry.durationMs.toFixed(1)}ms${suffix}`
    this.sink(line)
    const fileLine = `${new Date().toISOString()} pid=${process.pid} ${line}\n`
    if (this.logFile) {
      this.writeLine(fileLine)
    } else {
      this.pendingLines.push(fileLine)
    }
  }

  private flushPending(): void {
    if (!this.logFile || this.pendingLines.length === 0) return
    const batch = this.pendingLines.splice(0).join('')
    this.writeLine(batch)
  }

  private writeLine(content: string): void {
    if (!this.logFile) return
    try {
      this.appendFile(this.logFile, content)
    } catch {
      // Timing diagnostics must never interfere with desktop startup.
    }
  }
}

/**
 * Formats the on-disk size of a SQLite database (and optional WAL) for startup
 * timing diagnostics. Intended to run only when {@link StartupTimer.enabled}.
 */
export function formatSqliteSizeDetail(
  dbPath: string,
  statSize: (filePath: string) => number | undefined = readFileSizeSync,
): string | undefined {
  const dbBytes = statSize(dbPath)
  const walBytes = statSize(`${dbPath}-wal`)
  const parts: string[] = []
  if (dbBytes !== undefined) parts.push(`db=${formatBytes(dbBytes)}`)
  if (walBytes !== undefined && walBytes > 0) parts.push(`wal=${formatBytes(walBytes)}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

function readFileSizeSync(filePath: string): number | undefined {
  try {
    return statSync(filePath).size
  } catch {
    return undefined
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${bytes}B`
}
